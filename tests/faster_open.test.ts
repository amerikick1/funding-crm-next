/* eslint-disable @typescript-eslint/no-explicit-any */
// The CRM opens faster: empty document rows are not loaded, deals and submissions are read in four parts, and 8 reads run at
// once. Everything must look, count and save the same as when every row was loaded.
// The database is a fake in memory shared by all tabs; the engine is the real crm-engine.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orFilter } from './or_filter.ts';
import { registerHooks } from 'node:module';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import * as C from '../lib/crm/calc.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
registerHooks({
  resolve(s, c, next) {
    const base = s.startsWith('@/') ? root + s.slice(2) : '';
    for (const f of base ? [base, base + '.ts'] : []) if (existsSync(f) && statSync(f).isFile()) return next(pathToFileURL(f).href, c);
    return next(s, c);
  },
});
const { addTimeline, createSync, load, readTimeline } = await import('../lib/crm/sync.ts');
const { CLEAN_UPS } = await import('../lib/crm/timeline.ts');
const ENGINE = readFileSync(new URL('../public/legacy/crm-engine.js', import.meta.url), 'utf8');

type Row = Record<string, any>;
const WS = 'ws-1', T0 = Date.parse('2026-10-01T00:00:00Z'), at = (n: number) => new Date(T0 + n * 1000).toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = async (f: () => Promise<void>) => { const old = console.error; console.error = () => {}; try { await f(); } finally { console.error = old; } };

// ---------- one database, one client per tab: at most 1,000 rows per answer, one document per (deal, kind) ----------
type Db = { tables: Record<string, Row[]>; reads: string[]; events: string[]; writes: { table: string; op: string; rows: Row[] }[]; now: number; most: number; clock: number; fail?: (table: string, q: Row) => boolean };
const stamp = (db: Db) => at(1e6 + ++db.clock);
const isTimeline = (t: string) => t.startsWith('activities');
function client(db: Db) {
  const from = (table: string) => {
    const q: Row = { op: 'select', tests: [], from: '' };
    const add = (f: (a: any, b: any) => boolean) => (col: string, v: any) => { q.tests.push((r: Row) => f(r[col], v)); return api; };
    const run = async () => {
      const t = (db.tables[table] ||= []), hit = (r: Row) => q.tests.every((f: any) => f(r));
      if (q.op === 'select') {
        db.reads.push(table); db.events.push('start ' + table); db.now++; db.most = Math.max(db.most, db.now);
        await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
        db.now--; db.events.push('end ' + table);
        if (db.fail?.(table, q)) return { data: null, error: { message: 'connection lost' } };
        let rows = t.filter(hit); if (q.order) rows = [...rows].sort((a, b) => (a[q.order] < b[q.order] ? -1 : a[q.order] > b[q.order] ? 1 : 0));
        rows = rows.slice(q.start || 0, (q.start || 0) + Math.min(q.limit ?? 1000, 1000)).map((r) => structuredClone(r));
        return { data: q.single ? rows[0] : rows, error: null };
      }
      await new Promise((r) => setImmediate(r));
      if (q.op === 'delete') { db.writes.push({ table, op: 'delete', rows: t.filter(hit) }); db.tables[table] = t.filter((r) => !hit(r)); return { data: null, error: null }; }
      if (q.op === 'update') {
        const out = t.filter(hit); out.forEach((r) => Object.assign(r, structuredClone(q.rows[0]), { updated_at: stamp(db) }));
        db.writes.push({ table, op: 'update', rows: structuredClone(out) }); return { data: structuredClone(out), error: null };
      }
      const keys: string[] = (q.conflict || 'workspace_id,code').split(','), added: Row[] = [];
      for (const r of structuredClone(q.rows) as Row[]) {
        if ([...t, ...added].some((x) => keys.every((k) => x[k] === r[k]))) { if (q.ignore) continue; return { data: null, error: { code: '23505', message: `duplicate key value violates unique constraint "${table}"` } }; }
        added.push({ id: crypto.randomUUID(), created_at: stamp(db), updated_at: stamp(db), ...(table === 'documents' ? { extracted: null } : {}), ...r });
      }
      t.push(...added); if (added.length) db.writes.push({ table, op: 'add', rows: structuredClone(added) });
      return { data: structuredClone(added), error: null };
    };
    const api: any = {
      select: () => api, or: (f: string) => { q.tests.push(orFilter(f)); return api; }, eq: add((a, b) => a === b), gt: add((a, b) => a > b), gte: (col: string, v: any) => { q.from = v; return add((a, b) => a >= b)(col, v); }, lt: add((a, b) => a < b), in: add((a, b) => b.includes(a)),
      order: (c: string) => { q.order ||= c; return api; }, limit: (n: number) => { q.limit = n; return api; }, range: (a: number, b: number) => { q.start = a; q.limit = b - a + 1; return api; }, single: () => { q.single = true; return api; },
      upsert: (rows: Row[], o: Row) => { Object.assign(q, { op: 'upsert', rows, conflict: o.onConflict, ignore: o.ignoreDuplicates }); return api; }, insert: (rows: Row | Row[]) => { Object.assign(q, { op: 'insert', rows: [rows].flat() }); return api; },
      update: (r: Row) => { Object.assign(q, { op: 'update', rows: [r] }); return api; }, delete: () => { q.op = 'delete'; return api; },
      then: (ok: any, no: any) => run().then(ok, no),
    };
    return api;
  };
  return { from } as any;
}

// ---------- data ----------
const hex = (n: number, len: number) => n.toString(16).padStart(len, '0');
const spread = (n: number, kind = '8000') => `${hex(Math.imul(n + 1, 0x9e3779b1) >>> 0, 8)}-0000-4000-${kind}-${hex(n, 12)}`;   // spread evenly, the same on every run
const dealRow = (i: number, product = 'MCA'): Row => ({ id: spread(i, 'd000'), workspace_id: WS, code: `D-${1001 + i}`, business: `Biz ${i}`, industry: 'Retail', product, amount: 1000, use_of_funds: '', city: '', state: 'MA', source: '', source_raw: '', external_ref: '', stage: ['NEW', 'CON', 'APP', 'SUB'][i % 4], owner_id: 'boss', agent_name: '',
  contact_name: 'Ann Lee', contact_title: '', contact_phone: '', contact_email: '', financials_confirmed: false, created_at: at(i), updated_at: at(i), extra: { pos: i } });
let made = 0;
const docRow = (deal: Row, k: string, more: Row = {}): Row => ({ id: spread(made++, 'b000'), workspace_id: WS, deal_id: deal.id, code: `jf:${deal.code}:${k}`, doc_key: k, received: false, file_name: null, storage_path: null, mime_type: null, size_bytes: null, extracted: null, created_at: at(made), updated_at: at(made), ...more });
const filled = (name: string): Row => ({ received: true, file_name: name, storage_path: 'p/' + name, mime_type: 'application/pdf', size_bytes: 9, extracted: { type: 'bank_statement', signed: null } });
const subRow = (i: number, deal: Row): Row => ({ id: spread(i, 'a000'), workspace_id: WS, code: `s${i}`, deal_id: deal.id, lender_id: 'lender-1', status: 'Submitted', note: '', sheet_row: null, submitted_at: at(i), created_at: at(i), updated_at: at(i), extra: { pos: i } });
function database(deals: Row[], documents: Row[], submissions: Row[] = [], legacy: Row = {}): Db {
  return { reads: [], events: [], writes: [], now: 0, most: 0, clock: 0, tables: {
    workspaces: [{ id: WS, name: 'Test', initialized_at: at(0), default_points: 5, partner_split: 30, clawback_days: 90, dial_settings: { start: '09:00', end: '19:00', days: [1], lines: 1 }, setup_flags: Object.fromEntries(CLEAN_UPS.map((k: string) => [k, true])), legacy_state: legacy }],
    members: [{ id: 'boss', workspace_id: WS, legacy_key: 'boss', name: 'Boss', color: '#000', active: true, user_id: 'login', access: 'global_admin', role: 'owner', extra: {} }],
    pipeline_stages: [['NEW', 'New'], ['CON', 'Contacted'], ['APP', 'Application'], ['DOC', 'Documents Pending'], ['RDY', 'Ready'], ['SUB', 'Submitted'], ['ACC', 'Accepted']].map(([key, name], i) => ({ workspace_id: WS, key, name, kind: 'open', probability: 0.1, position: i + 1, extra: {} })),
    lenders: [{ id: 'lender-1', workspace_id: WS, code: 'LN1', name: 'Beacon', contact: '', email: '', phone: '', products: ['MCA'], excluded_industries: [], excluded_states: [], tiers: [], active: true, points: 5, extra: {} }],
    deals, documents, submissions, activities: Array.from({ length: 50 }, (_, i) => ({ id: spread(i, '9000'), workspace_id: WS, deal_id: deals[0].id, lead_id: null, kind: 'Note', body: `note ${i}`, actor_id: 'boss', occurred_at: at(i), created_at: at(i), code: `a${i}`, extra: {} })),
  } };
}
/** About the size of the live data: 1,780 deals, 15,500 document rows of which about 500 are filled in, 3,700 submissions. */
function live(legacy: Row = {}): Db {
  made = 0;
  const products = ['MCA', 'MCA', 'MCA', 'Term Loan', 'SBA Loan', 'Equipment Financing', 'Own'], deals = Array.from({ length: 1780 }, (_, i) => dealRow(i, products[i % 7]));
  const docs = deals.flatMap((d, i) => C.docsFor(null, d.product).map((k, n) => docRow(d, k, i % 9 === 0 && n < 2 ? filled(`${d.code}-${k}.pdf`) : i % 31 === 0 && k === 'dl' ? { received: true } : i % 47 === 0 && k === 'vc' ? { file_name: 'name only.pdf' } : {})));
  docs.push(docRow(deals[5], 'bs5'), docRow(deals[5], 'bs12', filled('twelve.pdf')), docRow(deals[6], 'bs7'), docRow(deals[8], 'tax'), docRow(deals[10], 'eq', { extracted: { type: 'other', signed: null } }));
  return database(deals, docs, Array.from({ length: 3700 }, (_, i) => subRow(i, deals[i % 1780])), legacy);
}
const row = (db: Db, k: string, deal = 'D-1001') => db.tables.documents.filter((r) => r.doc_key === k && r.deal_id === db.tables.deals.find((d) => d.code === deal)!.id);
const only = (db: Db, k: string, deal?: string) => { const r = row(db, k, deal); assert.equal(r.length, 1, `${k}: one row`); return r[0]; };

// ---------- everything the pages read from a deal's documents ----------
function look(S: any, d: any) {
  const keys = C.need(S, d);
  return { keys, missing: C.missing(S, d), received: keys.filter((k) => d.docs[k]), files: keys.map((k) => d.files[k] ?? null), stored: keys.map((k) => d.blobs?.[k]?.id ?? null), labels: keys.filter((k) => /^bs\d+$/.test(k)).map((k) => C.bsLabel(d, k)),
    statements: Object.keys(d.docs).filter((k) => /^bs\d+$/.test(k) && d.docs[k]).length, all: Object.keys(d.docs).filter((k) => d.docs[k]).sort(), unread: Object.values(d.blobs || {}).filter((b: any) => !b.ai).length };
}
/** The same deal with every row of the database on it, also the empty ones: what the CRM showed before. */
function before(db: Db, d: any) {
  const id = db.tables.deals.find((x) => x.code === d.id)!.id, docs: Row = {}, files: Row = {}, blobs: Row = {};
  for (const r of db.tables.documents) if (r.deal_id === id) { docs[r.doc_key] = r.received; if (r.file_name !== null) files[r.doc_key] = r.file_name; if (r.storage_path) blobs[r.doc_key] = { id: r.storage_path, ...(r.extracted ? { ai: {} } : {}) }; }
  return { ...d, docs, files, blobs };
}
function sameAsBefore(db: Db, S: any, deals = S.deals) {
  const byDeal = new Map<string, Row[]>(); for (const r of db.tables.documents) byDeal.set(r.deal_id, [...(byDeal.get(r.deal_id) || []), r]);
  const ids = new Map<string, string>(db.tables.deals.map((x) => [x.code, x.id]));
  for (const d of deals) assert.deepEqual(look(S, d), look(S, before({ tables: { deals: [{ code: d.id, id: ids.get(d.id) }], documents: byDeal.get(ids.get(d.id)!) || [] } } as any, d)), d.id);
}

// ---------- the real engine, run in memory with a minimal page ----------
function startEngine(boot: any) {
  const on: Record<string, any[]> = {}, els: Row = {}, listen = (t: string, f: any) => { (on[t] ||= []).push(f); }; let n = 0;
  const el = (s: string): any => (els[s] ||= { name: s, own: {} as Row, textContent: '', hidden: true, innerHTML: '', style: {}, dataset: {}, files: [], addEventListener(t: string, f: any) { (this.own[t] ||= []).push(f); }, classList: { add() {}, remove() {}, toggle() {} }, focus() {}, click() {}, remove() {} });
  const w: any = {
    console, JSON, Math, Date, Blob, clearTimeout, clearInterval, setTimeout: (f: any, ms: number) => setTimeout(f, ms).unref(), setInterval: (f: any, ms: number) => setInterval(f, ms).unref(),
    Event: class { type: string; constructor(t: string) { this.type = t; } }, FormData: class { f: any; constructor(f: any) { this.f = f; } *[Symbol.iterator]() { yield* Object.entries(this.f.values || {}); } },
    URL: { createObjectURL: () => 'blob:', revokeObjectURL() {} }, scrollY: 0, scrollTo() {}, matchMedia: () => ({ matches: false }), location: { pathname: '/' }, history: { replaceState() {}, pushState() {} }, navigator: {},
    fetch: async () => ({ ok: true, json: async () => ({}) }), addEventListener: listen, dispatchEvent: (e: any) => (on[e.type] || []).forEach((f) => f(e)),
    document: { addEventListener: listen, querySelector: el, querySelectorAll: () => [], createElement: () => el('new' + n++), body: { appendChild() {} }, documentElement: { dataset: {} }, activeElement: { tagName: 'BODY' }, title: '' },
  };
  w.window = w; w.__CRM_BOOT = boot; w.__crmAssets = { upload: async (f: any, x: Row) => ({ id: `p/${x.key}/${f.name}`, contentType: 'application/pdf', sizeBytes: 9 }) };
  vm.runInNewContext(ENGINE, w);
  const fire = (type: string, target: any) => (on[type] || []).forEach((f) => f({ target, preventDefault() {}, button: 0 }));
  return {
    w, els, click(act: string, data: Row = {}) { const a = { dataset: { act, ...data }, closest: (s: string) => (s.includes('data-act') ? a : null), tagName: 'BUTTON' } as any; fire('click', a); },
    submit: (values: Row) => fire('submit', { id: 'mform', dataset: {}, values, reset() {} }),
    /** picks files in the box the last click opened */ async pick(box: string, files: Row[]) { els[box].files = files; els[box].own.change.forEach((f: any) => f({ target: els[box] })); await sleep(20); },
  };
}

// ---------- opens a tab the way DataBoot does ----------
const ctx = (db: Db) => ({ sb: client(db), ws: WS, myMemberId: 'boss', role: 'owner' as const, access: 'global_admin' as any });
async function open(db: Db) {
  const c = ctx(db), { S, maps, timeline } = await load(c) as any, status: any[] = []; addTimeline(S, maps, await timeline);
  const sync: any = createSync(c, maps, (s: any) => status.push(s)); sync.prime(S);
  const settle = async () => { while (sync.busy()) await sleep(5); return status.at(-1); };
  return {
    S, d: S.deals[0] as any, sync, settle, save: async () => { sync.persist(S); const s = await settle(); assert.equal(s.state, 'saved', s.message); },
    async engine() { const e = startEngine({ S, floor: { 'D-': 9000, 'L-': 9000 }, persist: (x: any) => sync.persist(x), now: sync.now, saved: sync.saved }); await settle(); db.writes.length = 0; return e; },
    ok: async () => { await sleep(10); const s = await settle(); assert.equal(s.state, 'saved', s.message); },
  };
}
/** Two deals with only empty rows, as the CRM makes them. */
const small = (product = 'MCA', legacy: Row = {}) => { made = 0; const deals = [dealRow(0, product), dealRow(1, product)]; return database(deals, deals.flatMap((d) => C.docsFor(null, product).map((k) => docRow(d, k))), [], legacy); };
const files = (k: string, name: string) => (d: Row) => { d.docs[k] = true; d.files[k] = name; (d.blobs ||= {})[k] = { id: 'p/' + name, name, type: 'application/pdf', size: 9 }; };
const empties = (db: Db) => db.tables.documents.filter((r) => !r.received && r.file_name === null && !r.storage_path && !r.extracted).length;

// =====================================================================================
// 1. opening
// =====================================================================================
test('15,000 empty document rows are not loaded, and everything looks the same: deals, documents, counts, filters, order', async () => {
  const db = live(); let rows = 0;
  const { S } = await load(ctx(db)) as any;
  for (const d of S.deals) rows += Object.keys(d.docs).length;
  assert.ok(empties(db) > 14000); assert.ok(rows < 600, `${rows} documents on the page`);
  assert.deepEqual(S.deals.map((d: any) => d.id), db.tables.deals.map((d) => d.code));
  assert.deepEqual(S.deals.map((d: any) => d.subs.map((s: any) => s.id)), db.tables.deals.map((_, i) => [i, i + 1780, i + 3560].filter((n) => n < 3700).map((n) => 's' + n)));
  sameAsBefore(db, S);
  // the Documents page: which deals are on it, in which order, and the total
  const page = (deals: any[]) => deals.filter((d) => C.isOpen(S, d) && C.missing(S, d).length && C.sIdx(S, d.stage) >= C.sIdx(S, 'CON')).sort((a, b) => C.missing(S, b).length - C.missing(S, a).length).map((d) => `${d.id} ${C.missing(S, d)}`);
  const byDeal = new Map<string, any>(S.deals.map((d: any) => [d.id, d])), some = db.tables.deals.slice(0, 300).map((d) => byDeal.get(d.code));
  assert.deepEqual(page(some), page(some.map((d) => before(db, d))));
});

test('35 requests instead of 45, with data of the live size', async () => {
  const db = live(); const { timeline } = await load(ctx(db)) as any; await timeline;
  const per: Row = {}; for (const t of db.reads) if (!isTimeline(t)) per[t] = (per[t] || 0) + 1;
  assert.deepEqual([per.workspaces, per.documents, per.deals, per.submissions], [1, 4, 4, 4]);
  assert.equal(Object.values(per).reduce((a, b) => a + b, 0), 35);
});

test('8 reads at once and never more; the workspace starts together with the others; deals come first', async () => {
  const db = live(); const { timeline } = await load(ctx(db)) as any; await timeline;
  assert.equal(db.most, 8);
  assert.deepEqual(db.events.slice(0, 8), ['workspaces', 'deals', 'deals', 'deals', 'deals', 'submissions', 'submissions', 'submissions'].map((t) => 'start ' + t));
});

test('the timeline starts when everything else has been read, and never uses more than 4 reads', async () => {
  const db = live(); db.tables.activities = Array.from({ length: 9000 }, (_, i) => ({ ...db.tables.activities[0], id: spread(i, '9000'), code: 'a' + i }));
  const { timeline } = await load(ctx(db)) as any; await timeline;
  const first = db.events.findIndex((e) => e === 'start activities'), last = db.events.findLastIndex((e) => !e.includes('activities'));
  assert.ok(first > last, 'the timeline waited for the rest');
  let now = 0, most = 0; for (const e of db.events.slice(first)) { now += e.startsWith('start') ? 1 : -1; most = Math.max(most, now); }
  assert.equal(most, 4);
  db.most = 0; await readTimeline(ctx(db)); assert.equal(db.most, 4, 'also when it is tried again');
});

test('opening and then saving without a change writes nothing', async () => {
  const db = live(), t = await open(db); await t.save(); await t.engine(); t.sync.persist(t.S); await t.settle();
  assert.deepEqual(db.writes.filter((w) => ['documents', 'deals', 'submissions'].includes(w.table)), []);
  const db2 = live(), t2 = await open(db2); await t2.save(); assert.deepEqual(db2.writes, []);
});

test('if one part cannot be read, or the workspace cannot, opening stops with an error and the timeline does not start', async () => {
  for (const table of ['documents', 'deals', 'submissions']) {
    const db = live(); db.fail = (t, q) => t === table && q.from.startsWith('8');
    await assert.rejects(load(ctx(db)), new RegExp(`^Error: ${table}: connection lost`));
    await sleep(20); assert.ok(!db.reads.some(isTimeline)); assert.deepEqual(db.writes, []);
  }
  for (const table of ['workspaces', 'lenders', 'offers']) { const db = live(); db.fail = (t) => t === table; await assert.rejects(load(ctx(db)), new RegExp(`^Error: ${table.replace(/s$/, '')}s?: connection lost`)); }
  for (const table of ['webhooks', 'automation_runs', 'audit_log']) { const db = small(); db.fail = (t) => t === table; assert.equal((await load(ctx(db)) as any).S.deals.length, 2, `${table} may be missing, as before`); }
});

test('deals and submissions: nothing is skipped or doubled at page ends and at the edges of the four parts', async () => {
  for (const size of [1, 999, 1000, 1001]) {
    const ids = ['0', '4', '8', 'c'].flatMap((x) => Array.from({ length: size }, (_, i) => `${x}0000000-0000-0000-0000-${hex(i, 12)}`));
    ids.push('3fffffff-ffff-ffff-ffff-ffffffffffff', 'ffffffff-ffff-ffff-ffff-ffffffffffff');
    const deals = ids.map((id, i): Row => ({ ...dealRow(i), id })), db = database(deals, [], ids.map((id, i) => ({ ...subRow(i, deals[i]), id })));
    const { S } = await load(ctx(db)) as any;
    assert.deepEqual(S.deals.map((d: any) => d.id), deals.map((d) => d.code), `deals, ${size} in each part`);
    assert.deepEqual(S.deals.map((d: any) => d.subs.map((s: any) => s.id).join()), ids.map((_, i) => 's' + i), `submissions, ${size} in each part`);
  }
});

test('an empty statement 5 or higher still has its line', async () => {
  const db = live(), { S } = await load(ctx(db)) as any;
  assert.deepEqual(C.need(S, S.deals[5]).slice(-2), ['bs5', 'bs12']); assert.equal(C.need(S, S.deals[6]).at(-1), 'bs7');
});

test('a product with its own document list: an empty statement that is not on the list still has its line', async () => {
  const pdocs = { Own: ['app', 'bs1', 'bs2', 'bs3', 'dl', 'vc'], 'SBA Loan': ['app', 'tax'] }, db = live({ pdocs }), { S } = await load(ctx(db)) as any;
  const own = S.deals.find((d: any) => d.product === 'Own'), sba = S.deals.find((d: any) => d.product === 'SBA Loan');
  assert.ok(C.need(S, own).includes('bs4')); assert.deepEqual(C.need(S, sba).slice(0, 6), ['app', 'tax', 'bs1', 'bs2', 'bs3', 'bs4']);
  sameAsBefore(db, S); assert.ok(db.most <= 8);
  const t = await open(live({ pdocs })); await t.save();
});

// =====================================================================================
// 2. saving over an empty row that was not loaded
// =====================================================================================
test('tick, untick, upload and replace: one row with the right content, and no error', async () => {
  const db = small(), t = await open(db), { d } = t, had = db.tables.documents.length, id = only(db, 'dl').id;
  assert.equal(Object.keys(d.docs).length, 0);
  d.docs.dl = true; await t.save(); assert.equal(only(db, 'dl').received, true); assert.equal(only(db, 'dl').id, id, 'the same row');
  d.docs.dl = false; await t.save(); assert.equal(only(db, 'dl').received, false);
  files('bs1', 'jan.pdf')(d); await t.save();
  assert.deepEqual([only(db, 'bs1').received, only(db, 'bs1').file_name, only(db, 'bs1').storage_path, only(db, 'bs1').size_bytes], [true, 'jan.pdf', 'p/jan.pdf', 9]);
  files('bs1', 'feb.pdf')(d); await t.save(); assert.deepEqual([only(db, 'bs1').file_name, only(db, 'bs1').storage_path], ['feb.pdf', 'p/feb.pdf']);
  delete d.files.bs1; delete d.blobs.bs1; d.docs.bs1 = false; await t.save(); assert.deepEqual([only(db, 'bs1').received, only(db, 'bs1').file_name, only(db, 'bs1').storage_path], [false, null, null]);
  d.docs.vc = true; d.docs.vc = false; await t.save(); assert.equal(only(db, 'vc').received, false);
  assert.equal(db.tables.documents.length, had); assert.ok(!db.writes.some((w) => w.op === 'delete'));
  const again = await open(db); assert.deepEqual(look(again.S, again.d), look(t.S, d));
});

test('two tabs tick the same document; one ticks while the other uploads: one row, and both changes stay', async () => {
  const db = small(), a = await open(db), b = await open(db), had = db.tables.documents.length;
  a.d.docs.dl = true; b.d.docs.dl = true; await Promise.all([a.save(), b.save()]); assert.equal(only(db, 'dl').received, true);
  files('app', 'app.pdf')(a.d); await a.save(); b.d.docs.app = true; b.d.city = 'Boston'; await b.save();
  assert.deepEqual([only(db, 'app').received, only(db, 'app').file_name, only(db, 'app').storage_path], [true, 'app.pdf', 'p/app.pdf'], 'the file is not lost');
  files('tax', 'a.pdf')(a.d); b.d.docs.tax = true; await Promise.all([a.save(), b.save()]);
  assert.deepEqual([only(db, 'tax').received, only(db, 'tax').storage_path], [true, 'p/a.pdf']);
  b.d.docs.vc = true; b.d.docs.vc = false; a.d.docs.vc = true; await a.save(); await b.save(); assert.equal(only(db, 'vc').received, true, 'an old screen does not untick it');
  assert.equal(db.tables.documents.length, had + 1); assert.equal(db.tables.deals[0].city, 'Boston');
});

test('a row that was not loaded is never deleted or emptied: edits, ticks, deletes, a newest copy and the edit form', async () => {
  const db = small(), t = await open(db), { d } = t, ids = db.tables.documents.map((r) => r.id).sort();
  db.tables.tasks = []; d.city = 'X'; d.docs.dl = true; await t.save();
  for (const k of C.need(t.S, d)) if (!(k in d.docs)) d.docs[k] = false;   // what the edit form does
  const wrote = db.writes.length; await t.save(); assert.deepEqual(db.writes.slice(wrote), [], 'filling in "not received" changes no row');
  db.tables.documents.find((r) => r.doc_key === 'app')!.received = true;   // ticked by a teammate meanwhile
  await t.sync.refresh(t.S, 'deals', 'D-1001'); await t.sync.refresh(t.S, 'deals', 'D-1002'); await t.save();
  t.S.deals.push(t.S.deals.shift()); await t.save();
  assert.deepEqual(db.tables.documents.map((r) => r.id).sort(), ids); assert.equal(only(db, 'app').received, true);
  assert.ok(!db.writes.some((w) => w.op === 'delete'));
});

// =====================================================================================
// 3. the newest copy of one deal
// =====================================================================================
test('newest copy: empty rows change nothing; a tick, a file, an untick and a deleted file by a teammate show up', async () => {
  const db = small(), t = await open(db), { d } = t, get = () => t.sync.refresh(t.S, 'deals', 'D-1001');
  let r = await get(); assert.deepEqual([r.state, r.changed, d.docs], ['ok', false, {}]);
  Object.assign(only(db, 'dl'), { received: true }); Object.assign(only(db, 'bs1'), filled('jan.pdf'));
  r = await get(); assert.deepEqual([r.changed, d.docs.dl, d.docs.bs1, d.files.bs1, d.blobs.bs1.id], [true, true, true, 'jan.pdf', 'p/jan.pdf']);
  Object.assign(only(db, 'dl'), { received: false }); Object.assign(only(db, 'bs1'), { received: false, file_name: null, storage_path: null, mime_type: null, size_bytes: null, extracted: null });
  r = await get(); assert.deepEqual([r.changed, !!d.docs.dl, !!d.docs.bs1, d.files.bs1, d.blobs.bs1], [true, false, false, undefined, undefined]);
  r = await get(); assert.equal(r.changed, false);
  sameAsBefore(db, t.S); db.writes.length = 0; await t.save(); assert.deepEqual(db.writes, [], 'looking saves nothing');
  d.docs.dl = true; d.docs.vc = true; r = await get(); assert.equal(d.docs.vc, true, 'a tick that is not saved yet stays'); await t.save(); assert.equal(only(db, 'dl').received && only(db, 'vc').received, true);
});

test('newest copy: an empty statement 5, or one that is not on the product\'s own list, gets its line as on a reload', async () => {
  const db = small('Own', { pdocs: { Own: ['app', 'bs1', 'bs2', 'bs3', 'dl', 'vc'] } }); db.tables.documents = db.tables.documents.filter((r) => r.doc_key !== 'bs4');
  const t = await open(db), deal = db.tables.deals[0]; assert.ok(!C.need(t.S, t.d).includes('bs4'));
  db.tables.documents.push(docRow(deal, 'bs4'), docRow(deal, 'bs6'));
  await t.sync.refresh(t.S, 'deals', 'D-1001'); assert.deepEqual(C.need(t.S, t.d).slice(-2), ['bs4', 'bs6']); sameAsBefore(db, t.S);
});

// =====================================================================================
// 4. the engine, on deals whose empty rows were not loaded
// =====================================================================================
test('"+ Add Statement" gives a new line (statement 5), then the next one', async () => {
  const db = small(), t = await open(db), e = await t.engine();
  for (const [k, name] of [['bs5', 'five.pdf'], ['bs6', 'six.pdf']]) {
    e.click('add-statement', { id: 'D-1001' }); await e.pick('#filepick', [{ name, type: 'application/pdf', size: 9 }]); await t.ok();
    assert.deepEqual([only(db, k).received, only(db, k).file_name, only(db, k).storage_path], [true, name, `p/${k}/${name}`]);
  }
  assert.deepEqual(['bs1', 'bs2', 'bs3', 'bs4'].map((k) => only(db, k).received), [false, false, false, false]);
});

test('ticking on the page, and attaching and deleting a file', async () => {
  const db = small(), t = await open(db), e = await t.engine();
  e.click('doc', { id: 'D-1001', k: 'dl' }); await t.ok(); assert.equal(only(db, 'dl').received, true);
  e.click('doc', { id: 'D-1001', k: 'dl' }); await t.ok(); assert.equal(only(db, 'dl').received, false);
  e.click('attach', { id: 'D-1001', k: 'bs2' }); await e.pick('#filepick', [{ name: 'two.pdf', type: 'application/pdf', size: 9 }]); await t.ok(); assert.equal(only(db, 'bs2').storage_path, 'p/bs2/two.pdf');
  e.w.confirm = () => true; e.click('doc-del', { id: 'D-1001', k: 'bs2' }); await t.ok(); assert.deepEqual([only(db, 'bs2').received, only(db, 'bs2').file_name, only(db, 'bs2').storage_path], [false, null, null]);
});

test('"Claude read files" ticks the documents and files them, as with loaded rows', async () => {
  const db = small('Term Loan'), t = await open(db), e = await t.engine(), names = ['a.png', 'l.png', 't.png', 's1.png', 's2.png'], types = ['application', 'drivers_license', 'tax_return', 'bank_statement', 'bank_statement'];
  e.w.__crmSample = { limits: async () => ({ images: true }), json: async () => ({ months: [{ month: '2026-10', revenue: 1 }, { month: '2026-11', revenue: 2 }], positions: [], red_flags: [], documents: names.map((file, i) => ({ file, type: types[i] })) }) };
  e.click('ai-read', { id: 'D-1001' });
  const box = Object.values(e.els).find((x: any) => x.type === 'file' && x.multiple && x.accept) as any; await e.pick(box.name, names.map((name) => ({ name, type: 'image/png', size: 9 })));
  assert.match(e.els['#mbox'].innerHTML, /Claude read 5 files/); e.submit({}); await sleep(30); await t.ok();
  for (const [k, name] of [['app', 'a.png'], ['dl', 'l.png'], ['tax', 't.png'], ['bs1', 's1.png'], ['bs2', 's2.png']]) assert.deepEqual([only(db, k).received, only(db, k).file_name, only(db, k).storage_path], [true, name, `p/${k}/${name}`], k);
  assert.deepEqual([only(db, 'bs3').received, only(db, 'vc').received], [false, false]); assert.equal(row(db, 'bs5').length, 0);
});

test('Intake files a document on the checklist, as with loaded rows; an unknown extra statement is still only noted', async () => {
  const db = small('Term Loan'); db.tables.intake_items = [['i1', 'tax', 'tax.pdf'], ['i2', 'bs9', 'nine.pdf']].map(([code, doc_key, f], i) => ({ id: 'intake-' + i, workspace_id: WS, code, from_name: 'Ann', from_email: '', subject: 'Files', kind: 'Documents', body: '', file_names: [f], deal_id: db.tables.deals[0].id, doc_key, status: 'Needs association', received_at: at(i), created_at: at(i), updated_at: at(i), extra: { pos: i - 2, deal: 'D-1001' } }));
  const t = await open(db), e = await t.engine();
  e.click('in-approve', { id: 'i1' }); e.click('in-approve', { id: 'i2' }); await t.ok();
  assert.deepEqual([only(db, 'tax').received, only(db, 'tax').file_name], [true, 'tax.pdf']); assert.equal(row(db, 'bs9').length, 0);
  assert.ok(t.d.act.some((a: any) => /Filed from Intake/.test(a.text)));
});

test('an error while saving over an empty row is told, and the next save works', () => quiet(async () => {
  const db = small(), t = await open(db), from = db.tables.documents.map((r) => r.id).sort(); db.fail = (table) => table === 'documents';
  t.d.docs.dl = true; t.sync.persist(t.S); const until = Date.now() + 3000; while (db.writes.length === 0 && t.sync.busy() && Date.now() < until) await sleep(5);
  db.fail = undefined; await t.save(); assert.equal(only(db, 'dl').received, true); assert.deepEqual(db.tables.documents.map((r) => r.id).sort(), from);
}));
