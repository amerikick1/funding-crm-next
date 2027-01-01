/* eslint-disable @typescript-eslint/no-explicit-any */
// Audit history: the CRM opens with the newest 800 entries only, and saving never deletes the older ones. New entries are
// saved once. The database is a fake in memory; the engine is the real public/legacy/crm-engine.js.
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
    const base = s.startsWith('@/') ? root + s.slice(2) : '';
    for (const f of base ? [base, base + '.ts'] : []) if (existsSync(f) && statSync(f).isFile()) return next(pathToFileURL(f).href, c);
    return next(s, c);
  },
});
const { AUDIT_LOADED, createSync, load } = await import('../lib/crm/sync.ts');
const { CLEAN_UPS } = await import('../lib/crm/timeline.ts');
const ENGINE = readFileSync(new URL('../public/legacy/crm-engine.js', import.meta.url), 'utf8');

type Row = Record<string, any>;
const WS = 'ws-1', ME = 'member-1';

// ---------- fake database: at most 1,000 rows per answer, one row per (workspace, code), deletes really delete ----------
function fakeDb(tables: Record<string, Row[]>, hidden: string[] = [], broken: string[] = []) {
  const reads: { table: string; rows: number }[] = [], writes: { table: string; op: string; rows: Row[] }[] = [];
  let nextId = 1e6;
  const from = (table: string) => {
    const q: Row = { op: 'select', tests: [], order: [] };
    const add = (f: (a: any, b: any) => boolean) => (col: string, v: any) => { q.tests.push((r: Row) => f(r[col], v)); return api; };
    const run = async () => {
      const t = (tables[table] ||= []), hit = (r: Row) => q.tests.every((f: any) => f(r));
      await new Promise((r) => setImmediate(r));
      if (q.op === 'select') {
        if (broken.includes(table)) return { data: null, error: { message: 'connection lost' } };
        const rows = hidden.includes(table) ? [] : t.filter(hit);
        rows.sort((a, b) => { for (const [c, asc] of q.order) if (a[c] !== b[c]) return (a[c] < b[c] ? -1 : 1) * (asc ? 1 : -1); return 0; });
        const out = rows.slice(q.start || 0, (q.start || 0) + Math.min(q.limit ?? 1000, 1000)).map((r) => structuredClone(r));
        reads.push({ table, rows: out.length });
        return { data: q.single ? out[0] : out, error: null };
      }
      if (q.op === 'delete') { writes.push({ table, op: 'delete', rows: t.filter(hit) }); tables[table] = t.filter((r) => !hit(r)); return { data: null, error: null }; }
      writes.push({ table, op: q.op, rows: q.rows });
      if (q.op === 'update') { t.filter(hit).forEach((r) => Object.assign(r, q.rows[0])); return { data: null, error: null }; }
      const keys = q.op === 'upsert' ? q.conflict.split(',') : ['workspace_id', 'code'];
      for (const r of q.rows) {
        const old = t.find((x) => keys.every((k: string) => x[k] === r[k]));
        if (old && q.op === 'insert') return { data: null, error: { message: 'duplicate key' } };
        if (!old) t.push({ id: nextId++, created_at: new Date().toISOString(), ...structuredClone(r) }); else if (!q.ignore) Object.assign(old, r);
      }
      return { data: q.rows.map((r: Row) => t.find((x) => x.code === r.code) || r), error: null };
    };
    const api: any = {
      select: () => api, or: (f: string) => { q.tests.push(orFilter(f)); return api; }, eq: add((a, b) => a === b), gt: add((a, b) => a > b), gte: add((a, b) => a >= b), lt: add((a, b) => a < b), in: add((a, b) => b.includes(a)),
      order: (c: string, o?: Row) => { q.order.push([c, o?.ascending !== false]); return api; }, limit: (n: number) => { q.limit = n; return api; },
      range: (a: number, b: number) => { q.start = a; q.limit = b - a + 1; return api; }, single: () => { q.single = true; return api; },
      upsert: (rows: Row[], o: Row) => { Object.assign(q, { op: 'upsert', rows, conflict: o.onConflict, ignore: o.ignoreDuplicates }); return api; },
      insert: (rows: Row[]) => { Object.assign(q, { op: 'insert', rows }); return api; },
      update: (r: Row) => { Object.assign(q, { op: 'update', rows: [r] }); return api; }, delete: () => { q.op = 'delete'; return api; },
      then: (ok: any, no: any) => run().then(ok, no),
    };
    return api;
  };
  return { sb: { from } as any, tables, reads, writes };
}

// ---------- data: entry 0 is the oldest; every entry was made one minute after the one before it ----------
const T0 = Date.parse('2026-10-01T00:00:00Z'), at = (n: number) => new Date(T0 + n * 60e3).toISOString();
const flags = Object.fromEntries(CLEAN_UPS.map((k: string) => [k, true]));
const mix = (n: number, size: number) => (n * 7919) % size;   // the table is not stored in date order
function workspace(audit: number): Record<string, Row[]> {
  return {
    workspaces: [{ id: WS, name: 'Test', initialized_at: at(0), default_points: 5, partner_split: 30, clawback_days: 90, dial_settings: { start: '09:00', end: '19:00', days: [1], lines: 1 }, setup_flags: flags, legacy_state: {} }],
    members: [{ id: ME, workspace_id: WS, legacy_key: 'u1', name: 'Tester', color: '#000', active: true, user_id: 'login-1', extra: {} }],
    pipeline_stages: [{ id: 's1', workspace_id: WS, key: 'SUB', name: 'Submitted', kind: 'open', probability: 0.4, position: 1, extra: {} }],
    deals: [{ id: 'deal-1', workspace_id: WS, code: 'D-1001', business: 'Business', product: 'MCA', amount: 1000, stage: 'SUB', owner_id: ME, contact_name: 'Ann Lee', contact_phone: '', contact_email: '', created_at: at(0), updated_at: at(0), extra: { pos: 0 } }],
    tasks: [1, 2].map((n) => ({ id: `task-${n}`, workspace_id: WS, code: `t-${n}`, title: `Task ${n}`, owner_id: ME, done: false, due_date: '2026-12-31', created_at: at(0), extra: { pos: n - 1 } })),
    audit_log: Array.from({ length: audit }, (_, i) => mix(i, audit)).map((n) => entry(n)),
  };
}
const entry = (n: number): Row => ({ id: n + 1, workspace_id: WS, code: `old-${n}`, actor_id: ME, action: `entry ${n}`, occurred_at: at(n), extra: { by: 'u1' } });

// ---------- opens the CRM the way DataBoot does ----------
async function open(db: ReturnType<typeof fakeDb>, access: any = 'global_admin', role: 'owner' | 'agent' = 'owner') {
  const ctx = { sb: db.sb, ws: WS, myMemberId: ME, role, access };
  const { S, maps, timeline } = await load(ctx), status: any[] = [];
  await timeline;
  const sync = createSync(ctx, maps, (s: any) => status.push(s));
  sync.prime(S!);
  const save = async (x: any = S) => {
    sync.persist(x);
    while (sync.busy()) await new Promise((r) => setTimeout(r, 20));
    assert.equal(status.at(-1).state, 'saved', status.at(-1).message);
  };
  return { S: S!, sync, save };
}
const add = (S: Row, text: string, t = Date.now()) => { S.audit.unshift({ t, by: 'u1', text }); if (S.audit.length > 800) S.audit.length = 800; };   // what the engine does
const auditWrites = (db: ReturnType<typeof fakeDb>) => db.writes.filter((w) => w.table === 'audit_log');
const count = (db: ReturnType<typeof fakeDb>, text: string) => db.tables.audit_log.filter((r) => r.action === text).length;
/** Every entry that was there before is still there, exactly as it was, and nothing was deleted. */
const kept = (db: ReturnType<typeof fakeDb>, before: Row[]) => {
  assert.deepEqual(db.tables.audit_log.slice(0, before.length), before);
  assert.deepEqual(auditWrites(db).filter((w) => w.op === 'delete'), []);
};

// ---------- the real engine, run in memory with a minimal page ----------
function startEngine(boot: any) {
  const on: Record<string, any[]> = {}, listen = (t: string, f: any) => { (on[t] ||= []).push(f); }, els: Row = {};
  const el = (s: string) => (els[s] ||= { textContent: '', hidden: true, innerHTML: '', style: {}, dataset: {}, addEventListener: listen, classList: { add() {}, remove() {} }, focus() {}, click() {}, remove() {} });
  const w: any = {
    console, JSON, Math, Date, Blob, clearTimeout, clearInterval, setTimeout: (f: any, ms: number) => setTimeout(f, ms).unref(), setInterval: (f: any, ms: number) => setInterval(f, ms).unref(),
    Event: class { type: string; constructor(t: string) { this.type = t; } }, FormData: class { f: any; constructor(f: any) { this.f = f; } *[Symbol.iterator]() { yield* Object.entries(this.f.values); } },
    URL: { createObjectURL: () => 'blob:' }, fetch: async () => ({}), scrollY: 0, scrollTo() {}, matchMedia: () => ({ matches: false }), location: { pathname: '/' }, history: { replaceState() {}, pushState() {} },
    navigator: {}, addEventListener: listen, dispatchEvent: (e: any) => (on[e.type] || []).forEach((f) => f(e)),
    document: { addEventListener: listen, querySelector: el, querySelectorAll: () => [], createElement: () => el('new'), body: { appendChild() {} }, documentElement: { dataset: {} }, activeElement: { tagName: 'BODY' }, title: '' },
  };
  w.window = w; w.__CRM_BOOT = boot;
  vm.runInNewContext(ENGINE, w);
  // adds a do-not-call number on the Dialer page, which writes one audit entry
  return { S: w.__CRM.S, dnc: (num: string) => (on.submit || []).forEach((f) => f({ target: { id: 'dncform', dataset: {}, values: { num }, reset() {} }, preventDefault() {} })) };
}

test('opening reads the newest 800 of 2,500 entries, once, newest first', async () => {
  const db = fakeDb(workspace(2500)), { S } = await open(db);
  assert.deepEqual(db.reads.filter((r) => r.table === 'audit_log'), [{ table: 'audit_log', rows: 800 }]);
  assert.deepEqual(S.audit.map((a: any) => a.text), Array.from({ length: 800 }, (_, i) => `entry ${2499 - i}`));
});

test('open and save without edits: nothing is written or deleted', async () => {
  const db = fakeDb(workspace(2500)), { save } = await open(db);
  await save();
  assert.deepEqual(db.writes, []);
});

test('a Global Admin works in the real engine: all old entries stay and each new one is stored once', async () => {
  const db = fakeDb(workspace(2500)), before = structuredClone(db.tables.audit_log), { S, sync, save } = await open(db);
  const e = startEngine({ S, floor: {}, persist: (x: any) => sync.persist(x) });
  assert.equal(e.S, S);
  for (let i = 0; i < 5; i++) e.dnc(`555000000${i}`);
  assert.equal(S.audit.length, 800, 'the engine dropped the oldest entries from memory');
  assert.ok(!S.audit.some((a: any) => a.text === 'entry 1700'));
  await save();
  for (let i = 0; i < 5; i++) assert.equal(count(db, `Added 555000000${i} to do-not-call`), 1);
  assert.equal(db.tables.audit_log.length, 2505);
  kept(db, before);
});

test('saving again, and opening again, adds no copies and deletes nothing', async () => {
  const db = fakeDb(workspace(2500)), before = structuredClone(db.tables.audit_log), first = await open(db);
  add(first.S, 'one'); await first.save(); await first.save();
  add(first.S, 'two'); await first.save();
  assert.deepEqual(auditWrites(db).map((w) => [w.op, w.rows.length]), [['upsert', 1], ['upsert', 1]]);
  db.writes.length = 0;
  const second = await open(db);
  assert.deepEqual(second.S.audit.slice(0, 3).map((a: any) => a.text).sort(), ['entry 2499', 'one', 'two']);
  await second.save();
  assert.deepEqual(db.writes, []);
  add(second.S, 'three'); await second.save();
  for (const t of ['one', 'two', 'three']) assert.equal(count(db, t), 1, t);
  assert.equal(db.tables.audit_log.length, 2503);
  kept(db, before);
});

test('two identical entries with only one of them among the newest 800: no copies, no deletes', async () => {
  const tables = workspace(0), start = fakeDb(tables), a = await open(start);
  // saved by the CRM itself, so both have the codes the CRM gives to twins
  a.S.audit = [...Array.from({ length: 799 }, (_, i) => ({ t: T0 + (900 - i) * 60e3, by: 'u1', text: `newer ${i}` })), { t: T0, by: 'u1', text: 'twin' }, { t: T0, by: 'u1', text: 'twin' }];
  await a.save();
  assert.equal(count(start, 'twin'), 2);
  const db = fakeDb(tables), before = structuredClone(tables.audit_log), b = await open(db);
  assert.equal(b.S.audit.filter((x: any) => x.text === 'twin').length, 1, 'the cut-off is between the twins');
  await b.save();
  assert.deepEqual(db.writes, []);
  add(b.S, 'new'); await b.save();
  assert.equal(count(db, 'twin'), 2); assert.equal(count(db, 'new'), 1);
  kept(db, before);
});

test('restoring an older backup keeps every audit entry and copies none', async () => {
  const db = fakeDb(workspace(0)), { S, save } = await open(db);
  for (let i = 0; i < 1000; i++) add(S, `early ${i}`, T0 + i * 1000);
  await save();
  const backup = structuredClone(S);
  for (let i = 0; i < 900; i++) add(S, `late ${i}`, T0 + (1000 + i) * 1000);
  await save();
  const before = structuredClone(db.tables.audit_log);
  assert.equal(before.length, 1600);   // each save holds the 800 entries in memory at that moment
  const again = await open(db);
  await again.save(backup);
  assert.equal(db.tables.audit_log.length, 1600);
  assert.equal(new Set(db.tables.audit_log.map((r) => r.action)).size, 1600);
  kept(db, before);
});

test('a sales rep cannot read the history, and their new entry is still saved once', async () => {
  const db = fakeDb(workspace(2500), ['audit_log']), before = structuredClone(db.tables.audit_log), { S, save } = await open(db, 'rep', 'agent');
  assert.deepEqual(S.audit, []);
  add(S, 'by a rep'); await save(); await save();
  assert.deepEqual(auditWrites(db).map((w) => [w.op, w.rows.length]), [['insert', 1]]);
  assert.equal(count(db, 'by a rep'), 1);
  kept(db, before);
});

test('if the history cannot be read, the CRM still opens and saving deletes nothing', async () => {
  const db = fakeDb(workspace(2500), [], ['audit_log']), before = structuredClone(db.tables.audit_log), { S, save } = await open(db);
  assert.equal(S.deals.length, 1);
  add(S, 'while down'); await save();
  assert.equal(count(db, 'while down'), 1);
  kept(db, before);
});

test('other tables still delete: a removed task is gone after saving', async () => {
  const db = fakeDb(workspace(2500)), before = structuredClone(db.tables.audit_log), { S, save } = await open(db);
  S.tasks = S.tasks.filter((t: any) => t.id !== 't-1');
  await save();
  assert.deepEqual(db.tables.tasks.map((t) => t.code), ['t-2']);
  kept(db, before);
});

test('the CRM reads as many entries as the engine keeps in memory', () => {
  assert.equal(AUDIT_LOADED, 800);
  assert.ok(ENGINE.includes(`if(S.audit.length>${AUDIT_LOADED})S.audit.length=${AUDIT_LOADED}`));
});
