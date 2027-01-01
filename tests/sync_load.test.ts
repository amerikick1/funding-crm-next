/* eslint-disable @typescript-eslint/no-explicit-any */
// Opening the CRM: activities and documents are read in four parts at once, activities after the CRM has opened
// (more about that in timeline.test.ts). These tests prove that every row still
// arrives exactly once and that saving afterwards never touches rows it should not. The database is a fake in memory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orFilter } from './or_filter.ts';
import { registerHooks } from 'node:module';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { need } from '../lib/crm/calc.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
registerHooks({
  resolve(s, c, next) {
    const base = s.startsWith('@/') ? root + s.slice(2) : '';
    for (const f of base ? [base, base + '.ts'] : []) if (existsSync(f) && statSync(f).isFile()) return next(pathToFileURL(f).href, c);
    return next(s, c);
  },
});
const { addTimeline, load, createSync } = await import('../lib/crm/sync.ts');
// opens the CRM and waits for the timeline too
async function loadAll(c: any) { const r = await load(c); addTimeline(r.S!, r.maps, await r.timeline); return r; }

type Row = Record<string, any>;
const WS = 'ws-1', ME = 'member-1';

// ---------- fake database: at most 1,000 rows per answer, like the real one ----------
function fakeDb(tables: Record<string, Row[]>, failOn?: (table: string, q: Row) => boolean) {
  const reads: string[] = [], writes: { table: string; op: string; rows: Row[] }[] = [];
  let now = 0, most = 0;
  const from = (table: string) => {
    const q: Row = { op: 'select', tests: [], filters: {} };
    const add = (name: string, f: (a: any, b: any) => boolean) => (col: string, v: any) => { q.filters[name] = v; q.tests.push((r: Row) => f(r[col], v)); return api; };
    const run = async () => {
      if (q.op !== 'select') {
        writes.push({ table, op: q.op, rows: q.rows || [] });
        const t = (tables[table] ||= []);
        if (q.op === 'update') { const out = t.filter((r) => q.tests.every((f: any) => f(r))); out.forEach((r) => Object.assign(r, structuredClone(q.rows[0]))); return { data: structuredClone(out), error: null }; }
        if (q.op === 'upsert') for (const r of q.rows) {
          const keys = q.conflict.split(','), old = t.find((x) => keys.every((k: string) => x[k] === r[k]));
          if (!old) t.push({ id: crypto.randomUUID(), created_at: new Date().toISOString(), ...r }); else if (!q.ignore) Object.assign(old, r);
        }
        return { data: (q.rows || []).map((r: Row) => t.find((x) => x.code === r.code) || r), error: null };
      }
      reads.push(table); now++; most = Math.max(most, now);
      await new Promise((r) => setImmediate(r));
      now--;
      if (failOn?.(table, q)) return { data: null, error: { message: 'connection lost' } };
      let rows = (tables[table] || []).filter((r) => q.tests.every((f: any) => f(r)));
      if (q.order) rows = [...rows].sort((a, b) => (a[q.order] < b[q.order] ? -1 : a[q.order] > b[q.order] ? 1 : 0));
      rows = rows.slice(q.start || 0, (q.start || 0) + Math.min(q.limit ?? 1000, 1000)).map((r) => structuredClone(r));
      return { data: q.single ? rows[0] : rows, error: null };
    };
    const api: any = {
      select: () => api, or: (f: string) => { q.tests.push(orFilter(f)); return api; }, eq: add('eq', (a, b) => a === b), gt: add('gt', (a, b) => a > b), gte: add('gte', (a, b) => a >= b), lt: add('lt', (a, b) => a < b),
      in: add('in', (a, b) => b.includes(a)), order: (c: string) => { q.order = c; return api; }, limit: (n: number) => { q.limit = n; return api; },
      range: (a: number, b: number) => { q.start = a; q.limit = b - a + 1; return api; }, single: () => { q.single = true; return api; },
      upsert: (rows: Row[], o: Row) => { Object.assign(q, { op: 'upsert', rows, conflict: o.onConflict, ignore: o.ignoreDuplicates }); return api; },
      insert: (rows: Row[]) => { Object.assign(q, { op: 'insert', rows }); return api; },
      update: (r: Row) => { Object.assign(q, { op: 'update', rows: [r] }); return api; }, delete: () => { q.op = 'delete'; return api; },
      then: (ok: any, no: any) => run().then(ok, no),
    };
    return api;
  };
  return { sb: { from } as any, reads, writes, most: () => most };
}

// ---------- data ----------
const T0 = Date.parse('2026-12-01T00:00:00Z'), at = (n: number) => new Date(T0 + n * 1000).toISOString();
const hex = (n: number, len: number) => n.toString(16).padStart(len, '0');
// ids spread evenly over the whole range, like the database's own random ids, but the same on every run
const spread = (n: number) => `${hex(Math.imul(n + 1, 0x9e3779b1) >>> 0, 8)}-0000-4000-8000-${hex(n, 12)}`;
const activity = (id: string, n: number, deals: number): Row => ({ id, workspace_id: WS, deal_id: `deal-${n % deals}`, lead_id: null, kind: 'Note', body: `note ${n}`, actor_id: ME, occurred_at: at(n), created_at: at(n), code: `a${n}`, extra: {} });
const document = (id: string, n: number, deals: number): Row => ({ id, workspace_id: WS, deal_id: `deal-${n % deals}`, doc_key: `bs${Math.floor(n / deals) + 1}`, received: true, file_name: `file ${n}.pdf`,
  storage_path: `path/${n}`, mime_type: 'application/pdf', size_bytes: n, extracted: { type: 'bank_statement', signed: null }, created_at: at(n), updated_at: at(n), code: `jf:${n}`, extra: {} });
function workspace(activities: Row[], documents: Row[], deals = 500): Record<string, Row[]> {
  return {
    workspaces: [{ id: WS, name: 'Test', initialized_at: at(0), default_points: 5, partner_split: 30, clawback_days: 90, dial_settings: {}, setup_flags: {}, legacy_state: {} }],
    members: [{ id: ME, workspace_id: WS, legacy_key: 'u1', name: 'Tester', color: '#000', active: true, user_id: 'login-1', extra: {} }],
    deals: Array.from({ length: deals }, (_, i) => ({ id: `deal-${i}`, workspace_id: WS, code: `D-${1000 + i}`, business: `Business ${i}`, product: 'MCA', amount: 1000, stage: 'SUB', owner_id: ME, created_at: at(0), updated_at: at(0), extra: { pos: i } })),
    activities, activities_team: activities, documents,
  };
}
const ctx = (sb: any, access: any = 'global_admin') => ({ sb, ws: WS, myMemberId: ME, role: 'owner' as const, access });
const make = (n: number, f: typeof activity, deals = 500) => Array.from({ length: n }, (_, i) => f(spread(i), i, deals));
const actIds = (S: any) => S.deals.flatMap((d: any) => d.act.map((a: any) => a.dbId)).sort();
const files = (S: any) => S.deals.flatMap((d: any) => Object.keys(d.files).map((k) => `${d.id} ${k} ${d.docs[k]} ${d.files[k]} ${d.blobs[k].id}`)).sort();
const filesIn = (rows: Row[]) => rows.map((r) => `D-${1000 + +r.deal_id.slice(5)} ${r.doc_key} ${r.received} ${r.file_name} ${r.storage_path}`).sort();
async function save(sync: any, S: any) { sync.persist(S); while (sync.busy()) await new Promise((r) => setTimeout(r, 20)); }

test('23,000 activities and 15,000 documents all arrive exactly once, 8 reads at a time', async () => {
  const acts = make(23000, activity), docs = make(15000, document), db = fakeDb(workspace(acts, docs));
  const { S } = await loadAll(ctx(db.sb));
  assert.deepEqual(actIds(S), acts.map((a) => a.id).sort());
  assert.deepEqual(files(S), filesIn(docs));
  for (const d of S!.deals) for (let i = 1; i < d.act.length; i++) assert.ok(d.act[i - 1].t >= d.act[i].t, 'timeline is newest first');
  assert.equal(db.most(), 8);
});

test('nothing is skipped or repeated at page ends and at the edges of the four parts', async () => {
  for (const size of [0, 1, 999, 1000, 1001, 2000]) {
    const ids = ['0', '4', '8', 'c'].flatMap((first) => Array.from({ length: size }, (_, i) => `${first}0000000-0000-0000-0000-${hex(i, 12)}`));   // the first id is exactly on the edge
    if (size) ids.push('3fffffff-ffff-ffff-ffff-ffffffffffff', '7fffffff-ffff-ffff-ffff-ffffffffffff', 'bfffffff-ffff-ffff-ffff-ffffffffffff', 'ffffffff-ffff-ffff-ffff-ffffffffffff');
    const acts = ids.map((id, n) => activity(id, n, 500)), docs = ids.map((id, n) => document(id, n, 500));
    const { S } = await loadAll(ctx(fakeDb(workspace(acts, docs)).sb));
    assert.deepEqual(actIds(S), [...ids].sort(), `activities, ${size} in each part`);
    assert.deepEqual(files(S), filesIn(docs), `documents, ${size} in each part`);
  }
});

test('open and save without edits: nothing is written or deleted', async () => {
  const db = fakeDb(workspace(make(5000, activity), make(5000, document)));
  const { S, maps } = await loadAll(ctx(db.sb)), status: any[] = [];
  const sync = createSync(ctx(db.sb), maps, (s: any) => status.push(s));
  sync.prime(S!); await save(sync, S);
  assert.equal(status.at(-1).state, 'saved');
  assert.deepEqual(db.writes, []);
});

test('a new note adds one activity, and editing a deal leaves its stored files alone', async () => {
  const docs = make(5000, document), tables = workspace(make(5000, activity), docs), before = filesIn(docs), db = fakeDb(tables);
  const { S, maps } = await loadAll(ctx(db.sb)), sync = createSync(ctx(db.sb), maps, () => {});
  sync.prime(S!);
  const d = S!.deals[7];
  d.act.unshift({ t: Date.now(), type: 'Note', by: 'u1', text: 'hello' });
  await save(sync, S);
  assert.deepEqual(db.writes.map((w) => [w.table, w.op, w.rows.length]), [['activities', 'upsert', 1]]);
  assert.equal(tables.activities.length, 5001);

  db.writes.length = 0;
  d.amount = 2000; need(S as any, d).forEach((k: string) => { if (!(k in d.docs)) d.docs[k] = false; });   // what the edit form does
  await save(sync, S);
  assert.equal(db.writes.filter((w) => w.op === 'delete').length, 0);
  assert.deepEqual(db.writes.filter((w) => w.table === 'activities'), []);
  assert.deepEqual(filesIn(tables.documents.filter((r) => r.file_name)), before);
  assert.equal(tables.deals[7].amount, 2000);
});

test('if a part of the documents cannot be read, opening stops with an error; for activities only the timeline fails', async () => {
  const broken = (table: string) => fakeDb(workspace(make(5000, activity), make(5000, document)), (t, q) => t === table && q.filters.gte?.startsWith('8'));
  let db = broken('documents');
  await assert.rejects(load(ctx(db.sb)), /documents: connection lost/);
  assert.deepEqual(db.writes, []);
  db = broken('activities');
  const { S, timeline } = await load(ctx(db.sb));
  assert.equal(S!.deals.length, 500);
  await assert.rejects(timeline, /activities: connection lost/);
  assert.deepEqual(db.writes, []);
});

test('roles without money access still read the team view of activities', async () => {
  const db = fakeDb(workspace(make(50, activity), make(50, document)));
  await loadAll(ctx(db.sb, 'rep'));
  assert.ok(db.reads.includes('activities_team') && !db.reads.includes('activities'));
});
