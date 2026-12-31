// The nurture sending switch (nurture_settings.send_enabled): off or missing = no email leaves, replies are still read.
// Runs the real engine with a fake database, Gmail, AI and Slack. No network, no keys.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const FAKE: Record<string, string> = {
  'server-only': '',
  '@/lib/google/server': 'const no = async () => { throw new Error("not in tests"); }; export const SCOPES = no, WORKSPACE_MAILBOX = no, accessToken = no, authUrl = no, checkConnections = no, decrypt = no, encrypt = no, exchangeCode = no, fail = no, globalContext = no, google = no, googleConfig = no, ownerContext = no, requireReady = no, spreadsheetId = no, workspaceToken = no; export class HttpError extends Error {}',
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

type Rows = Record<string, any[]>;
/** A small in-memory stand-in for the Supabase client: only the calls the engine makes. */
function database(rows: Rows, settingsError?: () => string | null) {
  const from = (table: string) => {
    const tests: ((r: any) => boolean)[] = [];
    let act = 'select', values: any, conflict = 'workspace_id', max = Infinity;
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
      const hit = all.filter((r) => tests.every((t) => t(r))).slice(0, max);
      if (act === 'update') hit.forEach((r) => Object.assign(r, values));
      return { data: structuredClone(hit), error: null };
    };
    const one = async () => { const r = run(); return { ...r, data: r.data?.[0] ?? null }; };
    const add = (t: (r: any) => boolean) => { tests.push(t); return q; };
    const q: any = {
      select: () => q, order: () => q, limit: (n: number) => { max = n; return q; },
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
