// A fake database, Gmail and AI for the tests of the nurture emails and opt-outs. No network, no keys, nothing is sent.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { registerHooks } from 'node:module';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const FAKE: Record<string, string> = {
  'server-only': '',
  '@/lib/google/server': 'export const workspaceToken = async () => ({ token: "t", row: {} }), google = async (t, u) => globalThis.fakeSheet(decodeURIComponent(u)), accessToken = async () => ({}), ownerContext = async () => ({}), requireReady = async () => {}, fail = (e) => Response.json({ error: e.message }, { status: 500 }); export class HttpError extends Error {}',
  '@/lib/google/background': 'export const adminClient = () => null;',
  '@/lib/google/stamp': 'export const changeExtra = async () => {}, stampIn = async () => {};',
  '@/lib/jobs/queue': 'export const queueClient = (sb) => sb;',
  '@/lib/claude/server': 'export const askJson = async (prompt) => globalThis.fakeAi(prompt);',
  '@/lib/alerts/errors': 'export const watched = (sb, ws, what, job) => job(); export const tellErrors = async (sb, ws, what, list) => { (globalThis.told ||= []).push(what, ...list); return true; }; export const esc = String; export const dealLink = String;',
  '@/lib/alerts/slack': 'export const sendSlack = async () => true, slackBullets = (...x) => JSON.stringify(x), alertTitle = (...x) => x.join(" ");',
};
registerHooks({
  resolve(s, c, next) {
    const own = !!c.parentURL?.startsWith('file:') && !c.parentURL.includes('/node_modules/');
    const name = own && s.startsWith('.') ? '@/' + fileURLToPath(new URL(s, c.parentURL)).slice(root.length) : s; // './slack' inside lib/alerts is the same file
    if (name in FAKE) return { url: 'data:text/javascript,' + encodeURIComponent(FAKE[name]), shortCircuit: true };
    const base = s.startsWith('@/') ? root + s.slice(2) : s.startsWith('.') && own ? fileURLToPath(new URL(s, c.parentURL)) : '';
    for (const f of base ? [base, base + '.ts', base + '.tsx', base + '/index.ts'] : []) if (existsSync(f) && statSync(f).isFile()) return next(pathToFileURL(f).href, c);
    return next(s, c);
  },
});
globalThis.fetch = (async (u: string) => { throw new Error('network blocked in tests: ' + u); }) as any;

// the pause of 6 seconds between two workflow emails is skipped
const wait = globalThis.setTimeout;
globalThis.setTimeout = ((f: any, ms = 0, ...a: any[]) => wait(f, ms === 6000 ? 0 : ms, ...a)) as any;

export const WS = 'ws1';
export type Rows = Record<string, any[]>;
/** Makes one kind of save or read fail. 'silent' = the database changes nothing but gives no error. */
export type Broken = (table: string, act: string, values?: any) => boolean | 'silent';
let ids = 0;
export function database(rows: Rows, broken: Broken = () => false) {
  const calls: { table: string; act: string }[] = [];
  const from = (table: string) => {
    const tests: ((r: any) => boolean)[] = [];
    let act = 'select', values: any, conflict = '', ignore = false, max = 1000, skip = 0, by = '', down = false;
    const run = () => {
      if (act !== 'select') calls.push({ table, act });
      const bad = broken(table, act, values);
      if (bad === 'silent') return { data: [], error: null };
      if (bad) return { data: null, error: { message: `${table} ${act} is broken` } };
      const all = (rows[table] ||= []);
      if (act === 'insert' || act === 'upsert') {
        const made: any[] = [];
        for (const v of [values].flat()) {
          const old = act === 'upsert' && all.find((r) => (conflict || 'workspace_id').split(',').every((k) => r[k] === v[k]));
          if (act === 'insert' && v.gmail_message_id && all.some((r) => r.gmail_message_id === v.gmail_message_id)) return { data: null, error: { message: 'duplicate key' } };
          if (old) { if (!ignore) { Object.assign(old, v); made.push(old); } } else { const r = { id: 'new' + ++ids, ...v }; all.push(r); made.push(r); }
        }
        return { data: structuredClone(made), error: null };
      }
      const found = all.filter((r) => tests.every((t) => t(r)));
      if (act === 'delete') { rows[table] = all.filter((r) => !found.includes(r)); return { data: structuredClone(found), error: null }; }
      if (act === 'update') { found.forEach((r) => Object.assign(r, values)); return { data: structuredClone(found), error: null }; }
      if (by) found.sort((a, b) => (a[by] < b[by] ? -1 : a[by] > b[by] ? 1 : 0) * (down ? -1 : 1));
      return { data: structuredClone(found.slice(skip, skip + max)), count: found.length, error: null };
    };
    const one = async () => { const r: any = run(); return { ...r, data: r.data?.[0] ?? null }; };
    const add = (t: (r: any) => boolean) => { tests.push(t); return q; };
    const like = (p: string) => new RegExp('^' + p.replace(/\\([\\%_])|[.*+?^${}()|[\]]|%|_/g, (x, lit) => (lit ? (/\w/.test(lit) ? lit : '\\' + lit) : x === '%' ? '.*' : x === '_' ? '.' : '\\' + x)) + '$', 'i');
    const q: any = {
      select: () => q, order: (k: string, o?: any) => { by = k; down = o?.ascending === false; return q; }, limit: (n: number) => { max = n; return q; },
      range: (a: number, b: number) => { skip = a; max = Math.min(1000, b - a + 1); return q; },
      insert: (v: any) => { act = 'insert'; values = v; return q; }, update: (v: any) => { act = 'update'; values = v; return q; }, delete: () => { act = 'delete'; return q; },
      upsert: (v: any, o?: any) => { act = 'upsert'; values = v; conflict = o?.onConflict || ''; ignore = !!o?.ignoreDuplicates; return q; },
      eq: (k: string, v: any) => add((r) => r[k] === v), neq: (k: string, v: any) => add((r) => r[k] !== v), in: (k: string, v: any[]) => add((r) => v.includes(r[k])),
      is: (k: string, v: any) => add((r) => (r[k] ?? null) === v), not: (k: string, _op: string, v: any) => add((r) => (r[k] ?? null) !== v),
      lt: (k: string, v: any) => add((r) => r[k] != null && r[k] < v), lte: (k: string, v: any) => add((r) => r[k] != null && r[k] <= v), gt: (k: string, v: any) => add((r) => r[k] != null && r[k] > v),
      like: (k: string, v: string) => add((r) => like(v).test(String(r[k] ?? ''))), ilike: (k: string, v: string) => add((r) => like(v).test(String(r[k] ?? ''))),
      maybeSingle: one, single: one, then: (ok: any, no: any) => Promise.resolve().then(run).then(ok, no),
    };
    return q;
  };
  /** The database functions of the Email Workflows, as far as the sender needs them: who is opted out gets nothing (email_workflow_blocked). */
  const rpc = async (name: string, a: any) => {
    const people = (rows.email_workflow_people ||= []), history = (rows.email_workflow_history ||= []);
    const blocked = (email: string) => [...(rows.nurture_merchants || []), ...people].some((r) => r.status === 'opted_out' && r.email === email);
    if (name === 'email_workflow_stop') { const hit = people.filter((p) => a.p_people.includes(p.id) && p.status === 'active'); hit.forEach((p) => Object.assign(p, { status: a.p_status, note: a.p_note })); return { data: hit.length, error: null }; }
    if (name === 'email_workflow_claim') {
      const out: any[] = [];
      for (const p of people.filter((x) => x.status === 'active' && x.next).slice(0, a.p_limit)) {
        if (blocked(p.email)) { p.status = 'stopped'; continue; }
        const h = { id: 'h' + ++ids, workspace_id: WS, person_id: p.id, workflow_id: p.workflow_id, kind: 'email', status: 'sending', at: new Date().toISOString() }; history.push(h);
        out.push({ history_id: h.id, person_id: p.id, email: p.email, name: p.name || '', ...p.next }); p.next = null;
      }
      return { data: out, error: null };
    }
    if (name === 'email_workflow_result') { const h = history.find((x) => x.id === a.p_history); h.status = a.p_result; return { data: a.p_result, error: null }; }
    return { data: 0, error: null };
  };
  return { from, rpc, calls } as any;
}

export type Sent = { to: string; subject: string; text: string; html: string };
const part = (raw: string, type: string) => Buffer.from((raw.match(new RegExp(`Content-Type: ${type}[^\\r\\n]*\\r\\nContent-Transfer-Encoding: base64\\r\\n\\r\\n([A-Za-z0-9+/=\\r\\n]+)`, 'i')) || ['', ''])[1], 'base64').toString();
/** Gmail: keeps what is sent; `inbox` holds the emails it can be asked for. asked = the searches. */
export async function withGmail(inbox: any[], run: (sent: Sent[], asked: string[]) => Promise<void>) {
  const real = globalThis.fetch, sent: Sent[] = [], asked: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(String(url)), path = u.pathname.replace('/gmail/v1/users/me/', '');
    if (u.hostname !== 'gmail.googleapis.com') throw new Error(`unexpected address ${url}`);
    if (init.method === 'POST') {
      const raw = Buffer.from(JSON.parse(String(init.body)).raw, 'base64url').toString();
      sent.push({ to: (raw.match(/^To: (.*)$/m) || [])[1].trim(), subject: Buffer.from((raw.match(/^Subject: =\?UTF-8\?B\?(.*?)\?=/m) || ['', ''])[1], 'base64').toString(), text: part(raw, 'text/plain'), html: part(raw, 'text/html') });
      return Response.json({ id: 'out' + sent.length, threadId: 'th' + sent.length });
    }
    if (path === 'messages') { asked.push(u.search); return Response.json({ messages: /in:sent/.test(u.searchParams.get('q') || '') ? [] : inbox.map((m) => ({ id: m.id })) }); }
    return Response.json(inbox.find((m) => path === 'messages/' + m.id));
  }) as typeof fetch;
  try { await run(sent, asked); } finally { globalThis.fetch = real; }
}

export const HOUR = 3600e3, iso = (ms: number) => new Date(Date.now() + ms).toISOString();
/** An email that came in. */
export const letter = (id: string, from: string, text: string, { subject = 'Re: hello', ago = HOUR, headers = [] as { name: string; value: string }[] } = {}) => ({
  id, threadId: 'th', internalDate: String(Date.now() - ago), snippet: text.slice(0, 200),
  payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: from }, { name: 'Subject', value: subject }, ...headers], body: { data: Buffer.from(text).toString('base64url') } } });
/** Someone in a sequence who got the first email yesterday and is due for the next. */
export const inSequence = (id: string, email: string, more = {}) => ({ id, workspace_id: WS, source_key: id, sequence: 'missed_payments', status: 'active', business: 'Biz ' + id, lender: '', contact_name: 'Sam Lee', email, phone: '(212) 555-0101',
  emails_sent: 1, sending_step: null, next_send_at: iso(-HOUR), started_at: iso(-25 * HOUR), last_contact_at: iso(-24 * HOUR), last_reply_at: null, updated_at: iso(-24 * HOUR), excluded_reason: null, extra: {}, ...more });
export const inWorkflow = (id: string, email: string, more = {}) => ({ id, workspace_id: WS, workflow_id: 'w1', email, name: 'Sam Lee', business: 'Biz', phone: '', status: 'active', note: '', step_id: 's1', joined_at: iso(-48 * HOUR), due_at: iso(-HOUR), ...more });
export const gotEmail = (person: string) => ({ id: 'sent-' + person, workspace_id: WS, workflow_id: 'w1', person_id: person, kind: 'email', status: 'sent', at: iso(-24 * HOUR) });
export const settings = (more = {}) => ({ workspace_id: WS, send_enabled: true, sheet_imported_at: iso(0), statements_imported_at: iso(0), ...more });
