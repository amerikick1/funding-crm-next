// The nurture sending switch (nurture_settings.send_enabled): off or missing = no email leaves, replies are still read.
// Restart after a pause: one overdue email per person, then the normal days. The On/Off button: Global Admins only.
// Runs the real engine with a fake database, Gmail, AI and Slack. No network, no keys.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const FAKE: Record<string, string> = {
  'server-only': '',
  '@/lib/google/server': 'const no = async () => { throw new Error("not in tests"); }; export const accessToken = async () => ({ token: "t", row: globalThis.googleRow }), ownerContext = async () => { if (!globalThis.who) throw new HttpError(401, "Please log in again."); return globalThis.who; }, requireReady = async () => {}, fail = (e) => Response.json({ error: e.message }, { status: e.status || 500 }); export const SCOPES = no, WORKSPACE_MAILBOX = no, authUrl = no, checkConnections = no, decrypt = no, encrypt = no, exchangeCode = no, globalContext = no, google = no, googleConfig = no, spreadsheetId = no, workspaceToken = no; export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }',
  '@/lib/google/background': 'export const adminClient = () => null;',
  '@/lib/claude/server': 'export const askJson = async () => ({ category: "Interested", summary: "They want to talk" });',
  '@/lib/alerts/errors': 'export const watched = (sb, ws, what, job) => job(); export const tellErrors = async () => false; export const esc = String; export const dealLink = String;',
};
registerHooks({
  resolve(s, c, next) {
    if (s in FAKE) return { url: 'data:text/javascript,' + encodeURIComponent(FAKE[s]), shortCircuit: true };
    const own = !!c.parentURL?.startsWith('file:') && !c.parentURL.includes('/node_modules/');
    const base = s.startsWith('@/') ? root + s.slice(2) : s.startsWith('.') && own ? fileURLToPath(new URL(s, c.parentURL)) : '';
    for (const f of base ? [base, base + '.ts', base + '.tsx', base + '/index.ts'] : []) if (existsSync(f) && statSync(f).isFile()) return next(pathToFileURL(f).href, c);
    return next(s, c);
  },
});
globalThis.fetch = (async (u: string) => { throw new Error('network blocked in tests: ' + u); }) as any;
const { sendDue, tick } = await import('../lib/nurture/engine.ts');
const { control, waitingPeople } = await import('../lib/nurture/engine.ts');
const route = await import('../app/api/nurture/route.ts');

type Rows = Record<string, any[]>;
/** A small in-memory stand-in for the Supabase client: only the calls the engine makes. */
function database(rows: Rows, settingsError?: () => string | null) {
  const from = (table: string) => {
    const tests: ((r: any) => boolean)[] = [];
    let act = 'select', values: any, conflict = 'workspace_id', max = 1000, skip = 0, by = '', down = false; // Supabase gives at most 1,000 rows
    const run = () => {
      const broken = table === 'nurture_settings' && act === 'select' && settingsError?.();
      if (broken) return { data: null, error: { message: broken } };
      const all = (rows[table] ||= []);
      if (act === 'insert') { all.push({ ...values }); return { data: [values], error: null }; }
      if (act === 'upsert') {
        const old = all.find((r) => conflict.split(',').every((k) => r[k] === values[k]));
        if (old) Object.assign(old, values); else all.push({ ...values });
        return { data: [values], error: null };
      }
      const found = all.filter((r) => tests.every((t) => t(r)));
      if (by) found.sort((a, b) => (a[by] < b[by] ? -1 : a[by] > b[by] ? 1 : 0) * (down ? -1 : 1));
      const hit = act === 'select' ? found.slice(skip, skip + max) : found;
      if (act === 'update') hit.forEach((r) => Object.assign(r, values));
      return { data: structuredClone(hit), error: null };
    };
    const one = async () => { const r = run(); return { ...r, data: r.data?.[0] ?? null }; };
    const add = (t: (r: any) => boolean) => { tests.push(t); return q; };
    const q: any = {
      select: () => q, order: (k: string, o?: any) => { by = k; down = o?.ascending === false; return q; }, range: (a: number, b: number) => { skip = a; max = Math.min(1000, b - a + 1); return q; }, limit: (n: number) => { max = n; return q; },
      insert: (v: any) => { act = 'insert'; values = v; return q; }, update: (v: any) => { act = 'update'; values = v; return q; },
      upsert: (v: any, o?: any) => { act = 'upsert'; values = v; conflict = o?.onConflict || conflict; return q; },
      eq: (k: string, v: any) => add((r) => r[k] === v), in: (k: string, v: any[]) => add((r) => v.includes(r[k])),
      is: (k: string, v: any) => add((r) => (r[k] ?? null) === v), not: (k: string, _op: string, v: any) => add((r) => (r[k] ?? null) !== v),
      lt: (k: string, v: any) => add((r) => r[k] != null && r[k] < v), lte: (k: string, v: any) => add((r) => r[k] != null && r[k] <= v),
      maybeSingle: one, single: one, then: (ok: any, no: any) => Promise.resolve().then(run).then(ok, no),
    };
    return q;
  };
  return { from } as any;
}

/** Gmail: counts what is sent; `inbox` holds the emails it can be asked for. */
async function withGmail(inbox: any[], run: (sent: string[]) => Promise<void>, onSend = () => {}) {
  const real = globalThis.fetch, sent: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(String(url)), path = u.pathname.replace('/gmail/v1/users/me/', '');
    assert.equal(u.hostname, 'gmail.googleapis.com', `unexpected address ${url}`);
    if (init.method === 'POST') {
      assert.equal(path, 'messages/send');
      const raw = Buffer.from(JSON.parse(String(init.body)).raw, 'base64url').toString();
      sent.push((raw.match(/^To: (.*)$/m) || [])[1].trim()); onSend();
      return Response.json({ id: 'out' + sent.length, threadId: 'th' + sent.length });
    }
    if (path === 'messages') return Response.json({ messages: /in:sent/.test(u.searchParams.get('q') || '') ? [] : inbox.map((m) => ({ id: m.id })) });
    return Response.json(inbox.find((m) => path === 'messages/' + m.id));
  }) as typeof fetch;
  try { await run(sent); } finally { globalThis.fetch = real; }
}

const WS = 'ws1', HOUR = 3600e3, iso = (ms: number) => new Date(Date.now() + ms).toISOString();
const person = (n: number, more = {}) => ({ id: 'm' + n, workspace_id: WS, sequence: 'lender_outreach', status: 'active', business: 'Lender ' + n, lender: 'Lender ' + n,
  contact_name: 'Sam', email: `sam${n}@lender.test`, emails_sent: 0, sending_step: null, next_send_at: iso(-HOUR), started_at: iso(-HOUR), last_contact_at: null, extra: {}, ...more });
const settings = (send_enabled?: unknown) => ({ workspace_id: WS, sheet_imported_at: iso(0), statements_imported_at: iso(0), ...(send_enabled === undefined ? {} : { send_enabled }) });

test('switch on: due emails are sent', async () => {
  const rows: Rows = { nurture_settings: [settings(true)], nurture_merchants: [person(1), person(2)] };
  await withGmail([], async (sent) => {
    const r = await sendDue(database(rows), WS, 'token', 'info@test');
    assert.deepEqual(r.errors, []);
    assert.equal(r.sent, 2);
    assert.deepEqual(sent, ['sam1@lender.test', 'sam2@lender.test']);
    assert.equal(rows.nurture_merchants[0].emails_sent, 1);
  });
});

const quiet: [string, any[]][] = [['off', [settings(false)]], ['empty', [settings(null)]], ['missing from the row', [settings()]], ['not a real true', [settings('true')]],
  ['without a settings row', []], ['on only for another workspace', [{ ...settings(true), workspace_id: 'ws2' }]]];
for (const [name, saved] of quiet) test(`switch ${name}: nothing is sent and people keep their place`, async () => {
  const rows: Rows = { nurture_settings: saved, nurture_merchants: [person(1), person(2)] }, before = structuredClone(rows.nurture_merchants);
  await withGmail([], async (sent) => {
    const r = await sendDue(database(rows), WS, 'token', 'info@test');
    assert.deepEqual(sent, []);
    assert.equal(r.sent, 0);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(rows.nurture_merchants, before);
  });
});

test('switch cannot be read: nothing is sent and the error is reported', async () => {
  const rows: Rows = { nurture_settings: [settings(true)], nurture_merchants: [person(1)] };
  await withGmail([], async (sent) => {
    const r = await sendDue(database(rows, () => 'database is down'), WS, 'token', 'info@test');
    assert.deepEqual(sent, []);
    assert.match(r.errors.join(), /could not read the sending switch: database is down/);
  });
});

test('switched off partway: the run stops before the next email', async () => {
  const rows: Rows = { nurture_settings: [settings(true)], nurture_merchants: [person(1), person(2), person(3)] };
  await withGmail([], async (sent) => {
    const r = await sendDue(database(rows), WS, 'token', 'info@test');
    assert.deepEqual(sent, ['sam1@lender.test']);
    assert.equal(r.sent, 1);
    assert.equal(rows.nurture_merchants[1].emails_sent, 0);
    assert.equal(rows.nurture_merchants[1].sending_step, null);
  }, () => { rows.nurture_settings[0].send_enabled = false; });
});

for (const on of [false, true]) test(`full run with the switch ${on ? 'on' : 'off'}: replies are read${on ? ' and due emails are sent' : ', nothing is sent'}`, async () => {
  const rows: Rows = { nurture_settings: [settings(on)], nurture_merchants: [person(1, { emails_sent: 1, last_contact_at: iso(-24 * HOUR) }), person(2)] };
  const reply = { id: 'in1', threadId: 'th9', internalDate: String(Date.now() - HOUR), payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Sam <sam1@lender.test>' }, { name: 'Subject', value: 'Re: hello' }],
    body: { data: Buffer.from('Yes, call me').toString('base64url') } } };
  await withGmail([reply], async (sent) => {
    const r = await tick(database(rows), WS, 'token', 'info@test');
    assert.equal(r.error, undefined);
    assert.equal(r.sendEnabled, on);
    assert.equal(r.replies.replies, 1);
    assert.equal(rows.nurture_merchants[0].status, 'interested');
    assert.equal(rows.nurture_events.filter((e) => e.direction === 'in').length, 1);
    assert.deepEqual(sent, on ? ['sam2@lender.test'] : []);
  });
});

test('switch off: a half-finished send is still checked in Gmail Sent, and not sent again', async () => {
  const rows: Rows = { nurture_settings: [settings(false)], nurture_merchants: [person(1, { sending_step: 1, updated_at: iso(-HOUR) })] };
  await withGmail([], async (sent) => {
    const r = await sendDue(database(rows), WS, 'token', 'info@test');
    assert.equal((r.recovered as any).requeued, 1);
    assert.equal(rows.nurture_merchants[0].sending_step, null);
    assert.deepEqual(sent, []);
  });
});

// ---------- restart after a pause ----------
const DAY = 24 * HOUR, MONDAY = Date.parse('2027-01-04T15:00:00Z'); // 10:00 in New York
const at = (day: string) => new Date(day + 'T15:00:00Z').toISOString();
const nyDay = (t: number) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(new Date(t));
/** Runs the sender every few minutes (the Railway runner: 5) with a pretend clock; returns when each email left and to whom. */
async function sendFor(rows: Rows, start: number, days: number, everyMin = 5) {
  const log: { t: number; to: string }[] = [];
  mock.timers.enable({ apis: ['Date'], now: start });
  try {
    await withGmail([], async (sent) => {
      for (let t = start; t < start + days * DAY; t += everyMin * 60_000) {
        mock.timers.setTime(t);
        const n = sent.length, r = await sendDue(database(rows), WS, 'token', 'info@test');
        assert.deepEqual(r.errors, []);
        for (const to of sent.slice(n)) log.push({ t, to });
      }
    });
  } finally { mock.timers.reset(); }
  return log;
}
const gaps = (log: { t: number }[]) => log.slice(1).map((x, i) => (x.t - log[i].t) / DAY);
/** Started long before the pause; `sent` emails went out back then. */
const behind = (n: number, sequence: string, sent: number, more = {}) => person(n, { sequence, emails_sent: sent, started_at: at('2026-12-01'), next_send_at: at('2026-12-10'),
  last_contact_at: sent ? at('2026-12-08') : null, last_reply_at: null, ...more });
const on = () => [settings(true)];

for (const every of [5, 15]) test(`after a pause, a run every ${every} minutes: one overdue email, then the normal days, to the end`, async () => {
  const rows: Rows = { nurture_settings: on(), nurture_merchants: [behind(1, 'stage_docs', 2)] };
  const log = await sendFor(rows, MONDAY, 14, every);
  assert.equal(log.length, 5); // emails 3 to 7, nothing skipped
  assert.equal(log[0].t, MONDAY);
  assert.deepEqual(log.map((x) => nyDay(x.t)), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
  assert.ok(gaps(log).every((g) => g >= 1));
});

test('weekends are still skipped after a late email', async () => {
  const log = await sendFor({ nurture_settings: on(), nurture_merchants: [behind(1, 'stage_docs', 4)] }, MONDAY + 3 * DAY, 8);
  assert.deepEqual(log.map((x) => nyDay(x.t)), ['Thu', 'Fri', 'Mon']);
});

test('on time: the planned dates do not change', async () => {
  const start = MONDAY - 2 * DAY; // a Saturday: email 1 moves to Monday, email 2 stays on day 7 (Friday), closer than the 6 days in the list
  const rows: Rows = { nurture_settings: on(), nurture_merchants: [person(1, { sequence: 'stage_funded', started_at: new Date(start).toISOString(), next_send_at: new Date(MONDAY).toISOString() })] };
  const log = await sendFor(rows, MONDAY, 35, 30);
  assert.deepEqual(log.map((x) => (x.t - start) / DAY + 1), [3, 7, 31]); // day 30 is a Sunday
});

test('the same address in two sequences: never two emails within a day', async () => {
  const two = { email: 'same@lender.test' };
  const rows: Rows = { nurture_settings: on(), nurture_merchants: [behind(1, 'stage_docs', 3, two), behind(2, 'lender_outreach', 1, two), behind(3, 'stage_docs', 6)] };
  const log = await sendFor(rows, MONDAY, 60, 15);
  const same = log.filter((x) => x.to === 'same@lender.test');
  assert.equal(same.length, 8); // 4 + 4: both sequences still finish
  assert.ok(gaps(same).every((g) => g >= 1), 'too close: ' + gaps(same));
  assert.equal(log.filter((x) => x.to === 'sam3@lender.test').length, 1); // other people are not held back
});

test('two runs at the same moment (5-minute runner and 15-minute check): one email', async () => {
  const two = { email: 'same@lender.test' };
  for (const people of [[behind(1, 'stage_docs', 3)], [behind(1, 'stage_docs', 3, two), behind(2, 'lender_outreach', 1, two)]]) {
    const rows: Rows = { nurture_settings: on(), nurture_merchants: people };
    mock.timers.enable({ apis: ['Date'], now: MONDAY });
    try {
      await withGmail([], async (sent) => {
        await Promise.all([1, 2, 3].map(() => sendDue(database(rows), WS, 'token', 'info@test')));
        assert.ok(sent.length <= 1, 'sent ' + sent.length);
        await sendDue(database(rows), WS, 'token', 'info@test');
        assert.equal(sent.length, 1);
        assert.ok(rows.nurture_merchants.every((m) => m.sending_step === null));
      });
    } finally { mock.timers.reset(); }
  }
});

test('a run holding an old copy of a person does not send the same step again', async () => {
  const rows: Rows = { nurture_settings: on(), nurture_merchants: [person(1), person(2)] };
  await withGmail([], async (sent) => {
    await sendDue(database(rows), WS, 'token', 'info@test');
    assert.deepEqual(sent, ['sam1@lender.test']);
  }, () => { rows.nurture_merchants[1].emails_sent = 1; }); // another run just sent person 2 their email 1
});

test('another run emails the same address just before the send: this run holds back', async () => {
  const two = { email: 'same@lender.test' };
  const rows: Rows = { nurture_settings: on(), nurture_merchants: [behind(1, 'stage_docs', 3, two), { ...behind(2, 'lender_outreach', 1, two), next_send_at: at('2027-02-01') }] };
  let reads = 0;
  // the switch is read a second time right before the lock: at that moment the other run finishes its email
  const db = database(rows, () => { if (++reads === 2) rows.nurture_merchants[1].last_contact_at = new Date(MONDAY).toISOString(); return null; });
  mock.timers.enable({ apis: ['Date'], now: MONDAY });
  try { await withGmail([], async (sent) => {
    await sendDue(db, WS, 'token', 'info@test');
    assert.equal(reads, 2);
    assert.deepEqual(sent, []);
    assert.equal(rows.nurture_merchants[0].sending_step, null);
    assert.equal(rows.nurture_merchants[0].next_send_at, new Date(MONDAY + DAY).toISOString());
  }); } finally { mock.timers.reset(); }
});

test('paused and resumed by hand: no second email the same day', async () => {
  const rows: Rows = { nurture_settings: on(), nurture_merchants: [behind(1, 'stage_docs', 2)] };
  assert.equal((await sendFor(rows, MONDAY, 0.02)).length, 1);
  mock.timers.enable({ apis: ['Date'], now: MONDAY + HOUR });
  try { await control(database(rows), WS, ['m1'], 'pause'); await control(database(rows), WS, ['m1'], 'resume'); } finally { mock.timers.reset(); }
  const log = await sendFor(rows, MONDAY + HOUR, 1.5);
  assert.deepEqual(log.map((x) => x.t), [MONDAY + DAY]);
});

test('Missed Payments after a pause: at least a day apart', async () => {
  const log = await sendFor({ nurture_settings: on(), nurture_merchants: [behind(1, 'missed_payments', 0)] }, MONDAY, 10);
  assert.equal(log.length, 5);
  assert.ok(gaps(log).every((g) => g >= 1));
});

test('New Lender Outreach: days 1, 3, 7, 14, 21, then finished', async () => {
  const started = new Date(MONDAY).toISOString();
  const rows: Rows = { nurture_settings: on(), nurture_merchants: [person(1, { started_at: started, next_send_at: started })] };
  const log = await sendFor(rows, MONDAY, 40, 60);
  assert.deepEqual(log.map((x) => (x.t - MONDAY) / DAY + 1), [1, 3, 7, 14, 21]);
  const late: Rows = { nurture_settings: on(), nurture_merchants: [behind(1, 'lender_outreach', 1), behind(2, 'lender_outreach', 5)] };
  assert.deepEqual(gaps(await sendFor(late, MONDAY, 40, 60)), [4, 7, 7]);
  assert.equal(late.nurture_merchants[1].status, 'completed'); // was stuck on an email 6 that does not exist
});

test('last email cannot be checked: nothing is sent to that person', async () => {
  const rows: Rows = { nurture_settings: on(), nurture_merchants: [behind(1, 'stage_docs', 2)] }, db = database(rows);
  const broken = { from: (t: string) => { const q = db.from(t); if (t === 'nurture_events') q.then = (ok: any, no: any) => Promise.resolve({ data: null, error: { message: 'down' } }).then(ok, no); return q; } } as any;
  mock.timers.enable({ apis: ['Date'], now: MONDAY });
  try { await withGmail([], async (sent) => {
    const r = await sendDue(broken, WS, 'token', 'info@test');
    assert.deepEqual(sent, []);
    assert.match(r.errors.join(), /could not check their last email/);
    assert.equal(rows.nurture_merchants[0].sending_step, null);
  }); } finally { mock.timers.reset(); }
});

// ---------- the On/Off button ----------
const g = globalThis as any;
const asRole = (access: string | null, rows: Rows, scopes = ['https://www.googleapis.com/auth/gmail.compose']) => { g.googleRow = { scopes }; g.who = access && { sb: database(rows), ws: WS, access, user: { id: 'u' }, memberId: 'u' }; };
const post = (body: any) => route.POST(new Request('http://test/api/nurture', { method: 'POST', body: JSON.stringify({ action: 'settings', ...body }) }));
const look = () => route.GET(new Request('http://test/api/nurture?only=switch'));

test('button: a Global Admin turns sending on and off', async () => {
  const rows: Rows = { nurture_settings: [settings(false)], nurture_merchants: [person(1)] };
  asRole('global_admin', rows);
  assert.deepEqual(await (await look()).json(), { on: false, waiting: 1 });
  assert.equal((await post({ send_enabled: true })).status, 200);
  assert.equal(rows.nurture_settings[0].send_enabled, true);
  assert.equal((await post({ send_enabled: false })).status, 200);
  assert.equal(rows.nurture_settings[0].send_enabled, false);
  asRole('global_admin', rows, []); // Google may not send
  assert.equal((await post({ send_enabled: true })).status, 403);
  assert.equal(rows.nurture_settings[0].send_enabled, false);
});

for (const role of ['admin', 'manager', 'rep', 'processor', 'accounting', 'viewer', null]) test(`button: ${role || 'signed out'} is refused and nothing changes`, async () => {
  for (const now of [true, false]) {
    const rows: Rows = { nurture_settings: [settings(now)], nurture_merchants: [] };
    asRole(role, rows);
    for (const body of [{ send_enabled: !now }, { send_enabled: !now, fill: {} }, { send_enabled: !now, application_url: '' }]) assert.equal((await post(body)).status, role ? 403 : 401);
    assert.equal((await look()).status, role ? 403 : 401);
    assert.deepEqual(rows.nurture_settings, [settings(now)].map((x) => ({ ...x, sheet_imported_at: rows.nurture_settings[0].sheet_imported_at, statements_imported_at: rows.nurture_settings[0].statements_imported_at })));
  }
});

test('settings: an incomplete request does not turn sending off; an Admin can still save the application link', async () => {
  const rows: Rows = { nurture_settings: [settings(true)], nurture_merchants: [] };
  asRole('global_admin', rows);
  for (const body of [{}, { send_enabled: null }, { send_enabled: 'false' }]) assert.equal((await post(body)).status, 400);
  asRole('admin', rows);
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ application_url: 'https://apply.test' })).status, 200);
  assert.equal(rows.nurture_settings[0].application_url, 'https://apply.test');
  assert.equal(rows.nurture_settings[0].send_enabled, true);
});

test('waiting people: each address once; not future, paused, stopped, excluded or another workspace; above 1,000 rows', async () => {
  const id = (n: number) => 'x' + String(n).padStart(5, '0');
  const many = Array.from({ length: 2300 }, (_, i) => person(i, { id: id(i) }));
  const extra = [{ email: 'SAM1@lender.test' }, { next_send_at: iso(HOUR) }, { next_send_at: null }, { status: 'paused' }, { status: 'stopped' }, { excluded_reason: 'Funded' }, { workspace_id: 'ws2' }];
  assert.equal(await waitingPeople(database({ nurture_merchants: [...many, ...extra.map((m, i) => person(9000 + i, { id: id(9000 + i), ...m }))] }), WS), 2300);
});
