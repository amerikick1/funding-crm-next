/* eslint-disable @typescript-eslint/no-explicit-any */
// Two people work on the same records at the same time: only what was changed on a screen is saved, so nobody's work is
// written over by an old screen. The database is a fake in memory that several tabs share, with the rules that matter here
// (who sees and changes what, updated_at moves with every change); the engine is the real crm-engine.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orFilter } from './or_filter.ts';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url));
registerHooks({
  resolve(s, c, next) {
    const base = s.startsWith('@/') ? root + s.slice(2) : s.startsWith('./') && c.parentURL?.startsWith('file:') && !c.parentURL.includes('node_modules') ? fileURLToPath(new URL(s, c.parentURL)) : '';
    for (const f of base ? [base, base + '.ts'] : []) if (existsSync(f) && statSync(f).isFile()) return next(pathToFileURL(f).href, c);
    return next(s, c);
  },
});
const { addTimeline, createSync, load } = await import('../lib/crm/sync.ts');
const { CLEAN_UPS } = await import('../lib/crm/timeline.ts');
const ENGINE = readFileSync(new URL('../public/legacy/crm-engine.js', import.meta.url), 'utf8');

type Row = Record<string, any>;
const WS = 'ws-1', OLD = '2026-10-01T00:00:00.000Z';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const people: Row = { boss: 'global_admin', admin: 'admin', mgr: 'manager', proc: 'processor', rep: 'rep', other: 'rep' };
const roleOf = (access: string) => (['global_admin', 'admin'].includes(access) ? 'owner' : 'agent');

// ---------- one database, one client per person ----------
type Request = { table: string; op: string; rows: Row[]; hit: number };
type Db = { tables: Record<string, Row[]>; log: Request[]; now: number; most: number; clock: number;
  before?: (table: string, op: string, rows: Row[]) => void; refuse?: (table: string, r: Row) => Row | undefined; down?: (table: string, op: string, rows: Row[]) => boolean; lose?: (table: string, op: string) => boolean };
const stamp = (db: Db) => new Date(Date.parse('2026-12-01T00:00:00Z') + ++db.clock).toISOString();
const OWNER_ONLY = ['members', 'pipeline_stages', 'workflows', 'eligibility_rules', 'integrations', 'webhooks', 'phone_numbers', 'lenders', 'campaigns', 'ads', 'automation_runs'];
const NO_ID = ['pipeline_stages', 'workflows', 'integrations'];   // like the real tables: they have no id column
function client(db: Db, who: string) {
  const access = () => db.tables.members.find((m) => m.id === who)!.access;
  const dealOf = (r: Row) => db.tables.deals.find((d) => d.id === r.deal_id);
  const sees = (table: string, r: Row): boolean => {
    if (table === 'fundings') return access() === 'global_admin';
    if (access() !== 'rep') return true;
    if (table === 'deals' || table === 'leads') return r.owner_id === who;
    if (['submissions', 'offers', 'documents'].includes(table)) return dealOf(r)?.owner_id === who;
    if (table === 'tasks') return r.owner_id === who || dealOf(r)?.owner_id === who;
    return true;
  };
  const may = (table: string, r: Row) => access() !== 'viewer' && (!OWNER_ONLY.includes(table) || roleOf(access()) === 'owner') && sees(table, r);
  const denied = (table: string) => ({ code: '42501', message: `new row violates row-level security policy for table "${table}"` });
  const from = (table: string) => {
    const q: Row = { op: 'select', tests: [], used: [], cols: '*' };
    const add = (f: (a: any, b: any) => boolean) => (col: string, v: any) => { q.used.push(col); q.tests.push((r: Row) => f(r[col], v)); return api; };
    const work = (): { data: any; error: any } => {
      const t = (db.tables[table] ||= []), hit = (r: Row) => q.tests.every((f: any) => f(r));
      if (NO_ID.includes(table) && [...q.used, ...q.cols.split(',')].includes('id')) return { data: null, error: { code: '42703', message: `column ${table}.id does not exist` } };
      if (db.down?.(table, q.op, q.rows || [])) return { data: null, error: { message: 'Failed to fetch' } };
      if (q.op !== 'select') db.before?.(table, q.op, q.rows || []);
      if (q.op === 'select') {
        let rows = t.filter((r) => hit(r) && sees(table, r));
        if (q.order) rows = [...rows].sort((a, b) => (a[q.order] < b[q.order] ? -1 : 1));
        rows = rows.slice(q.start || 0, (q.start || 0) + Math.min(q.limit ?? 1000, 1000)).map((r) => structuredClone(r));
        return { data: q.single ? rows[0] : rows, error: null };
      }
      const req: Request = { table, op: q.ignore ? 'add' : q.op, rows: structuredClone(q.rows || []), hit: 0 };
      if (q.op === 'delete') { const out = t.filter((r) => hit(r) && access() === 'global_admin'); req.rows = out; req.hit = out.length; db.log.push(req); db.tables[table] = t.filter((r) => !out.includes(r)); return { data: null, error: null }; }
      if (q.op === 'update') {
        const out = t.filter((r) => hit(r) && may(table, r));   // rows this person may not change are skipped without an error, like the real rules
        for (const r of out) { const next = { ...r, ...q.rows[0] }, e = db.refuse?.(table, next) || (may(table, next) ? undefined : denied(table)); if (e) return { data: null, error: e }; }
        for (const r of out) Object.assign(r, structuredClone(q.rows[0]), 'updated_at' in r ? { updated_at: stamp(db) } : {});
        req.hit = out.length; db.log.push(req);
        return { data: out.map((r) => structuredClone(r)), error: null };
      }
      // one statement: every row is written, or none
      const keys: string[] = q.op === 'upsert' ? q.conflict.split(',') : ['workspace_id', 'code'], add1: Row[] = [], change: [Row, Row][] = [];
      for (const r of structuredClone(q.rows) as Row[]) {
        const old = [...t, ...add1].find((x) => keys.every((k) => x[k] === r[k]));
        if (old && q.ignore) continue;
        if (old && q.op === 'insert') return { data: null, error: { code: '23505', message: `duplicate key value violates unique constraint "${table}_code_key"` } };
        const e = db.refuse?.(table, r) || (may(table, r) && (!old || may(table, old)) ? undefined : denied(table)); if (e) return { data: null, error: e };
        if (r.deal_id && !dealOf(r)) return { data: null, error: { code: '23503', message: `insert on table "${table}" violates foreign key constraint` } };
        if (old) change.push([old, r]); else add1.push({ ...(NO_ID.includes(table) ? {} : { id: crypto.randomUUID() }), created_at: stamp(db), ...(['automation_runs', 'calls', 'activities', 'audit_log'].includes(table) ? {} : { updated_at: stamp(db) }), ...r });
      }
      req.hit = add1.length + change.length; db.log.push(req);
      t.push(...add1); for (const [old, r] of change) Object.assign(old, r, 'updated_at' in old ? { updated_at: stamp(db) } : {});
      if (db.lose?.(table, q.op)) return { data: null, error: { message: 'Failed to fetch' } };   // saved, but the answer never arrived
      return { data: [...add1, ...change.map(([o]) => o)].map((r) => structuredClone(r)), error: null };
    };
    const run = async () => { db.now++; db.most = Math.max(db.most, db.now); await new Promise((r) => setImmediate(r)); const out = work(); await new Promise((r) => setImmediate(r)); db.now--; if (q.op === 'select') reads.push({ table, cols: q.cols, rows: out.data?.length ?? 0 }); return out; };
    const api: any = {
      select: (c = '*') => { q.cols = c; return api; }, or: (f: string) => { q.tests.push(orFilter(f)); return api; }, eq: add((a, b) => (typeof b === 'string' && a && typeof a === 'object' ? JSON.stringify(a) === JSON.stringify(JSON.parse(b)) : a === b)), gt: add((a, b) => a > b), gte: add((a, b) => a >= b), lt: add((a, b) => a < b), in: add((a, b) => b.includes(a)),
      order: (c: string) => { q.order ||= c; return api; }, limit: (n: number) => { q.limit = n; return api; }, range: (a: number, b: number) => { q.start = a; q.limit = b - a + 1; return api; }, single: () => { q.single = true; return api; },
      upsert: (rows: Row[], o: Row) => { Object.assign(q, { op: 'upsert', rows, conflict: o.onConflict, ignore: o.ignoreDuplicates }); return api; },
      insert: (rows: Row | Row[]) => { Object.assign(q, { op: 'insert', rows: [rows].flat() }); return api; },
      update: (r: Row) => { Object.assign(q, { op: 'update', rows: [r] }); return api; }, delete: () => { q.op = 'delete'; return api; },
      then: (ok: any, no: any) => run().then(ok, no),
    };
    return api;
  };
  const reads: { table: string; cols: string; rows: number }[] = [];
  const top = (table: string, p: string) => Math.max(0, ...(db.tables[table] || []).map((r) => (String(r.code).startsWith(p) ? +r.code.slice(2) : 0)));
  return { from, reads, rpc: async () => ({ data: { 'D-': top('deals', 'D-'), 'L-': top('leads', 'L-') }, error: null }) } as any;
}

// ---------- data: three of everything, owned by the rep ----------
const base = (table: string, code: string, extra: Row = {}): Row => ({ id: `${table}-${code}`, workspace_id: WS, code, created_at: OLD, updated_at: OLD, extra });
const dealRow = (n: number, owner = 'rep'): Row => ({ ...base('deals', `D-${1001 + n}`, { pos: n, tag: 'old', other: 'old', contactRest: { dob: 'old', ssn4: 'old' } }), business: `Biz ${n}`, industry: '', product: 'MCA', amount: 1000, stage: 'NEW', owner_id: owner, contact_name: 'Ann Lee', contact_title: '', contact_phone: '', contact_email: '' });
const leadRow = (n: number, of: number, owner = 'rep'): Row => ({ ...base('leads', `L-${2101 + n}`, { pos: n - of, tag: 'old', other: 'old', owner }), name: `Lead ${n}`, business: `Lead ${n}`, phone: '', email: '', city: '', state: '', industry: '', product: 'MCA', amount: 0, use_of_funds: '', source: '', status: 'New', owner_id: owner, notes: '' });
function database(size = 3): Db {
  const three = (f: (n: number) => Row) => Array.from({ length: 3 }, (_, n) => f(n)), x = (n: number) => ({ pos: n, tag: 'old', other: 'old' });
  return { log: [], now: 0, most: 0, clock: 0, tables: {
    workspaces: [{ id: WS, name: 'Test', initialized_at: OLD, default_points: 5, partner_split: 30, clawback_days: 90, dial_settings: { start: '09:00', end: '19:00', days: [1], lines: 1 }, setup_flags: Object.fromEntries(CLEAN_UPS.map((k: string) => [k, true])), legacy_state: {} }],
    members: Object.entries(people).map(([k, access]) => ({ id: k, workspace_id: WS, legacy_key: k, name: k, color: '#000', active: true, user_id: 'login-' + k, access, role: roleOf(access as string), extra: {} })),
    pipeline_stages: [['NEW', 'New'], ['CON', 'Contacted'], ['SUB', 'Submitted']].map(([key, name], i) => ({ workspace_id: WS, key, name, kind: 'open', probability: 0.1, position: i + 1, extra: {}, created_at: OLD, updated_at: OLD })),
    workflows: ['w0', 'w1'].map((key, pos) => ({ workspace_id: WS, key, active: true, run_count: 0, last_run_at: null, extra: { pos }, created_at: OLD, updated_at: OLD })), integrations: ['email', 'sms'].map((key) => ({ workspace_id: WS, key, connected: false, created_at: OLD, updated_at: OLD })),
    lenders: three((n) => ({ ...base('lenders', `LN${n}`, x(n)), name: `Lender ${n}`, contact: '', email: '', phone: '', portal: '', products: ['MCA'], excluded_industries: [], excluded_states: [], tiers: [], restricted: '', active: true, inactive_reason: '', notes: '', sheet_name: '', points: 5 })),
    deals: Array.from({ length: size }, (_, n) => dealRow(n)), leads: Array.from({ length: size }, (_, n) => leadRow(n, size)),
    tasks: three((n) => ({ ...base('tasks', `t${n}`, { ...x(n), status: 'Pending', owner: 'rep' }), title: `Task ${n}`, deal_id: null, lead_id: null, due_date: '2026-12-31', owner_id: 'rep', done: false })),
    contacts: three((n) => ({ ...base('contacts', `c${n}`, x(n)), kind: 'Other', name: `Contact ${n}`, company: '', phone: '', email: '', notes: '' })),
    submissions: three((n) => ({ ...base('submissions', `sub${n}`, x(n)), deal_id: 'deals-D-1001', lender_id: `lenders-LN${n}`, status: 'Submitted', note: '', sheet_row: null, submitted_at: OLD })),
    offers: three((n) => ({ ...base('offers', `off${n}`, x(n)), deal_id: 'deals-D-1001', lender_id: `lenders-LN${n}`, amount: 100, factor: 1.2, term: 6, frequency: 'daily', points: 5, status: 'Pending', offered_at: OLD })),
    documents: ['app', 'dl', 'vc'].map((k) => ({ ...base('documents', `jf:${k}`), deal_id: 'deals-D-1001', doc_key: k, received: false, file_name: null, storage_path: null, mime_type: null, size_bytes: null, extracted: null })),
    automation_runs: three((n) => { const { updated_at: _u, ...r } = base('automation_runs', `r${n}`, { tag: 'old', other: 'old' }); return { ...r, workflow_key: 'x', target: '', status: 'Failed', detail: '', context: {}, ran_at: OLD }; }),
    activities: [], audit_log: [], calls: [], fundings: [],
  } };
}

// ---------- the real engine, run in memory with a minimal page ----------
function startEngine(boot: any) {
  const on: Record<string, any[]> = {}, els: Row = {}, listen = (t: string, f: any) => { (on[t] ||= []).push(f); }; let made = 0;
  const el = (s: string): any => (els[s] ||= { textContent: '', hidden: true, innerHTML: '', style: {}, dataset: {}, files: [], addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} }, focus() {}, click() {}, remove() {} });
  const w: any = {
    console, JSON, Math, Date, Blob, clearTimeout, clearInterval, setTimeout: (f: any, ms: number) => setTimeout(f, ms).unref?.(), setInterval: (f: any, ms: number) => setInterval(f, ms).unref(),
    Event: class { type: string; constructor(t: string) { this.type = t; } }, HashChangeEvent: class { type: string; constructor(t: string) { this.type = t; } },
    FormData: class { f: any; constructor(f: any) { this.f = f; } *[Symbol.iterator]() { yield* Object.entries(this.f.values); } },
    URL: { createObjectURL: () => 'blob:', revokeObjectURL() {} }, scrollY: 0, scrollTo() {}, matchMedia: () => ({ matches: false }), location: { pathname: '/deals' }, fetch: async () => ({ ok: true, json: async () => ({}) }),
    history: { replaceState() {}, pushState() {} }, navigator: {}, addEventListener: listen, dispatchEvent: (e: any) => (on[e.type] || []).forEach((f) => f(e)),
    document: { addEventListener: listen, querySelector: el, querySelectorAll: () => [], createElement: () => el('new' + made++), body: { appendChild() {} }, documentElement: { dataset: {} }, activeElement: { tagName: 'BODY' }, title: '' },
  };
  w.window = w; w.__CRM_BOOT = boot;
  vm.runInNewContext(ENGINE, w);
  const fire = (type: string, target: any, more: Row = {}) => (on[type] || []).forEach((f) => f({ target, preventDefault() {}, button: 0, ...more }));
  const form = (id: string, values: Row, dataset: Row = {}) => fire('submit', { id, dataset, values, reset() {} });
  const click = (act: string, data: Row = {}) => { const a = { dataset: { act, ...data }, closest: (s: string) => (s.includes('data-act') ? a : null), tagName: 'BUTTON' } as any; fire('click', a); };
  return {
    w, form, click,
    drag(id: string, stage: string) { const c = { dataset: { drop: stage }, closest: (s: string) => (s === '[data-drop]' ? c : null), classList: { add() {}, remove() {} } } as any; fire('drop', c, { dataTransfer: { getData: () => id, files: [] } }); },
    newDeal(business: string) { click('new-deal'); form('mform', { business, industry: 'Retail', product: 'MCA', amount: '5000', use: '', city: '', state: 'MA', cname: 'Bo', ctitle: '', cphone: '', cemail: '', source: 'Website form', owner: 'boss' }); return w.__CRM.S.deals.at(-1); },
    newLead(business: string) { click('new-lead'); form('mform', { business, name: business, phone: '', email: '', city: '', state: 'MA', product: 'MCA', amount: '0', source: 'Website form', status: 'New', owner: 'boss', notes: '' }); },
  };
}

// ---------- opens a tab the way DataBoot does ----------
async function open(db: Db, who = 'boss') {
  const access = db.tables.members.find((m) => m.id === who)!.access;
  const sb = client(db, who), status: any[] = [], ctx = { sb, ws: WS, myMemberId: who, role: roleOf(access), access } as any;
  const { S, maps, timeline } = await load(ctx); addTimeline(S!, maps, await timeline);
  const sync: any = createSync(ctx, maps, (s: any) => status.push(s));
  sync.prime(S!);
  const settle = async () => { while (sync.busy()) await sleep(10); return status.at(-1); };
  const save = async () => { sync.persist(S); return settle(); };
  let e: ReturnType<typeof startEngine> | undefined;
  const tab = { S: S! as Row, sync, status, settle, save, reads: sb.reads as { table: string; cols: string; rows: number }[],
    /** saves and expects no problem */ ok: async () => { const s = await save(); assert.equal(s.state, 'saved', s.message); },
    engine: () => (e ||= startEngine({ S, floor: { 'D-': 1003, 'L-': 2103 }, persist: (x: any) => sync.persist(x), now: sync.now, saved: sync.saved })) };
  sb.reads.length = 0; db.log.length = 0; db.most = 0;
  return tab;
}
const row = (db: Db, table: string, code: string) => db.tables[table].find((r) => r.code === code || r.id === `${table}-${code}`)!;
const writes = (db: Db, table: string) => db.log.filter((r) => r.table === table);
const quiet = async (f: () => Promise<void>) => { const old = console.error; console.error = () => {}; try { await f(); } finally { console.error = old; } };

// ---------- the 8 record types: how a screen changes two different fields of the same record ----------
type Kind = { table: string; code: string; at: (S: Row) => Row; one: [(x: Row, v: string) => void, (r: Row) => any]; two: [(x: Row, v: string) => void, (r: Row) => any] };
const kinds: Kind[] = [
  { table: 'deals', code: 'D-1001', at: (S) => S.deals[0], one: [(d, v) => { d.contact.phone = v; }, (r) => r.contact_phone], two: [(d, v) => { d.contact.email = v; }, (r) => r.contact_email] },
  { table: 'leads', code: 'L-2101', at: (S) => S.leads[0], one: [(l, v) => { l.phone = v; }, (r) => r.phone], two: [(l, v) => { l.notes = v; }, (r) => r.notes] },
  { table: 'tasks', code: 't0', at: (S) => S.tasks[0], one: [(t, v) => { t.title = v; }, (r) => r.title], two: [(t, v) => { t.due = v === 'B' ? '2027-02-02' : t.due; }, (r) => (r.due_date === '2027-02-02' ? 'B' : r.due_date)] },
  { table: 'contacts', code: 'c0', at: (S) => S.contacts[0], one: [(c, v) => { c.phone = v; }, (r) => r.phone], two: [(c, v) => { c.notes = v; }, (r) => r.notes] },
  { table: 'lenders', code: 'LN0', at: (S) => S.lenders[0], one: [(l, v) => { l.email = v; }, (r) => r.email], two: [(l, v) => { l.portal = v; }, (r) => r.portal] },
  { table: 'submissions', code: 'sub0', at: (S) => S.deals[0].subs[0], one: [(s, v) => { s.note = v; }, (r) => r.note], two: [(s, v) => { s.status = v; }, (r) => r.status] },
  { table: 'offers', code: 'off0', at: (S) => S.deals[0].offers[0], one: [(o, v) => { o.freq = v; }, (r) => r.frequency], two: [(o, v) => { o.status = v; }, (r) => r.status] },
  { table: 'documents', code: 'jf:dl', at: (S) => S.deals[0], one: [(d) => { d.docs.dl = true; }, (r) => (r.received ? 'A' : '')], two: [(d, v) => { d.files.dl = v; d.blobs = { dl: { id: 'path/' + v, name: v, type: 'application/pdf', size: 9 } }; }, (r) => (r.storage_path === 'path/B' && r.size_bytes === 9 ? r.file_name : '')] },
];

// =====================================================================================
// 1. two people, one record
// =====================================================================================
for (const k of kinds) test(`${k.table}: two people change different fields, both changes stay`, async () => {
  const db = database(), a = await open(db), b = await open(db, 'admin');
  k.one[0](k.at(a.S), 'A'); await a.ok();
  k.two[0](k.at(b.S), 'B'); await b.ok();
  assert.equal(k.one[1](row(db, k.table, k.code)), 'A', "the first person's change was written over");
  assert.equal(k.two[1](row(db, k.table, k.code)), 'B');
});

for (const k of kinds.filter((x) => x.table !== 'documents')) test(`${k.table}: two people change different details inside "extra", both stay, also when saved at the same moment`, async () => {
  const db = database(), a = await open(db), b = await open(db, 'admin');
  k.at(a.S).tag = 'A'; await a.ok();
  k.at(b.S).other = 'B'; k.at(b.S).fresh = 'new'; await b.ok();
  const x = () => { const { tag, other, fresh } = row(db, k.table, k.code).extra; return { tag, other, fresh }; };
  assert.deepEqual(x(), { tag: 'A', other: 'B', fresh: 'new' });
  k.at(a.S).tag = 'A2'; k.at(b.S).other = 'B2'; delete k.at(b.S).fresh;
  await Promise.all([a.ok(), b.ok()]);
  assert.deepEqual(x(), { tag: 'A2', other: 'B2', fresh: undefined });
});

test('the same field: the last save wins, and an old screen does not bring the old value back', async () => {
  const db = database(), a = await open(db), b = await open(db);
  a.S.deals[0].business = 'A'; a.S.deals[0].tag = 'A'; await a.ok();
  b.S.deals[0].business = 'B'; b.S.deals[0].tag = 'B'; await b.ok();
  assert.deepEqual([row(db, 'deals', 'D-1001').business, row(db, 'deals', 'D-1001').extra.tag], ['B', 'B']);
  a.S.deals[0].contact.phone = '555'; a.S.deals[0].other = 'x'; await a.ok();
  assert.deepEqual([row(db, 'deals', 'D-1001').business, row(db, 'deals', 'D-1001').extra.tag], ['B', 'B']);
});

test("details of the deal's contact are kept apart too", async () => {
  const db = database(), a = await open(db), b = await open(db);
  a.S.deals[0].contact.dob = 'A'; await a.ok();
  b.S.deals[0].contact.ssn4 = 'B'; await b.ok();
  assert.deepEqual(row(db, 'deals', 'D-1001').extra.contactRest, { dob: 'A', ssn4: 'B' });
});

test('six people save the same deal at the same moment: all six changes stay', async () => {
  const db = database(), tabs = await Promise.all(Array.from({ length: 6 }, () => open(db)));
  tabs.forEach((t, i) => { t.S.deals[0]['k' + i] = i; });
  await Promise.all(tabs.map((t) => t.save()));
  await Promise.all(tabs.map((t) => t.save()));
  for (let i = 0; i < 6; i++) assert.equal(row(db, 'deals', 'D-1001').extra['k' + i], i);
});

test('changed by someone else in the very moment of saving: merged and saved, no message', async () => {
  const db = database(), a = await open(db); let n = 0;
  db.before = (t, op) => { if (t === 'deals' && op === 'update' && n++ < 3) { const r = row(db, 'deals', 'D-1001'); r.extra = { ...r.extra, other: 'B' + n }; r.updated_at = stamp(db); } };
  a.S.deals[0].tag = 'A'; await a.ok();
  const { tag, other } = row(db, 'deals', 'D-1001').extra; assert.deepEqual({ tag, other }, { tag: 'A', other: 'B3' });
});

test('a task is ticked by one person and moved to "In progress" by another: status and tick always match', async () => {
  const db = database(), a = await open(db), b = await open(db);
  Object.assign(a.S.tasks[0], { status: 'Completed', done: true }); await a.ok();
  b.S.tasks[0].status = 'In progress'; await b.ok();
  assert.deepEqual([row(db, 'tasks', 't0').extra.status, row(db, 'tasks', 't0').done], ['In progress', false]);
});

test('two people add the same document at the same time: the second tick keeps the first file', async () => {
  const db = database(), a = await open(db), b = await open(db);
  Object.assign(a.S.deals[0].docs, { tax: true }); a.S.deals[0].files.tax = 'tax.pdf'; a.S.deals[0].blobs = { tax: { id: 'path/tax', type: 'application/pdf', size: 5 } }; await a.ok();
  b.S.deals[0].docs.tax = true; await b.ok();
  const r = db.tables.documents.filter((x) => x.doc_key === 'tax');
  assert.equal(r.length, 1); assert.deepEqual([r[0].received, r[0].file_name, r[0].storage_path], [true, 'tax.pdf', 'path/tax']);
});

// =====================================================================================
// 2. the place in the list
// =====================================================================================
const lists: [string, string, (S: Row) => Row[], (S: Row) => void][] = [
  ['tasks', 't2', (S) => S.tasks, (S) => S.tasks.push({ id: 'new1', title: 'New', deal: '', due: '2026-12-31', owner: 'boss', done: false, status: 'Pending', created: Date.now() })],
  ['contacts', 'c2', (S) => S.contacts, (S) => S.contacts.push({ id: 'new1', type: 'Other', name: 'New', co: '', phone: '', email: '', notes: '', created: Date.now() })],
  ['lenders', 'LN2', (S) => S.lenders, (S) => S.lenders.push({ ...structuredClone(S.lenders[0]), id: 'new1', name: 'New' })],
  ['submissions', 'sub2', (S) => S.deals[0].subs, (S) => S.deals[0].subs.push({ id: 'new1', lender: 'LN0', date: Date.now(), status: 'Submitted', note: '' })],
  ['offers', 'off2', (S) => S.deals[0].offers, (S) => S.deals[0].offers.push({ id: 'new1', lender: 'LN0', amount: 5, factor: 1.1, term: 3, freq: 'daily', points: 1, status: 'Pending', date: Date.now() })],
  ['leads', 'L-2103', (S) => S.leads, (S) => S.leads.unshift({ ...structuredClone(S.leads[0]), id: 'L-2104', name: 'New', created: Date.now() })],
  ['deals', 'D-1003', (S) => S.deals, (S) => S.deals.push({ ...structuredClone(S.deals[1]), id: 'D-1004', business: 'New', act: [], created: Date.now() })],
];
for (const [table, last, list, add] of lists) test(`${table}: adding one or deleting one saves no other record again, and the order stays`, async () => {
  const db = database(), a = await open(db), b = await open(db);
  const x = list(a.S).at(-1)!; x[table === 'submissions' ? 'note' : table === 'offers' ? 'freq' : table === 'deals' ? 'business' : table === 'tasks' ? 'title' : 'name'] = 'by A'; await a.ok(); db.log.length = 0;
  const news = () => JSON.stringify(row(db, table, last));
  const kept = news();
  add(b.S); await b.ok();
  assert.deepEqual(writes(db, table).map((w) => [w.op, w.rows.length]), [['add', 1]]);
  assert.equal(news(), kept, "the other person's change is still there"); db.log.length = 0;
  const ids = () => list(b.S).map((r) => r.id);
  assert.deepEqual(list((await open(db)).S).map((r) => r.id), ids(), 'same order after opening the CRM again');
  list(b.S).splice(1, 1); await b.ok();
  assert.deepEqual(writes(db, table).map((w) => [w.op, w.rows.length]), [['delete', 1]]);
  assert.equal(news(), kept);
  assert.deepEqual(list((await open(db)).S).map((r) => r.id), ids());
});

test('many records added at both ends, by two people: everyone sees the same order after opening again', async () => {
  const db = database(), a = await open(db), b = await open(db);
  const task = (id: string) => ({ id, title: id, deal: '', due: '2026-12-31', owner: 'boss', done: false, status: 'Pending', created: Date.now() });
  for (let i = 0; i < 5; i++) { a.S.tasks.push(task('a' + i)); if (i % 2) await a.ok(); }
  await a.ok(); a.S.tasks.unshift(task('first'), task('second')); await a.ok();
  assert.deepEqual((await open(db)).S.tasks.map((t: Row) => t.id), ['first', 'second', 't0', 't1', 't2', 'a0', 'a1', 'a2', 'a3', 'a4']);
  b.S.tasks.push(task('b0')); await b.ok();
  const order = (await open(db)).S.tasks.map((t: Row) => t.id);
  assert.equal(order.length, 11); assert.deepEqual((await open(db, 'admin')).S.tasks.map((t: Row) => t.id), order);
  assert.deepEqual(order.filter((x: string) => x !== 'b0'), a.S.tasks.map((t: Row) => t.id));
  for (let i = 0; i < 60; i++) { a.S.leads.push({ ...structuredClone(a.S.leads[1]), id: `L-${3000 + i}`, name: 'n' + i, created: Date.now() }); if (i % 6 === 0) await a.ok(); }
  await a.ok();
  assert.deepEqual((await open(db)).S.leads.map((l: Row) => l.id), a.S.leads.map((l: Row) => l.id));
});

test('open and save without a change: nothing is written, not even for records the server added without a place', async () => {
  const db = database(); delete row(db, 'tasks', 't1').extra.pos; delete row(db, 'leads', 'L-2102').extra.pos;
  const a = await open(db); await a.ok();
  assert.deepEqual(db.log, []); assert.deepEqual(a.reads, []);
});

// =====================================================================================
// 3. an update that changes nothing: say what really happened
// =====================================================================================
test('deleted by someone else: it stays deleted, told once, and other work is saved', () => quiet(async () => {
  const db = database(), a = await open(db), b = await open(db);
  a.S.tasks = a.S.tasks.filter((t: Row) => t.id !== 't1'); await a.ok();
  b.S.tasks[1].title = 'too late'; b.S.tasks[1].tag = 'x'; b.S.tasks[2].title = 'other work'; b.S.contacts[0].phone = '1';
  const s = await b.save();
  assert.equal(s.state, 'error'); assert.match(s.message, /Task "too late" was deleted by someone else/);
  assert.equal(row(db, 'tasks', 't1'), undefined); assert.equal(row(db, 'tasks', 't2').title, 'other work'); assert.equal(row(db, 'contacts', 'c0').phone, '1');
  b.S.tasks[1].title = 'again'; b.S.tasks[2].title = 'more work'; await b.ok();
  assert.equal(row(db, 'tasks', 't1'), undefined); assert.equal(row(db, 'tasks', 't2').title, 'more work');
}));

test('a deal deleted by someone else: notes, documents and tasks for it do not bring it back or block other work', () => quiet(async () => {
  const db = database(), b = await open(db, 'mgr');
  for (const t of ['tasks', 'submissions', 'offers', 'documents']) db.tables[t] = db.tables[t].filter((r) => r.deal_id !== 'deals-D-1001');
  db.tables.deals = db.tables.deals.filter((d) => d.code !== 'D-1001');
  const d = b.S.deals[0]; d.docs.dl = true; d.docs.pl = true; d.subs[0].note = 'x'; b.S.deals[1].amount = 77;
  b.S.tasks.push({ id: 'new1', title: 'Call them', deal: 'D-1001', due: '2026-12-31', owner: 'mgr', done: false, status: 'Pending', created: Date.now() });
  const s = await b.save();
  assert.match(s.message, /Deal D-1001 was deleted by someone else/); assert.equal((s.message.match(/D-1001/g) || []).length, 1, s.message);
  assert.equal(row(db, 'deals', 'D-1002').amount, 77);
  d.act.unshift({ t: Date.now(), type: 'Note', by: 'mgr', text: 'late' }); d.business = 'x'; b.S.deals[1].amount = 78; await b.ok();
  assert.equal(row(db, 'deals', 'D-1001'), undefined); assert.equal(row(db, 'deals', 'D-1002').amount, 78); assert.equal(row(db, 'tasks', 'new1'), undefined);
}));

test('a deleted deal whose number was given to a new deal: an old screen neither changes nor deletes the new one', () => quiet(async () => {
  const db = database(), a = await open(db);
  db.tables.deals = [...db.tables.deals.filter((d) => d.code !== 'D-1003'), { ...dealRow(2), id: 'another', business: 'New customer' }]; const before = structuredClone(row(db, 'deals', 'D-1003'));
  a.S.deals[2].business = 'Old name'; a.S.deals[2].tag = 'x';
  assert.match((await a.save()).message, /Deal D-1003 was deleted by someone else/);
  a.S.deals.pop(); await a.ok();
  assert.deepEqual(row(db, 'deals', 'D-1003'), before);
}));

test('a rep whose deal went to someone else is never told it was deleted', () => quiet(async () => {
  const db = database(), r = await open(db, 'rep');
  row(db, 'deals', 'D-1001').owner_id = 'other';
  r.S.deals[0].contact.phone = '5'; r.S.deals[1].contact.phone = '6';
  const s = await r.save();
  assert.equal(s.state, 'error'); assert.match(s.message, /Deal D-1001 was deleted, or you no longer have access to it/); assert.doesNotMatch(s.message, /by someone else/);
  assert.equal(row(db, 'deals', 'D-1001').contact_phone, ''); assert.equal(row(db, 'deals', 'D-1002').contact_phone, '6');
  row(db, 'deals', 'D-1001').owner_id = 'rep'; await r.ok();
  assert.equal(row(db, 'deals', 'D-1001').contact_phone, '5', 'saved as soon as they have it back');
}));

test('a role that changed while the page was open: "not allowed", never "deleted", and saved when it is allowed again', () => quiet(async () => {
  const db = database(), m = await open(db, 'mgr'), me = db.tables.members.find((x) => x.id === 'mgr')!;
  me.access = 'viewer';
  m.S.deals[0].contact.phone = '5'; m.S.leads[0].tag = 'x';
  let s = await m.save();
  assert.equal(s.state, 'error'); assert.match(s.message, /Not allowed for your role: Deal D-1001/); assert.match(s.message, /Not allowed for your role: Lead L-2101/); assert.doesNotMatch(s.message, /deleted/);
  me.access = 'rep'; me.role = 'agent';   // a rep who does not own the deal: they cannot see it any more
  row(db, 'deals', 'D-1001').owner_id = 'other'; row(db, 'leads', 'L-2101').owner_id = 'other';
  s = await m.save(); assert.doesNotMatch(s.message, /by someone else/); assert.match(s.message, /no longer have access/);
  me.access = 'manager'; await m.ok();
  assert.equal(row(db, 'deals', 'D-1001').contact_phone, '5'); assert.equal(row(db, 'leads', 'L-2101').extra.tag, 'x');
}));

test('the server gave a task another code: the change is saved, and nobody is told it was deleted', async () => {
  const db = database(), a = await open(db);
  row(db, 'tasks', 't1').code = 'wf:renew:1'; a.S.tasks[1].title = 'Call'; a.S.tasks[1].tag = 'A'; await a.ok();
  assert.equal(row(db, 'tasks', 'wf:renew:1').title, 'Call'); assert.equal(db.tables.tasks.length, 3);
});

// =====================================================================================
// 4. one record that cannot be saved does not stop the others
// =====================================================================================
const refuse = (field: string, value: any) => (_t: string, r: Row) => (r[field] === value ? { code: 'P0001', message: 'refused' } : undefined);

test('one record is refused: the others are saved, and it is tried again by itself', () => quiet(async () => {
  const db = database(8), a = await open(db);
  db.refuse = refuse('notes', 'bad');
  a.S.leads.forEach((l: Row, i: number) => { l.notes = i === 4 ? 'bad' : 'good'; }); a.S.leads[4].tag = 'x'; a.S.leads[5].tag = 'y';
  a.S.contacts.push(...['good', 'bad', 'good'].map((notes, i) => ({ id: 'n' + i, type: 'Other', name: 'N' + i, co: '', phone: '', email: '', notes, created: Date.now() })));
  const s = await a.save();
  assert.equal(s.state, 'error'); assert.match(s.message, /refused/);
  assert.deepEqual(db.tables.leads.map((r) => r.notes), a.S.leads.map((l: Row) => (l.notes === 'bad' ? '' : 'good')));
  assert.deepEqual(db.tables.contacts.map((r) => r.code), ['c0', 'c1', 'c2', 'n0', 'n2']);
  db.refuse = undefined; assert.equal(a.sync.busy(), false);
  for (let i = 0; i < 70 && a.status.at(-1).state !== 'saved'; i++) await sleep(100);   // nobody touches anything
  assert.equal(a.status.at(-1).state, 'saved'); assert.equal(row(db, 'leads', 'L-2105').notes, 'bad'); assert.equal(row(db, 'contacts', 'n1').notes, 'bad');
}));

test('one new deal is refused: the other new deals, their notes and other work are saved, and it waits', () => quiet(async () => {
  const db = database(), a = await open(db), e = a.engine();
  db.refuse = (t, r) => (t === 'deals' && r.business === 'Bad' ? { code: 'P0001', message: 'refused' } : undefined);
  e.newDeal('Good 1'); e.newDeal('Bad'); e.newDeal('Good 2'); a.S.contacts[0].phone = '1';
  const s = await a.settle();
  assert.equal(s.state, 'error'); assert.match(s.message, /deals: refused/);
  assert.deepEqual(db.tables.deals.map((d) => d.business), ['Biz 0', 'Biz 1', 'Biz 2', 'Good 1', 'Good 2']); assert.equal(row(db, 'contacts', 'c0').phone, '1');
  assert.ok(db.tables.activities.length >= 2);
  db.refuse = undefined; await a.ok();
  assert.equal(db.tables.deals.filter((d) => d.business === 'Bad').length, 1); assert.equal(db.tables.deals.length, 6);
}));

test('the connection fails for a moment: everything is saved at the next try, once', () => quiet(async () => {
  const db = database(), a = await open(db); let off = true;
  db.down = () => off;
  a.S.deals[0].tag = 'A'; a.S.tasks[0].title = 'T'; a.S.contacts.push({ id: 'n0', type: 'Other', name: 'N', co: '', phone: '', email: '', notes: '', created: Date.now() });
  assert.equal((await a.save()).state, 'error');
  off = false; await a.ok();
  assert.equal(row(db, 'deals', 'D-1001').extra.tag, 'A'); assert.equal(row(db, 'tasks', 't0').title, 'T'); assert.equal(db.tables.contacts.length, 4);
}));

test('the answer to adding a record is lost: the next save makes no copy and loses no edit made meanwhile', () => quiet(async () => {
  const db = database(), a = await open(db); let n = 0;
  db.lose = (t) => t === 'contacts' && n++ === 0;
  const c: Row = { id: 'n0', type: 'Other', name: 'N', co: 'Acme', phone: '', email: '', notes: 'x', created: Date.now() }; a.S.contacts.push(c);
  assert.equal((await a.save()).state, 'error');
  c.co = ''; c.phone = '7'; await a.ok();
  assert.equal(db.tables.contacts.length, 4); assert.deepEqual([row(db, 'contacts', 'n0').company, row(db, 'contacts', 'n0').phone, row(db, 'contacts', 'n0').notes], ['', '7', 'x']);
}));

test('a failed delete is tried again', () => quiet(async () => {
  const db = database(), a = await open(db); let off = true;
  db.down = (_t, op) => off && op === 'delete';
  a.S.tasks = a.S.tasks.filter((t: Row) => t.id !== 't1');
  assert.equal((await a.save()).state, 'error'); assert.ok(row(db, 'tasks', 't1'));
  off = false; await a.ok(); assert.equal(row(db, 'tasks', 't1'), undefined);
}));

// =====================================================================================
// 5. many records at once
// =====================================================================================
test('500 records get the same change: a handful of requests, and "extra" is not read', async () => {
  const db = database(500), a = await open(db);
  row(db, 'leads', 'L-2300').phone = 'by someone else';
  a.S.leads.forEach((l: Row) => { l.status = 'Contacted'; }); await a.ok();
  assert.ok(db.tables.leads.every((l) => l.status === 'Contacted')); assert.equal(row(db, 'leads', 'L-2300').phone, 'by someone else');
  assert.ok(writes(db, 'leads').length <= 5, `${writes(db, 'leads').length} requests`);
  assert.deepEqual(a.reads, [], 'nothing was read'); assert.ok(db.most <= 8, `${db.most} at once`);
});

test('500 records each get another change, columns only: "extra" is not read and at most 8 are saved at once', async () => {
  const db = database(500), a = await open(db);
  a.S.leads.forEach((l: Row, i: number) => { l.notes = 'n' + i; }); await a.ok();
  assert.ok(db.tables.leads.every((l, i) => l.notes === 'n' + i)); assert.deepEqual(a.reads, []); assert.ok(db.most <= 8, `${db.most} at once`);
});

test('500 deals change inside "extra": read in groups, at most 8 saved at once, other people\'s changes stay', async () => {
  const db = database(500), a = await open(db), b = await open(db);
  b.S.deals.forEach((d: Row) => { d.other = 'B'; }); await b.ok(); db.most = 0; db.log.length = 0;
  a.S.deals.forEach((d: Row, i: number) => { d.tag = 'A' + i; d.stage = 'CON'; }); await a.ok();
  assert.ok(db.tables.deals.every((d, i) => d.extra.tag === 'A' + i && d.extra.other === 'B' && d.extra.pos === i && d.stage === 'CON'));
  assert.ok(a.reads.length <= 5, `${a.reads.length} reads`); assert.equal(writes(db, 'deals').length, 500); assert.ok(db.most <= 8, `${db.most} at once`);
});

// =====================================================================================
// 6. what worked before still works
// =====================================================================================
test('drag and drop, a note and a document tick in the real engine, while someone else edits the same deal', async () => {
  const db = database(), a = await open(db, 'rep'), b = await open(db), e = a.engine();
  b.S.deals[0].contact.phone = '555'; b.S.deals[0].tag = 'B'; b.S.deals[0].act.unshift({ t: Date.now() - 1000, type: 'Note', by: 'boss', text: 'from B' }); await b.ok();
  e.drag('D-1001', 'CON'); e.form('noteform', { type: 'Note', text: 'from A' }, { id: 'D-1001' }); e.click('doc', { id: 'D-1001', k: 'dl' });
  const s = await a.settle(); assert.equal(s.state, 'saved', s.message);
  const d = row(db, 'deals', 'D-1001');
  assert.deepEqual([d.stage, d.contact_phone, d.extra.tag], ['CON', '555', 'B']); assert.equal(row(db, 'documents', 'jf:dl').received, true);
  const notes = db.tables.activities.map((x) => x.body); for (const t of ['from A', 'from B', 'Moved from New to Contacted']) assert.ok(notes.includes(t), t);
  assert.ok(!db.log.some((w) => w.op === 'delete'));
  const c = await open(db); assert.equal(c.S.deals[0].stage, 'CON'); assert.ok(c.S.deals[0].act.some((x: Row) => x.text === 'from A'));
});

test('new deals and leads from two tabs get their own numbers and save nothing else', async () => {
  const db = database(), a = await open(db), b = await open(db);
  a.engine().newDeal('From A'); a.engine().newLead('Lead A'); await a.settle(); db.log.length = 0;
  b.engine().newDeal('From B'); b.engine().newLead('Lead B'); const s = await b.settle(); assert.equal(s.state, 'saved', s.message);
  assert.deepEqual(db.tables.deals.map((d) => [d.code, d.business]).slice(3), [['D-1004', 'From A'], ['D-1005', 'From B']]);
  assert.deepEqual(db.tables.leads.map((d) => d.business).slice(3).sort(), ['Lead A', 'Lead B']);
  assert.ok(db.log.every((w) => !['deals', 'leads'].includes(w.table) || w.op === 'add'), 'no existing deal or lead was saved again');
});

test('history is only ever added to', async () => {
  const db = database(); db.tables.audit_log = [{ id: 'x1', workspace_id: WS, code: 'a1', action: 'old', actor_id: 'boss', occurred_at: OLD, created_at: OLD, extra: {} }];
  const a = await open(db), before = structuredClone(db.tables.audit_log);
  a.S.audit = [{ t: Date.now(), by: 'boss', text: 'new' }]; a.S.deals[0].act = []; await a.ok();
  assert.deepEqual(db.tables.audit_log.slice(0, 1), before); assert.equal(db.tables.audit_log.length, 2);
  assert.ok(writes(db, 'audit_log').every((w) => w.op === 'add'));
});

test('automation runs: Global Admin and Admin save them as before, only what changed; other roles still do not', async () => {
  const db = database(), a = await open(db), b = await open(db, 'admin'), p = await open(db, 'mgr');
  a.S.runs[0].status = 'Dismissed'; a.S.runs[1].tag = 'A'; await a.ok();
  assert.deepEqual(writes(db, 'automation_runs').map((w) => [w.op, ...Object.keys(w.rows[0])].join(' ')).sort(), ['update extra', 'update status']);
  b.S.runs[0].detail = 'B'; b.S.runs[1].other = 'B'; b.S.runs[2].status = 'Dismissed'; await b.ok();
  const [r0, r1, r2] = db.tables.automation_runs;
  assert.deepEqual([r0.status, r0.detail, r1.extra, r2.status], ['Dismissed', 'B', { tag: 'A', other: 'B' }, 'Dismissed']);
  db.log.length = 0; p.S.runs.push({ id: 'zz', wf: 'x', t: Date.now(), target: '', status: 'Failed', detail: '' }); await p.ok(); assert.deepEqual(writes(db, 'automation_runs'), []);
});

test('settings lists without an id of their own (stages, workflows, integrations) are saved field by field too', async () => {
  const db = database(), a = await open(db), b = await open(db, 'admin'), at = (t: string, key: string) => db.tables[t].find((r) => r.key === key)!;
  a.S.stages[0].name = 'A'; a.S.workflows[0].tag = 'A'; a.S.integrations.sms = true; a.S.stages.push({ id: 'ZZ', name: 'Last', type: 'open', prob: 0 }); await a.ok();
  b.S.stages[0].prob = 0.7; b.S.workflows[0].active = false; b.S.workflows[0].note = 'B'; b.S.integrations.email = true; await b.ok();
  assert.deepEqual([at('pipeline_stages', 'NEW').name, at('pipeline_stages', 'NEW').probability, db.tables.pipeline_stages.length], ['A', 0.7, 4]);
  assert.deepEqual([at('workflows', 'w0').active, at('workflows', 'w0').extra], [false, { pos: 0, tag: 'A', note: 'B' }]);
  assert.deepEqual([at('integrations', 'sms').connected, at('integrations', 'email').connected], [true, true]);
});

test('calls are only added, exactly as before', async () => {
  const db = database(), a = await open(db);
  a.S.calls.unshift({ t: Date.now(), kind: 'deal', id: 'D-1001', name: 'Bo', phone: '1', outcome: 'Connected', dur: 1, by: 'boss' }); await a.ok();
  assert.deepEqual(writes(db, 'calls').map((w) => [w.op, w.rows.length]), [['add', 1]]); assert.equal(db.tables.calls[0].deal_id, 'deals-D-1001');
});
