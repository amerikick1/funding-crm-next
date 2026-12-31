// Only @allstatefundpros.com emails can join, and everyone new starts as Read-only (viewer).
// Reads the migration and the two pages, and runs the real API routes as a viewer. No database, network or keys.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (f: string) => readFileSync(root + f, 'utf8');
const SQL = read('supabase/migrations/20270101000053_company_only.sql').replace(/--.*$/gm, '');
const JOIN = SQL.match(/create function private\.grant_membership[\s\S]*?end \$\$;/)![0];
const ALERT = SQL.match(/create or replace function private\.notify_new_member[\s\S]*?end \$\$;/)![0];

// ---------- the migration ----------
test('email rule: only an exact company address passes', () => {
  const rule = JOIN.match(/coalesce\(lower\(u\.email\), ''\) !~ '([^']+)' then return;/);
  assert.ok(rule, 'the rule refuses by returning early');
  const ok = (e: string) => new RegExp(rule[1]).test(e.toLowerCase());
  for (const e of ['jean@allstatefundpros.com', 'Jean.Smith+1@AllStateFundPros.com']) assert.ok(ok(e), e);
  for (const e of ['', 'a@gmail.com', 'a@allstatefundpros.com.evil.com', 'a@myallstatefundpros.com', 'a@mail.allstatefundpros.com', 'a@allstatefundpros.co', 'a@allstatefundprosxcom',
    '@allstatefundpros.com', '"x@allstatefundpros.com"@evil.com', 'x@evil.com@allstatefundpros.com', 'a@allstatefundpros.com\n', 'a b@allstatefundpros.com']) assert.ok(!ok(e), JSON.stringify(e));
});

test('the email rule comes before every way in, so an invite does not get around it', () => {
  const rule = JOIN.indexOf('allstatefundpros');
  for (const way of ['from public.invites', 'insert into public.members', 'update public.members', 'insert into public.workspaces']) assert.ok(rule > 0 && rule < JOIN.indexOf(way), way);
});

test('everyone new is a viewer; a linked rep becomes a viewer and any other role stays', () => {
  const inserts = JOIN.match(/insert into public\.members\([\s\S]*?;/g)!;
  assert.equal(inserts.length, 3); // invite, very first account, normal sign-up
  assert.equal(inserts.filter((x) => /'agent', 'viewer'/.test(x)).length, 2);
  assert.match(inserts.find((x) => !/'viewer'/.test(x))!, /'owner'.*'u1'/);
  const links = JOIN.match(/update public\.members set[\s\S]*?;/g)!;
  assert.equal(links.length, 2); // invite tied to a name, first name
  for (const l of links) { assert.match(l, /access = case when access = 'rep' then 'viewer' else access end/); assert.match(l, /user_id is null/); }
  assert.doesNotMatch(JOIN, /inv\.role/);
});

test('the migration is one transaction and changes only the two functions', () => {
  assert.match(SQL.trim(), /^begin;[\s\S]*commit;/);
  assert.deepEqual([...SQL.matchAll(/create (?:or replace )?function ([\w.]+)/g)].map((m) => m[1]), ['private.grant_membership', 'private.notify_new_member']);
  const outside = SQL.replace(JOIN, '').replace(ALERT, '');
  assert.doesNotMatch(outside, /\b(insert into|update public|delete from|alter|truncate|grant|revoke|create (table|policy|trigger)|drop (table|policy|trigger|column))\b/i);
});

test('the alert says Read-only and that they cannot change anything, only for a viewer', () => {
  assert.match(ALERT, /when 'viewer' then 'Read-only'/);
  assert.match(ALERT, /case when new\.access = 'viewer' then ' They can''t change anything\.' else '' end/);
  assert.doesNotMatch(ALERT, /own deals/);
});

// ---------- the pages ----------
test('sign-up and no-access pages say the new rules', () => {
  const signup = read('app/(auth)/signup/page.tsx'), none = read('app/(auth)/no-access/page.tsx');
  for (const p of [signup, none]) { assert.match(p, /Only @allstatefundpros\.com emails can join/); assert.doesNotMatch(p, /invite/i); }
  assert.match(signup, /New accounts start as Read-only/);
});

// ---------- a viewer on the real API routes ----------
const g = globalThis as any;
const FAKE: Record<string, string> = {
  'server-only': '',
  'next/headers': 'export const cookies = async () => ({ getAll: () => [], get: () => undefined, set() {} });',
  'next/server': 'export const NextResponse = Response, NextRequest = Request, after = () => { throw new Error("background work started"); };',
  '@/lib/supabase/server': 'export const createClient = async () => globalThis.fakeDb("person");',
  '@supabase/supabase-js': 'export const createClient = () => globalThis.fakeDb("server");',
};
registerHooks({
  resolve(s, c, next) {
    if (s in FAKE) return { url: 'data:text/javascript,' + encodeURIComponent(FAKE[s]), shortCircuit: true };
    const own = !!c.parentURL?.startsWith('file:') && !c.parentURL.includes('/node_modules/');
    const base = s.startsWith('@/') ? root + s.slice(2) : s.startsWith('.') && own ? fileURLToPath(new URL(s, c.parentURL)) : '';
    for (const f of base ? [base, base + '.ts', base + '.tsx', base + '/index.ts'] : []) if (existsSync(f) && statSync(f).isFile()) return next(pathToFileURL(f).href, c);
    return next(s, c);
  },
  load(url, c, next) { // Node cannot run "constructor(public status: number, ...)" (HttpError, ClaudeError): write it out, the rest stays as it is
    if (!url.startsWith(pathToFileURL(root).href) || url.includes('/node_modules/') || !/\.tsx?$/.test(url)) return next(url, c);
    const source = readFileSync(fileURLToPath(url), 'utf8').replace(/constructor\(([^)]*public [^)]*)\) \{ super\((\w+)\);/g, (_m, args: string, msg: string) => {
      const own = [...args.matchAll(/public (\w+)/g)].map((x) => x[1]);
      return `${own.map((k) => `${k}: any;`).join(' ')} constructor(${args.replace(/public /g, '')}) { super(${msg}); ${own.map((k) => `this.${k} = ${k};`).join(' ')}`;
    });
    return { format: 'module-typescript', source, shortCircuit: true };
  },
});
Object.assign(process.env, { NEXT_PUBLIC_SUPABASE_URL: 'http://db.test', SUPABASE_SERVICE_ROLE_KEY: 'not-a-key', ANTHROPIC_API_KEY: 'not-a-key' }); // so only the role can be the reason for a refusal
let writes: string[] = [];
g.fetch = async (u: any) => { writes.push('network ' + u); throw new Error('network blocked in tests: ' + u); };
/** Answers every read with the viewer's own row, and notes every write. */
g.fakeDb = (who: string) => {
  const row = { id: 'm1', workspace_id: 'w1', name: 'Vi', role: 'agent', access: 'viewer', owner_id: 'm1', code: 'D-1', body: 'x', extra: {} };
  const from = (table: string) => {
    let one = false;
    const q: any = new Proxy({}, { get: (_t, k: string) => {
      if (k === 'then') return (done: any) => done({ data: one ? row : [row], error: null });
      return () => { if (['insert', 'update', 'upsert', 'delete'].includes(k)) writes.push(`${who} ${k} ${table}`); if (k === 'single' || k === 'maybeSingle') one = true; return q; };
    } });
    return q;
  };
  return { from, rpc: async (f: string) => { writes.push(`${who} rpc ${f}`); return { data: null, error: null }; }, auth: { getUser: async () => ({ data: { user: { id: 'u1', email: 'vi@allstatefundpros.com' } } }) } };
};

const CALLS: [string, any?][] = [
  ['permissions', { member: 'm1', access: 'admin' }], ['deals/activity', { action: 'edit', id: 'a1', text: 'new' }], ['deals/activity', { action: 'pin', id: 'a1' }], ['deals/activity', { action: 'delete', id: 'a1' }],
  ['deals/read-docs', { deal: 'D-1' }], ['claude/json', { prompt: 'hello' }], ['claude/suggestions'], ['tasks/cleanup'], ['renewals/import', { items: [{}] }], ['fundings/renewal-date', { code: 'F1', renewal_date: '2027-02-01' }],
  ['fundings/book'], ['fundings/book/write'], ['jobs'], ['alerts/slack'], ['nurture', { action: 'settings', send_enabled: true }], ['workflows', { action: 'create' }], ['workflows/enroll'], ['workflows/seed'],
  ['social', { action: 'save' }], ['social', { action: 'delete' }], ['social', { action: 'disconnect' }], ['social/sheet', { row: 2 }], ['jotform/sync'], ['jotform/process', { id: 'j1' }], ['jotform/webhooks', { baseUrl: 'https://a.test' }],
  ['google/disconnect'], ['google/sheets/import'], ['google/sheets/source'], ['google/sheets/inspect'], ['google/sheets/lenders'], ['google/gmail/sync'], ['google/gmail/process'], ['google/gmail/repair'], ['google/gmail/drafts'],
  ['google/gmail/statements'], ['google/gmail/jotform'], ['google/gmail/watch'], ['google/gmail/overview'], ['google/gmail/send-test'],
];
for (const [path, body] of CALLS) test(`viewer is refused: POST /api/${path}${body?.action ? ' ' + body.action : ''}`, async () => {
  const route = await import(`../app/api/${path}/route.ts`);
  writes = [];
  const res = await route.POST(new Request(`http://test/api/${path}`, { method: 'POST', body: JSON.stringify(body || {}) }));
  assert.equal(res.status, 403, await res.text());
  assert.deepEqual(writes, []);
});
