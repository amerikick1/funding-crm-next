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
  '@/lib/jobs/queue': 'export const queueClient = () => ({ rpc: async () => ({ data: [], error: null }), from: (t) => globalThis.who.sb.from(t) });',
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
const { checkReplies, control, housekeeping, sequencePlans, stepsOf, waitingPeople } = await import('../lib/nurture/engine.ts');
const route = await import('../app/api/nurture/route.ts');

type Rows = Record<string, any[]>;
let saves = 0;
/** Like the trigger in the real database: every save of a person moves updated_at. The digits after the ms keep two saves apart. */
const touched = () => new Date().toISOString().slice(0, -1) + String(++saves % 1000).padStart(3, '0') + 'Z';
/** The statuses the real database allows (nurture_merchants_status_check). Any other save is refused, as there. */
const ALLOWED = ['not_started', 'drafts_ready', 'active', 'replied', 'interested', 'negotiating', 'ready', 'follow_up', 'paused', 'no_response', 'completed', 'stopped', 'opted_out', 'excluded'];
/** A small in-memory stand-in for the Supabase client: only the calls the engine makes. */
function database(rows: Rows, settingsError?: () => string | null) {
  const from = (table: string) => {
    const tests: ((r: any) => boolean)[] = [];
    let act = 'select', values: any, conflict = 'workspace_id', max = 1000, skip = 0, by = '', down = false; // Supabase gives at most 1,000 rows
    const run = () => {
      const broken = table === 'nurture_settings' && act === 'select' && settingsError?.();
      if (broken) return { data: null, error: { message: broken } };
      const all = (rows[table] ||= []);
      if (table === 'nurture_merchants' && act !== 'select' && values.status !== undefined && !ALLOWED.includes(values.status)) return { data: null, error: { message: 'new row for relation "nurture_merchants" violates check constraint "nurture_merchants_status_check"' } };
      if (act === 'insert') { all.push({ ...values }); return { data: [values], error: null }; }
      if (act === 'upsert') {
        const old = all.find((r) => conflict.split(',').every((k) => r[k] === values[k]));
        if (old) Object.assign(old, values); else all.push({ ...values });
        return { data: [values], error: null };
      }
      const found = all.filter((r) => tests.every((t) => t(r)));
      if (by) found.sort((a, b) => (a[by] < b[by] ? -1 : a[by] > b[by] ? 1 : 0) * (down ? -1 : 1));
      const hit = act === 'select' ? found.slice(skip, skip + max) : found;
      if (act === 'update') hit.forEach((r) => Object.assign(r, values, table === 'nurture_merchants' ? { updated_at: touched() } : {}));
      return { data: structuredClone(hit), count: found.length, error: null };
    };
    const one = async () => { const r = run(); return { ...r, data: r.data?.[0] ?? null }; };
    const add = (t: (r: any) => boolean) => { tests.push(t); return q; };
    const q: any = {
      select: () => q, order: (k: string, o?: any) => { by = k; down = o?.ascending === false; return q; }, range: (a: number, b: number) => { skip = a; max = Math.min(1000, b - a + 1); return q; }, limit: (n: number) => { max = n; return q; },
      insert: (v: any) => { act = 'insert'; values = v; return q; }, update: (v: any) => { act = 'update'; values = v; return q; },
      upsert: (v: any, o?: any) => { act = 'upsert'; values = v; conflict = o?.onConflict || conflict; return q; },
      or: (q2: string) => add((r) => q2.split(',').some((x) => { const [, k, v] = x.match(/^(\w+)\.like\.(.*)\*$/)!; return String(r[k] || '').startsWith(v); })),
      neq: (k: string, v: any) => add((r) => r[k] !== v), eq: (k: string, v: any) => add((r) => r[k] === v), in: (k: string, v: any[]) => add((r) => v.includes(r[k])),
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
    const first = await sendDue(database(rows), WS, 'token', 'info@test');
    assert.equal((first.recovered as any).requeued, 0); // not found once: Gmail may be slow, so it is checked a second time
    assert.equal(rows.nurture_merchants[0].sending_step, 1);
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 16 * 60_000 });
    try {
      const r = await sendDue(database(rows), WS, 'token', 'info@test');
      assert.equal((r.recovered as any).requeued, 1);
      assert.equal(rows.nurture_merchants[0].sending_step, null);
      assert.deepEqual(sent, []);
    } finally { mock.timers.reset(); }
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

// ---------- a job that stopped while sending ----------
const MIN = 60_000, ALL = ['offer', 'statements', 'renewal', 'lender_outreach', 'stage_docs', 'stage_ona', 'stage_review', 'stage_accepted', 'stage_funded', 'missed_payments', 'no_application', 'declined', 'referral'];
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
type Letter = { to: string; subject: string; at: number };
/** A pretend Gmail that remembers what was sent and answers "in:sent" searches by address, subject and time. */
class Gmail {
  sent: Letter[] = []; inbox: any[] = []; db!: any; rows: Rows;
  die = false; dead = false;       // die: the job stops right after the email left
  send: 'ok' | 'timeout, sent' | 'timeout, not sent' | 'error 500, sent' | 'refused' = 'ok';
  refusal: [number, string] = [400, 'Invalid To header']; // what Gmail says when it refuses
  search: 'ok' | 'error' | 'timeout' | 'broken' = 'ok';
  hidden = false;                  // Gmail does not show new emails yet
  slow: (() => Promise<void>) | null = null;
  constructor(rows: Rows) {
    this.rows = rows;
    const real = database(rows);
    this.db = { from: (t: string) => { if (this.dead) throw new Error('the job stopped'); return real.from(t); } };
  }
  fetch = async (url: string, init: RequestInit = {}) => {
    const u = new URL(String(url)), path = u.pathname.replace('/gmail/v1/users/me/', '');
    assert.equal(u.hostname, 'gmail.googleapis.com');
    if (init.method === 'POST') {
      if (this.send === 'refused') return Response.json({ error: { message: this.refusal[1] } }, { status: this.refusal[0] });
      if (this.send !== 'timeout, not sent') {
        const raw = Buffer.from(JSON.parse(String(init.body)).raw, 'base64url').toString();
        this.sent.push({ to: raw.match(/^To: (.*)$/m)![1].trim(), subject: Buffer.from(raw.match(/^Subject: =\?UTF-8\?B\?(.*)\?=/m)![1], 'base64').toString(), at: Date.now() });
      }
      if (this.die) this.dead = true;
      if (this.send.startsWith('timeout')) throw new Error('The operation was aborted due to timeout');
      if (this.send !== 'ok') return Response.json({ error: { message: 'Backend error' } }, { status: 500 });
      return Response.json({ id: 'out' + this.sent.length, threadId: 'th' });
    }
    const q = u.searchParams.get('q') || '';
    if (path !== 'messages') return Response.json(this.inbox.find((m) => path === 'messages/' + m.id));
    if (!/in:sent/.test(q)) return Response.json({ messages: this.inbox.map((m) => ({ id: m.id })) });
    const wait = this.slow, to = q.match(/ to:(\S+)/)![1], subject = q.match(/ subject:"(.*)"/)?.[1], after = +q.match(/ after:(\d+)/)![1];
    const hit = this.hidden ? -1 : this.sent.findIndex((x) => x.to === to && (!subject || x.subject.replace(/"/g, '') === subject) && x.at / 1000 >= after);
    if (wait) { this.slow = null; await wait(); }
    if (this.search === 'timeout') throw new Error('The operation was aborted due to timeout');
    if (this.search === 'error') return Response.json({ error: { message: 'Backend error' } }, { status: 503 });
    if (this.search === 'broken') return new Response('<html>oops', { status: 200 });
    return Response.json(hit < 0 ? { resultSizeEstimate: 0 } : { messages: [{ id: 'out' + (hit + 1), threadId: 'th' }] });
  };
  /** One pass of the sender at this time. */
  async run(t: number) {
    mock.timers.setTime(t); this.dead = false;
    try { return await sendDue(this.db, WS, 'token', 'info@test'); } catch (e) { assert.ok(this.dead, String(e)); return null; } finally { this.dead = false; }
  }
  /** The job stops right after the email left. */
  async crash(t: number) { this.die = true; const n = this.sent.length; await this.run(t); this.die = false; assert.equal(this.sent.length, n + 1); }
  get m() { return this.rows.nurture_merchants[0]; }
  switch(v: boolean) { this.rows.nurture_settings[0].send_enabled = v; }
}
async function pretend(people: any[], run: (g: Gmail) => Promise<void>) {
  const real = globalThis.fetch, box = new Gmail({ nurture_settings: [{ ...settings(true), fill: { Phone: '555' } }], nurture_merchants: people });
  mock.timers.enable({ apis: ['Date'], now: MONDAY });
  globalThis.fetch = box.fetch as any;
  try { await run(box); } finally { globalThis.fetch = real; mock.timers.reset(); }
}
const starting = (sequence: string, more = {}) => person(1, { sequence, started_at: new Date(MONDAY).toISOString(), next_send_at: new Date(MONDAY).toISOString(), gmail_thread_id: null, ...more });
/** What must be the same after a recovery and after a normal send. */
const place = ({ emails_sent, sending_step, status, next_send_at, next_action, last_contact_at, gmail_thread_id, extra }: any) => ({ emails_sent, sending_step, status, next_send_at, next_action, last_contact_at, gmail_thread_id, extra });

for (const seq of ALL) test(`stopped after every send, ${seq}: same dates and same end as normal, each email once`, async () => {
  const total = stepsOf({ sequence: seq }).length, normal: any[] = [];
  const play = (crash: boolean) => pretend([starting(seq)], async (g) => {
    let t = MONDAY;
    for (let i = 0; i < total; i++) {
      if (crash) await g.crash(t); else await g.run(t);
      g.switch(false); await g.run(t + 20 * MIN); g.switch(true); // recovery does its work, nothing new is sent
      if (crash) assert.deepEqual(place(g.m), normal[i], `email ${i + 1}`); else normal.push(structuredClone(place(g.m)));
      if (i + 1 < total) t = Math.max(t + 20 * MIN, Date.parse(g.m.next_send_at));
    }
    assert.equal(g.m.next_send_at, null);
    await g.run(t + 2 * DAY); await housekeeping(g.db, WS);
    assert.equal(g.m.status, 'active');
    await g.run(t + 4 * DAY); await housekeeping(g.db, WS);
    assert.equal(g.m.status, 'no_response');
    assert.equal(g.sent.length, total);
    assert.equal(new Set(g.sent.map((x) => x.subject)).size, total);
  });
  await play(false); await play(true);
});

test('recovery hours late: the next date still counts from the real send time', () => pretend([starting('stage_docs')], async (g) => {
  await g.crash(MONDAY);
  g.switch(false); await g.run(MONDAY + 9 * HOUR);
  assert.equal(g.m.last_contact_at, new Date(MONDAY).toISOString());
  assert.equal(g.m.next_send_at, new Date(MONDAY + DAY).toISOString());
}));

test('recovery days late: one overdue email, then the normal days', () => pretend([starting('stage_docs')], async (g) => {
  await g.crash(MONDAY);
  for (let t = MONDAY + 2 * DAY; t < MONDAY + 4 * DAY; t += 30 * MIN) await g.run(t);
  assert.deepEqual(g.sent.map((x) => (x.at - MONDAY) / DAY), [0, 2, 3]);
}));

test('the sheet import changes the locked person: the email is still found and not sent again', () => pretend([starting('offer')], async (g) => {
  await g.crash(MONDAY);
  mock.timers.setTime(MONDAY + 10 * MIN);
  await g.db.from('nurture_merchants').update({ phone: '5551234567' }).eq('id', 'm1');
  for (let t = MONDAY + 15 * MIN; t < MONDAY + 3 * HOUR; t += 5 * MIN) await g.run(t);
  assert.equal(g.sent.length, 1);
  assert.equal(g.m.emails_sent, 1);
  assert.equal(g.m.next_send_at, new Date(MONDAY + 2 * DAY).toISOString());
}));

test('locked before this fix (no saved send time), then changed: still found by its subject', () => pretend([starting('offer')], async (g) => {
  await g.crash(MONDAY);
  delete g.m.extra._sending_at;
  mock.timers.setTime(MONDAY + HOUR);
  await g.db.from('nurture_merchants').update({ phone: '5551234567' }).eq('id', 'm1');
  for (let t = MONDAY + 2 * HOUR; t < MONDAY + 5 * HOUR; t += 15 * MIN) await g.run(t);
  assert.equal(g.sent.length, 1);
  assert.equal(g.m.emails_sent, 1);
  assert.ok(g.m.next_send_at);
}));

test('two recoveries at once, one slow: the old result does not overwrite the new one', () => pretend([starting('missed_payments')], async (g) => {
  await g.crash(MONDAY);
  let go = () => {}; g.slow = () => new Promise<void>((ok) => { go = ok; });
  const slow = g.run(MONDAY + 20 * MIN);
  await sleep(20);
  await g.run(MONDAY + 20 * MIN); // the fast one finishes, and email 2 (due the same day) goes out
  assert.equal(g.sent.length, 2);
  go(); await slow;
  assert.equal(g.m.emails_sent, 2);
  await g.run(MONDAY + 25 * MIN);
  assert.deepEqual(g.sent.map((x) => x.subject), [...new Set(g.sent.map((x) => x.subject))]);
}));

for (const how of ['error', 'timeout', 'broken'] as const) test(`Gmail cannot be read (${how}): nothing changes, and the next run fixes it`, () => pretend([starting('stage_docs')], async (g) => {
  await g.crash(MONDAY);
  const before = structuredClone(g.m);
  g.search = how;
  for (const min of [20, 40, 60, 80]) { const r = await g.run(MONDAY + min * MIN); assert.equal(r!.recovered && (r!.recovered as any).errors.length, 1); }
  assert.deepEqual(g.m, before);
  assert.equal(g.sent.length, 1);
  g.search = 'ok'; await g.run(MONDAY + 100 * MIN);
  assert.equal(g.m.emails_sent, 1);
  assert.equal(g.m.next_send_at, new Date(MONDAY + DAY).toISOString());
  assert.equal(g.sent.length, 1);
}));

test('Gmail shows the email only at the second check: not sent again, and the person goes on', () => pretend([starting('stage_docs')], async (g) => {
  await g.crash(MONDAY);
  g.hidden = true; await g.run(MONDAY + 16 * MIN);
  assert.equal(g.m.sending_step, 1);
  g.hidden = false;
  for (let t = MONDAY + 20 * MIN; t <= MONDAY + 60 * MIN; t += 5 * MIN) await g.run(t);
  assert.equal(g.sent.length, 1);
  assert.equal(g.m.next_send_at, new Date(MONDAY + DAY).toISOString());
  assert.deepEqual(g.m.extra, {});
}));

test('two timers seconds apart are one check, and a Gmail error between the checks does not count', () => pretend([starting('stage_docs')], async (g) => {
  g.send = 'timeout, not sent'; await g.run(MONDAY); g.send = 'ok';
  await g.run(MONDAY + 16 * MIN); await g.run(MONDAY + 16 * MIN + 5000); await g.run(MONDAY + 21 * MIN);
  assert.equal(g.m.sending_step, 1);
  g.search = 'error'; await g.run(MONDAY + 32 * MIN); await g.run(MONDAY + 48 * MIN);
  assert.equal(g.m.sending_step, 1);
  assert.equal(g.sent.length, 0);
  g.search = 'ok'; await g.run(MONDAY + 50 * MIN);
  assert.equal(g.sent.length, 1);
}));

test('a "not found" note left from an earlier email does not count for the next one', () => pretend([starting('stage_docs', { extra: { _not_found_at: at('2026-12-01') } })], async (g) => {
  await g.crash(MONDAY);
  g.hidden = true; await g.run(MONDAY + 16 * MIN);
  assert.equal(g.m.sending_step, 1);
  g.hidden = false; await g.run(MONDAY + 32 * MIN);
  assert.equal(g.m.emails_sent, 1);
  assert.equal(g.sent.length, 1);
}));

for (const how of ['timeout, sent', 'error 500, sent', 'timeout, not sent'] as const) test(`no clear answer while sending (${how}): Gmail Sent decides, one email`, () => pretend([starting('stage_docs')], async (g) => {
  g.send = how; const r = await g.run(MONDAY); g.send = 'ok';
  assert.equal(r!.errors.length, 1);
  assert.equal(g.m.status, 'active');
  assert.equal(g.m.sending_step, 1);
  for (let t = MONDAY + 5 * MIN; t < MONDAY + 3 * HOUR; t += 5 * MIN) await g.run(t);
  assert.equal(g.sent.length, 1);
  assert.equal(g.m.emails_sent, 1);
  assert.ok(g.m.next_send_at);
}));

// Gmail clearly refuses, or there is no address: stopped with the reason, never tried again by itself
for (const [how, refusal, why] of [['the address', [400, 'Invalid To header'], /^Gmail refused this address: check the email address$/], ['the email', [413, 'Message too large'], /^Gmail refused this email 3 times: .*Message too large/]] as [string, [number, string], RegExp][])
  test(`Gmail refuses ${how} 3 times: stopped with the reason, and never tried again`, () => pretend([starting('stage_docs')], async (g) => {
    g.send = 'refused'; g.refusal = refusal;
    for (const min of [0, 5]) { await g.run(MONDAY + min * MIN); assert.equal(g.m.status, 'active'); assert.equal(g.m.sending_step, null); }
    const r = await g.run(MONDAY + 10 * MIN);
    assert.equal(r!.errors.length, 1);
    assert.deepEqual([g.m.status, g.m.sending_step, g.m.next_send_at], ['stopped', null, null]);
    assert.match(g.m.next_action, why);
    g.send = 'ok';
    for (let t = MONDAY + 15 * MIN; t < MONDAY + 3 * DAY; t += 2 * HOUR) await g.run(t);
    assert.equal(g.sent.length, 0);
  }));

for (const refusal of [[429, 'User-rate limit exceeded'], [403, 'Daily sending limit exceeded'], [401, 'Invalid Credentials']] as [number, string][])
  test(`the whole Gmail account is refused (${refusal[0]}): nobody is stopped, and they go on when it works again`, () => pretend([starting('stage_docs'), { ...starting('stage_docs'), id: 'm2', email: 'sam2@lender.test' }], async (g) => {
    g.send = 'refused'; g.refusal = refusal;
    for (let min = 0; min < 60; min += 5) {
      const r = await g.run(MONDAY + min * MIN);
      assert.equal(r!.errors.length, 2);
      assert.ok(g.rows.nurture_merchants.every((m) => m.status === 'active' && m.sending_step === null && m.next_send_at));
    }
    g.send = 'ok'; await g.run(MONDAY + 60 * MIN); await g.run(MONDAY + 65 * MIN);
    assert.deepEqual(g.sent.map((x) => x.to).sort(), ['sam1@lender.test', 'sam2@lender.test']);
  }));

for (const locked of [false, true]) test(`no email address${locked ? ', while locked' : ''}: stopped with the reason, nothing is sent`, () => pretend([starting('stage_docs', { email: '', ...(locked ? { sending_step: 1, updated_at: new Date(MONDAY - HOUR).toISOString() } : {}) })], async (g) => {
  for (const min of [0, 20, 60, 600]) await g.run(MONDAY + min * MIN);
  assert.deepEqual([g.m.status, g.m.sending_step, g.m.next_send_at, g.m.next_action], ['stopped', null, null, 'No email address: add the email address']);
  assert.equal(g.sent.length, 0);
}));

test('no email address while locked, but opted out: the opt-out stays', () => pretend([starting('stage_docs', { email: '', status: 'opted_out', next_action: 'Keep this', sending_step: 1, updated_at: new Date(MONDAY - HOUR).toISOString() })], async (g) => {
  await g.run(MONDAY);
  assert.deepEqual([g.m.status, g.m.sending_step, g.m.next_send_at, g.m.next_action], ['opted_out', null, null, 'Keep this']);
}));

/** The database refuses every save of a person that matches. */
const refuseSaves = (g: Gmail, when: (v: any) => boolean) => {
  const real = g.db;
  g.db = { from: (t: string) => { const q = real.from(t), update = q.update; if (t === 'nurture_merchants') q.update = (v: any) => { update(v); if (when(v)) q.then = (ok: any, no: any) => Promise.resolve({ data: null, error: { message: 'save refused' } }).then(ok, no); return q; }; return q; } };
};
const SAVES: [string, any, (g: Gmail) => void, (v: any) => boolean][] = [
  ['the first refusal', {}, (g) => { g.send = 'refused'; }, (v) => v.sending_step === null],
  ['stopping after 3 refusals', { extra: { tries: { s1: 2 } } }, (g) => { g.send = 'refused'; }, (v) => v.status === 'stopped'],
  ['stopping without an address', { email: '' }, () => {}, (v) => v.status === 'stopped'],
  ['stopping without an address while locked', { email: '', sending_step: 1, updated_at: new Date(MONDAY - HOUR).toISOString() }, () => {}, (v) => v.status === 'stopped'],
  ['the result of a normal send', {}, () => {}, (v) => v.emails_sent === 1],
];
for (const [what, more, prepare, when] of SAVES) test(`a save that fails is reported: ${what}`, () => pretend([starting('stage_docs', more)], async (g) => {
  prepare(g); refuseSaves(g, when);
  const r = await g.run(MONDAY);
  assert.match(r!.errors.join('\n'), /save refused/);
}));

test('a recovery that cannot read Gmail is in the errors people get to see', () => pretend([starting('stage_docs')], async (g) => {
  await g.crash(MONDAY); g.search = 'error';
  assert.match((await g.run(MONDAY + 20 * MIN))!.errors.join('\n'), /Gmail said: Backend error/);
}));

test('Settings: "Nurture emails, failed" counts who was stopped by a refusal or a missing address, not who was stopped by hand', async () => {
  const jobs = await import('../app/api/jobs/route.ts'), stop = (n: number, next_action: string) => person(n, { status: 'stopped', next_action });
  asRole('global_admin', { nurture_merchants: [stop(1, 'Gmail refused this address: check the email address'), stop(2, 'Gmail refused this email 3 times: too large'), stop(3, 'No email address: add the email address'), stop(4, 'Stopped by you'), stop(5, 'Sequence stopped'), person(6)] });
  assert.deepEqual((await (await jobs.GET()).json()).nurture, { done: 0, waiting: 1, failed: 3 });
});

test('switch off: the record is repaired and nothing is sent; switch on: one email', () => pretend([starting('stage_docs')], async (g) => {
  await g.crash(MONDAY);
  g.switch(false);
  for (let t = MONDAY + 20 * MIN; t < MONDAY + 3 * DAY; t += 4 * HOUR) await g.run(t);
  assert.equal(g.sent.length, 1);
  assert.equal(g.m.next_send_at, new Date(MONDAY + DAY).toISOString());
  g.switch(true);
  await g.run(MONDAY + 3 * DAY); await g.run(MONDAY + 3 * DAY + 5 * MIN);
  assert.equal(g.sent.length, 2);
}));

for (const status of ['paused', 'stopped', 'interested', 'opted_out']) test(`${status} while locked: the email is counted, no new date, the status stays`, () => pretend([starting('stage_docs')], async (g) => {
  await g.crash(MONDAY);
  Object.assign(g.m, { status, next_action: 'Keep this', next_send_at: null });
  await g.run(MONDAY + 20 * MIN); await g.run(MONDAY + 3 * DAY);
  assert.deepEqual([g.m.status, g.m.next_action, g.m.next_send_at, g.m.emails_sent, g.m.sending_step], [status, 'Keep this', null, 1, null]);
  assert.equal(g.sent.length, 1);
}));

const letter = (id: string, t: number) => ({ id, threadId: 'th', internalDate: String(t), payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Sam <sam1@lender.test>' }, { name: 'Subject', value: 'Re: hello' }], body: { data: Buffer.from('Yes, call me').toString('base64url') } } });
test('a reply to the first email while the person is locked: read, and no more emails', () => pretend([starting('stage_docs')], async (g) => {
  await g.crash(MONDAY);
  g.inbox = [letter('in1', MONDAY + 3 * MIN)];
  mock.timers.setTime(MONDAY + 5 * MIN);
  assert.equal((await checkReplies(g.db, WS, 'token', new Date(MONDAY))).replies, 1);
  g.inbox = [];
  for (let t = MONDAY + 20 * MIN; t < MONDAY + 4 * DAY; t += 6 * HOUR) await g.run(t);
  assert.equal(g.m.status, 'interested');
  assert.equal(g.m.last_contact_at, new Date(MONDAY + 3 * MIN).toISOString());
  assert.equal(g.m.emails_sent, 1);
  assert.equal(g.sent.length, 1);
}));
test('an older email from someone whose first email is locked is not a reply', () => pretend([starting('stage_docs')], async (g) => {
  await g.crash(MONDAY);
  g.inbox = [letter('in1', MONDAY - 5 * MIN)];
  assert.equal((await checkReplies(g.db, WS, 'token', new Date(MONDAY))).replies, 0);
  assert.equal(g.m.status, 'active');
}));

// ---------- the number of emails and the days on the Nurture pages ----------
test('the pages show the number of emails and the days the sender really uses', async () => {
  const plans = sequencePlans();
  assert.deepEqual(Object.keys(plans).sort(), [...ALL].sort());
  assert.match(plans.offer, /^Sequence emails: 6, on days 1, 3, 5, 7, 10 and 14\./);
  assert.match(plans.statements, /^Sequence emails: 8, on days 1, 4, 8, 11, 15, 18, 22 and 25\./);
  assert.match(plans.stage_docs, /^Sequence emails: 7, one each workday\./);
  assert.match(plans.referral, /^Sequence emails: 1, on day 95\./);
  for (const seq of ALL) await pretend([starting(seq, { next_send_at: null })], async (g) => {
    const shown = plans[seq], total = +shown.match(/emails: (\d+)/)![1];
    const days = /each workday/.test(shown) ? null : shown.match(/on days? ([\d, and]+)\./)![1].split(/, | and /).map(Number);
    await control(g.db, WS, ['m1'], 'resume'); // gives the first date the sender would use
    let t = MONDAY;
    for (let i = 0; i < total; i++) { t = Math.max(t, Date.parse(g.m.next_send_at)); await g.run(t); }
    assert.equal(g.sent.length, total, seq);
    assert.equal(g.m.next_send_at, null, seq);
    const weekday = (d: number) => { let x = MONDAY + (d - 1) * DAY; while (/moved to the next weekday/.test(shown) && ['Sat', 'Sun'].includes(nyDay(x))) x += DAY; return x; };
    if (days) assert.deepEqual(g.sent.map((x) => x.at), days.map(weekday), seq);
    else assert.ok(g.sent.every((x) => !['Sat', 'Sun'].includes(nyDay(x.at))), seq);
  });
});
