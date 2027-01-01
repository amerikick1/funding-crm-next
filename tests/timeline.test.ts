/* eslint-disable @typescript-eslint/no-explicit-any */
// The CRM opens before the deal timelines (activities) arrive. These tests prove that nothing is lost, copied or judged
// too early in between. The database is a fake in memory; the engine is the real public/legacy/crm-engine.js.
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
const { addTimeline, activityCodes, createSync, load, readTimeline, READS_AT_ONCE } = await import('../lib/crm/sync.ts');
const { CLEAN_UPS, cleanUpsWaiting, entryKey, followTimeline } = await import('../lib/crm/timeline.ts');
const ENGINE = readFileSync(new URL('../public/legacy/crm-engine.js', import.meta.url), 'utf8');

type Row = Record<string, any>;
const WS = 'ws-1', ME = 'member-1', DAY = 864e5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean) => { for (let i = 0; i < 500 && !ok(); i++) await sleep(10); assert.ok(ok(), 'waited too long'); };

// ---------- fake database: at most 1,000 rows per answer, one row per (workspace, code), like the real one ----------
function fakeDb(tables: Record<string, Row[]>) {
  const reads: string[] = [], writes: { table: string; op: string; rows: Row[] }[] = [];
  const gate: { read?: Promise<void>; write?: Promise<void>; fail?: (n: number) => boolean } = {};   // read / write: activities wait for this
  let now = 0, most = 0, part = 0;
  const from = (table: string) => {
    const q: Row = { op: 'select', tests: [] };
    const add = (f: (a: any, b: any) => boolean) => (col: string, v: any) => { q.tests.push((r: Row) => f(r[col], v)); return api; };
    const run = async () => {
      if (q.op !== 'select') {
        if (table === 'activities') await gate.write;
        writes.push({ table, op: q.op, rows: q.rows || [] });
        const t = (tables[table] ||= []);
        if (q.op === 'update') { const out = t.filter((r) => q.tests.every((f: any) => f(r))); out.forEach((r) => Object.assign(r, structuredClone(q.rows[0]))); return { data: structuredClone(out), error: null }; }
        if (q.op === 'upsert') for (const r of q.rows) {
          const keys = q.conflict.split(','), old = t.find((x) => keys.every((k: string) => x[k] === r[k]));
          if (!old) t.push({ id: crypto.randomUUID(), created_at: new Date().toISOString(), ...structuredClone(r) }); else if (!q.ignore) Object.assign(old, r);
        }
        return { data: (q.rows || []).map((r: Row) => t.find((x) => x.code === r.code) || r), error: null };
      }
      const act = table.startsWith('activities'), n = act ? part++ : -1;
      reads.push(table); now++; most = Math.max(most, now);
      if (act) await gate.read;
      await new Promise((r) => setImmediate(r));
      now--;
      if (act && gate.fail?.(n)) return { data: null, error: { message: 'connection lost' } };
      let rows = (tables[table] || []).filter((r) => q.tests.every((f: any) => f(r)));
      if (q.order) rows = [...rows].sort((a, b) => (a[q.order] < b[q.order] ? -1 : a[q.order] > b[q.order] ? 1 : 0));
      rows = rows.slice(q.start || 0, (q.start || 0) + Math.min(q.limit ?? 1000, 1000)).map((r) => structuredClone(r));
      return { data: q.single ? rows[0] : rows, error: null };
    };
    const api: any = {
      select: () => api, or: (f: string) => { q.tests.push(orFilter(f)); return api; }, eq: add((a, b) => a === b), gt: add((a, b) => a > b), gte: add((a, b) => a >= b), lt: add((a, b) => a < b), in: add((a, b) => b.includes(a)),
      order: (c: string) => { q.order = c; return api; }, limit: (n: number) => { q.limit = n; return api; },
      range: (a: number, b: number) => { q.start = a; q.limit = b - a + 1; return api; }, single: () => { q.single = true; return api; },
      upsert: (rows: Row[], o: Row) => { Object.assign(q, { op: 'upsert', rows, conflict: o.onConflict, ignore: o.ignoreDuplicates }); return api; },
      insert: (rows: Row[]) => { Object.assign(q, { op: 'insert', rows }); return api; },
      update: (r: Row) => { Object.assign(q, { op: 'update', rows: [r] }); return api; }, delete: () => { q.op = 'delete'; return api; },
      then: (ok: any, no: any) => run().then(ok, no),
    };
    return api;
  };
  return { sb: { from } as any, tables, reads, writes, gate, most: () => most };
}

// ---------- data: every deal was created 60 days ago; its newest entry is minutes or hours old ----------
const NOW = Date.now(), OLD = new Date(NOW - 60 * DAY).toISOString();
const hex = (n: number, len: number) => n.toString(16).padStart(len, '0');
const spread = (n: number) => `${hex(Math.imul(n + 1, 0x9e3779b1) >>> 0, 8)}-0000-4000-8000-${hex(n, 12)}`;
const DONE = Object.fromEntries(CLEAN_UPS.map((k) => [k, true]));
function workspace(acts: number, deals: number, flags: Row = DONE) {
  return {
    workspaces: [{ id: WS, name: 'Test', initialized_at: OLD, default_points: 5, partner_split: 30, clawback_days: 90, dial_settings: { start: '09:00', end: '19:00', days: [1], lines: 1 }, setup_flags: flags, legacy_state: {} }],
    members: [{ id: ME, workspace_id: WS, legacy_key: 'u1', name: 'Tester', color: '#000', active: true, user_id: 'login-1', extra: {} }],
    pipeline_stages: [{ id: 's1', workspace_id: WS, key: 'SUB', name: 'Submitted', kind: 'open', probability: 0.4, position: 1, extra: {} }, { id: 's2', workspace_id: WS, key: 'KIF', name: 'Killed in Finals', kind: 'lost', probability: 0, position: 2, extra: {} }],
    workflows: [{ id: 'w1', workspace_id: WS, key: 'stall', active: false, run_count: 0, last_run_at: null, extra: { pos: 0 } }],
    deals: Array.from({ length: deals }, (_, i) => ({ id: `deal-${i}`, workspace_id: WS, code: `D-${1001 + i}`, business: `Business ${i}`, product: 'MCA', amount: 1000, stage: 'SUB', owner_id: ME, contact_name: 'Ann Lee', contact_phone: '', contact_email: '', created_at: OLD, updated_at: OLD, extra: { pos: i } })),
    activities: Array.from({ length: acts }, (_, i): Row => ({ id: spread(i), workspace_id: WS, deal_id: `deal-${i % deals}`, lead_id: null, kind: 'Note', body: `note ${i}`, actor_id: ME, occurred_at: new Date(NOW - (i + 1) * 1000).toISOString(), created_at: OLD, code: `a${i}`, extra: {} })),
  } as Record<string, Row[]>;
}

// ---------- the real engine, run in memory with a minimal page ----------
function startEngine(boot: any) {
  const on: Record<string, any[]> = {}, listen = (t: string, f: any) => { (on[t] ||= []).push(f); }, els: Row = {}, downloads: string[] = [];
  const view = { writes: 0, set innerHTML(_v: string) { this.writes++; } };
  const el = (s: string) => (s === '#view' ? view : (els[s] ||= { textContent: '', hidden: true, innerHTML: '', style: {}, dataset: {}, addEventListener: listen, classList: { add() {}, remove() {} }, focus() {}, click() {}, remove() {} }));
  const w: any = {
    console, JSON, Math, Date, Blob, clearTimeout, clearInterval, setTimeout: (f: any, ms: number) => setTimeout(f, ms).unref(), setInterval: (f: any, ms: number) => setInterval(f, ms).unref(),
    Event: class { type: string; constructor(t: string) { this.type = t; } }, FormData: class { f: any; constructor(f: any) { this.f = f; } *[Symbol.iterator]() { yield* Object.entries(this.f.values); } },
    URL: { createObjectURL: () => 'blob:' }, fetch: async () => ({}), scrollY: 0, scrollTo() {}, matchMedia: () => ({ matches: false }), location: { pathname: '/' }, history: { replaceState() {}, pushState() {} },
    navigator: { clipboard: { writeText: async (t: string) => { downloads.push(t); } } }, addEventListener: listen, dispatchEvent: (e: any) => (on[e.type] || []).forEach((f) => f(e)),
    document: { addEventListener: listen, querySelector: el, querySelectorAll: () => [], createElement: () => el('new'), body: { appendChild() {} }, documentElement: { dataset: {} }, activeElement: { tagName: 'BODY' }, title: '' },
  };
  w.window = w; w.__CRM_BOOT = boot;
  vm.runInNewContext(ENGINE, w);
  const fire = (type: string, target: any) => (on[type] || []).forEach((f) => f({ target, preventDefault() {}, button: 0 }));
  return {
    w, crm: w.__CRM, view, downloads, toast: () => els['#toast']?.textContent as string,
    click(act: string, data: Row = {}) { const a = { dataset: { act, ...data }, closest: (s: string) => (s.includes('data-act') ? a : null), tagName: 'BUTTON' } as any; fire('click', a); },
    note(id: string, text: string) { fire('submit', { id: 'noteform', dataset: { id }, values: { type: 'Note', text }, reset() {} }); },
  };
}

// ---------- opens the CRM the way DataBoot does ----------
async function open(db: ReturnType<typeof fakeDb>, access: any = 'global_admin') {
  const ctx = { sb: db.sb, ws: WS, myMemberId: ME, role: 'owner' as const, access };
  const { S, maps, timeline } = await load(ctx), status: any[] = [];
  const sync = createSync(ctx, maps, (s: any) => status.push(s));
  sync.prime(S!);
  let e: ReturnType<typeof startEngine> | undefined;
  const tl = followTimeline(timeline, () => readTimeline(ctx), (rows: Row[]) => addTimeline(e?.crm.S ?? S!, maps, rows), () => { if (e) { e.crm.v++; e.w.dispatchEvent(new e.w.Event('crm:change')); } });
  e = startEngine({ S, floor: {}, persist: (x: any) => sync.persist(x), timeline: tl });
  return { S: S!, maps, ctx, sync, tl, e, status, saved: async () => { await until(() => !sync.busy()); assert.notEqual(status.at(-1)?.state, 'error', status.at(-1)?.message); } };
}
function hold() { let release!: () => void; const p = new Promise<void>((r) => { release = r; }); return { p, release }; }
const actWrites = (db: ReturnType<typeof fakeDb>) => db.writes.filter((w) => w.table === 'activities');
const stored = (db: ReturnType<typeof fakeDb>, text: string) => db.tables.activities.filter((r) => r.body === text).length;
const shown = (S: any, text: string) => S.deals.flatMap((d: any) => d.act).filter((a: any) => a.text === text).length;
/** Loaded entries are exactly as they were: none deleted, overwritten or copied. */
const untouched = (db: ReturnType<typeof fakeDb>, before: Row[]) => {
  assert.deepEqual(db.tables.activities.slice(0, before.length), before);
  assert.deepEqual(actWrites(db).filter((w) => w.op !== 'upsert'), []);
  assert.equal(new Set(db.tables.activities.map((r) => r.code)).size, db.tables.activities.length);
};

test('the CRM opens while activities are still loading, then all 23,000 arrive once and in order', async () => {
  const db = fakeDb(workspace(23000, 500)), g = hold(), before = structuredClone(db.tables.activities);
  db.gate.read = g.p;
  const { S, tl, saved } = await open(db);
  assert.equal(tl.state, 'loading');
  assert.equal(S.deals.length, 500);
  assert.ok(S.deals.every((d: any) => d.act.length === 0));
  g.release(); await tl.ready;
  assert.deepEqual(S.deals.flatMap((d: any) => d.act.map((a: any) => a.dbId)).sort(), before.map((r) => r.id).sort());
  for (const d of S.deals) for (let i = 1; i < d.act.length; i++) assert.ok(d.act[i - 1].t >= d.act[i].t, 'newest first');
  await saved();
  assert.deepEqual(actWrites(db), []);
  untouched(db, before);
  assert.ok(db.most() <= 8, `${db.most()} reads at once`);
});

test('4 tables at once is the setting', () => assert.equal(READS_AT_ONCE, 4));

test('a note saved before the timeline is read comes back with it, and is still one note', async () => {
  const db = fakeDb(workspace(3000, 5)), g = hold(), before = structuredClone(db.tables.activities);
  db.gate.read = g.p;
  const { S, tl, e, saved } = await open(db);
  e.note('D-1001', 'early'); e.note('D-1001', 'second');
  assert.equal(shown(S, 'early'), 1);
  await saved();
  assert.equal(stored(db, 'early'), 1);
  const mine = S.deals[0].act.find((a: any) => a.text === 'early'), key = entryKey(mine);
  g.release(); await tl.ready;
  assert.equal(S.deals[0].act.length, 602);
  assert.equal(S.deals[0].act.find((a: any) => a.text === 'early'), mine, 'the entry on screen stays the same object, so an open edit box stays open');
  assert.equal(entryKey(mine), key);
  assert.ok(mine.dbId);
  e.click('tab', { v: 'activity' }); e.note('D-1002', 'later'); await saved();
  for (const t of ['early', 'second', 'later']) { assert.equal(stored(db, t), 1, t); assert.equal(shown(S, t), 1, t); }
  untouched(db, before);
});

test('a note saved after the timeline was read, but before it arrives, is still one note', async () => {
  const db = fakeDb(workspace(50, 5)), before = structuredClone(db.tables.activities);
  const { S, maps, timeline } = await load({ sb: db.sb, ws: WS, myMemberId: ME, role: 'owner', access: 'global_admin' });
  const rows = await timeline;   // read: the note is not in here
  const sync = createSync({ sb: db.sb, ws: WS, myMemberId: ME, role: 'owner', access: 'global_admin' }, maps, () => {});
  sync.prime(S!);
  S!.deals[0].act.unshift({ t: Date.now(), type: 'Note', by: 'u1', text: 'between' });
  sync.persist(S!); await until(() => !sync.busy());
  addTimeline(S!, maps, rows);
  sync.persist(S!); await until(() => !sync.busy());
  assert.equal(stored(db, 'between'), 1); assert.equal(shown(S, 'between'), 1);
  assert.equal(S!.deals[0].act[0].text, 'between');
  untouched(db, before);
});

test('a note that is still being saved when the timeline arrives is one note', async () => {
  const db = fakeDb(workspace(50, 5)), read = hold(), write = hold(), before = structuredClone(db.tables.activities);
  db.gate.read = read.p; db.gate.write = write.p;
  const { S, tl, e, saved } = await open(db);
  e.note('D-1003', 'in flight');
  await sleep(600);   // the save has started and is waiting for the database
  read.release(); await tl.ready;
  assert.equal(shown(S, 'in flight'), 1);
  write.release(); await saved();
  e.note('D-1004', 'after'); await saved();
  assert.equal(stored(db, 'in flight'), 1); assert.equal(stored(db, 'after'), 1);
  untouched(db, before);
});

test('a note edited before the timeline arrives keeps its new text and is not added again', async () => {
  const db = fakeDb(workspace(50, 5)), g = hold();
  db.gate.read = g.p;
  const { S, tl, e, saved } = await open(db);
  e.note('D-1001', 'typo'); await saved();
  // what the Edit button does: the server finds the row by code, changes it and returns its id
  const d = S.deals[0], a = d.act[0], row = db.tables.activities.find((r) => r.code === activityCodes(d)[0])!;
  row.body = 'fixed'; a.text = 'fixed'; a.dbId = row.id;
  g.release(); await tl.ready;
  e.note('D-1002', 'x'); await saved();
  assert.equal(shown(S, 'fixed'), 1); assert.equal(stored(db, 'fixed'), 1); assert.equal(stored(db, 'typo'), 0);
});

test('if the timeline fails: an error, nothing is stalled, notes still save, and Retry brings it without copies', async () => {
  const db = fakeDb(workspace(3000, 5)), before = structuredClone(db.tables.activities);
  db.gate.fail = (n) => n === 1;   // one of the four parts
  const { S, maps, tl, e, saved } = await open(db);
  await until(() => tl.state === 'error');
  assert.match(tl.error, /activities: connection lost/);
  assert.ok(S.deals.every((d: any) => d.act.length === 0), 'never half a timeline');
  assert.equal(S.deals.filter(e.crm.h.stalled).length, 0);
  e.note('D-1001', 'while down'); await saved();
  tl.retry(); tl.retry();   // a double click starts one retry
  assert.equal(tl.state, 'loading');
  await tl.ready;
  assert.equal(S.deals.flatMap((d: any) => d.act).length, 3001);
  assert.equal(stored(db, 'while down'), 1); assert.equal(shown(S, 'while down'), 1);
  assert.ok(db.most() <= 8, `${db.most()} reads at once`);
  addTimeline(S, maps, db.tables.activities);
  assert.equal(S.deals.flatMap((d: any) => d.act).length, 3001, 'adding the same rows twice changes nothing');
  untouched(db, before);
});

test('until the timeline arrives: no stalled deals, no nudge tasks, no backup; afterwards everything works', async () => {
  const db = fakeDb(workspace(4, 4)), g = hold();
  db.tables.activities[3].occurred_at = OLD;   // only the last deal is really quiet
  db.gate.read = g.p;
  const { S, tl, e } = await open(db), stalled = () => S.deals.filter(e.crm.h.stalled).map((d: any) => d.id);
  const answer = (q: string) => { e.click('cop-q', { v: q }); return String(e.crm.ui.cop().hist.at(-1).a); };
  assert.deepEqual(stalled(), []);
  e.click('wf-run', { id: 'stall' });
  assert.match(e.toast(), /not loaded yet/);
  assert.equal(S.tasks.length, 0); assert.equal(S.runs.length, 0); assert.equal(S.workflows[0].runs, 0);
  assert.match(answer('stalled'), /not loaded yet/);
  e.click('copy-json'); e.click('export-json');
  assert.equal(e.downloads.length, 0); assert.equal(S.lastBackup, undefined);

  let changes = 0; e.w.addEventListener('crm:change', () => { changes++; });
  const drawn = e.view.writes;
  g.release(); await tl.ready; await sleep(0);
  assert.equal(changes, 1, 'the pages are told once');
  assert.equal(e.view.writes, drawn, 'the engine does not redraw the page, so typed text stays');

  assert.deepEqual(stalled(), ['D-1004']);
  assert.match(answer('stalled'), /1 stalled deals/);
  e.click('wf-run', { id: 'stall' });
  assert.equal(S.tasks.length, 1);
  e.click('copy-json');
  assert.equal(JSON.parse(e.downloads[0]).deals.flatMap((d: any) => d.act).length, 4);
});

test('roles without money access get their timeline from the team view', async () => {
  const db = fakeDb(workspace(50, 5)); db.tables.activities_team = db.tables.activities;
  const { S, tl } = await open(db, 'rep');
  await tl.ready;
  assert.equal(S.deals.flatMap((d: any) => d.act).length, 50);
  assert.ok(!db.reads.includes('activities'));
});

test('the list of one-time clean-ups is exactly the ones the engine runs at startup', () => {
  const start = ENGINE.indexOf('try{S=loadSaved()}'), end = ENGINE.indexOf('window.__CRM={', start);
  assert.ok(start > 0 && end > start);
  const inEngine = [...ENGINE.slice(start, end).matchAll(/if\(!S\.setupFlags\.(\w+)\)/g)].map((m) => m[1]);
  assert.deepEqual([...CLEAN_UPS].sort(), inEngine.sort());
});

test('the CRM waits only for unfinished clean-ups, never for other setup flags', () => {
  for (const k of CLEAN_UPS) assert.equal(cleanUpsWaiting({ setupFlags: { ...DONE, [k]: undefined } }), true, k);
  assert.equal(cleanUpsWaiting({}), true);
  // the live data: every clean-up is done; imported, products and team were never set
  assert.equal(cleanUpsWaiting({ setupFlags: { ...DONE, rules: true, cleared: true } }), false);
  for (const k of ['imported', 'products', 'team', 'rules', 'cleared']) {
    assert.ok(!CLEAN_UPS.includes(k), k);
    for (const v of [undefined, false, true]) assert.equal(cleanUpsWaiting({ setupFlags: { ...DONE, [k]: v } }), false, `${k}: ${v}`);
  }
});

test('startup really waits for clean-ups, and the engine script is preloaded but only run when the data is ready', () => {
  const src = readFileSync(new URL('../components/shell/DataBoot.tsx', import.meta.url), 'utf8');
  const wait = src.indexOf('if (cleanUpsWaiting(S)) await follow.ready;');
  assert.ok(wait > 0 && wait < src.lastIndexOf("setPhase('ready')"));
  assert.match(src, /preload\(ENGINE, \{ as: 'script' \}\)/);
  const gate = src.indexOf("{phase === 'ready' || phase === 'importing' ? ("), script = src.indexOf('src={ENGINE}');
  assert.ok(gate > 0 && script > gate && script < src.indexOf(') : null}', gate));
});
