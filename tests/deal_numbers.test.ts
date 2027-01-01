/* eslint-disable @typescript-eslint/no-explicit-any */
// A new deal or lead can never overwrite an existing one: if its number is taken it gets the next free number and keeps
// everything attached to it. The database is a fake in memory that several tabs share, with the real rules that matter here
// (one row per number, a rep neither sees nor changes other people's deals); the engine is the real crm-engine.js.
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
const { createAssets } = await import('../lib/crm/assets.ts');
const { CLEAN_UPS } = await import('../lib/crm/timeline.ts');
const ENGINE = readFileSync(new URL('../public/legacy/crm-engine.js', import.meta.url), 'utf8');

type Row = Record<string, any>;
const WS = 'ws-1', OLD = '2026-10-01T00:00:00.000Z';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const people: Row = { boss: { role: 'owner', access: 'global_admin' }, proc: { role: 'agent', access: 'processor' }, rep: { role: 'agent', access: 'rep' }, other: { role: 'agent', access: 'rep' } };

// ---------- one database, one client per person ----------
type Db = { tables: Record<string, Row[]>; writes: { table: string; op: string; rows: Row[] }[]; lookup: 'ok' | 'error' | 'empty'; lookups: number;
  before?: (table: string, op: string, rows: Row[]) => void; lose?: (table: string) => boolean };
function client(db: Db, who: string) {
  const sees = (table: string, r: Row) => !['deals', 'leads'].includes(table) || people[who].access !== 'rep' || r.owner_id === who;
  const from = (table: string) => {
    const q: Row = { op: 'select', tests: [] };
    const add = (f: (a: any, b: any) => boolean) => (col: string, v: any) => { q.tests.push((r: Row) => f(r[col], v)); return api; };
    const run = async () => {
      await new Promise((r) => setImmediate(r));
      const t = (db.tables[table] ||= []), hit = (r: Row) => q.tests.every((f: any) => f(r));
      if (q.op === 'select') {
        const rows = t.filter((r) => hit(r) && sees(table, r)).slice(q.start || 0, (q.start || 0) + Math.min(q.limit ?? 1000, 1000)).map((r) => structuredClone(r));
        return { data: q.single ? rows[0] : rows, error: null };
      }
      if (q.op === 'delete') { db.writes.push({ table, op: 'delete', rows: t.filter(hit) }); db.tables[table] = t.filter((r) => !hit(r)); return { data: null, error: null }; }
      if (q.op === 'update') {   // answers with the rows it changed; rows this person may not see are skipped
        const out = t.filter((r) => hit(r) && sees(table, r)); out.forEach((r) => Object.assign(r, structuredClone(q.rows[0])));
        db.writes.push({ table, op: 'update', rows: structuredClone(out) }); return { data: structuredClone(out), error: null };
      }
      db.before?.(table, q.op, q.rows);
      // one statement: every row is written, or none
      const keys: string[] = q.op === 'upsert' ? q.conflict.split(',') : ['workspace_id', 'code'], add1: Row[] = [], change: [Row, Row][] = [];
      for (const r of structuredClone(q.rows) as Row[]) {
        const old = [...t, ...add1].find((x) => keys.every((k) => x[k] === r[k]));
        if (old && q.ignore) continue;
        if (old && q.op === 'insert') return { data: null, error: { code: '23505', message: `duplicate key value violates unique constraint "${table}_workspace_id_code_key"` } };
        if (old && !sees(table, old)) return { data: null, error: { code: '42501', message: `new row violates row-level security policy (USING expression) for table "${table}"` } };
        if (!sees(table, r)) return { data: null, error: { code: '42501', message: `new row violates row-level security policy for table "${table}"` } };
        if (!old && r.id && t.some((x) => x.id === r.id)) return { data: null, error: { code: '23505', message: `duplicate key value violates unique constraint "${table}_pkey"` } };
        if (old) change.push([old, r]); else add1.push({ id: crypto.randomUUID(), created_at: new Date().toISOString(), ...r });
      }
      db.writes.push({ table, op: q.ignore ? 'add' : q.op, rows: structuredClone(q.rows) });
      t.push(...add1); for (const [old, r] of change) Object.assign(old, r);
      if (db.lose?.(table)) return { data: null, error: { message: 'Failed to fetch' } };   // saved, but the answer never arrived
      const out = [...add1, ...change.map(([o]) => o)].map((r) => structuredClone(r));
      return { data: q.single ? out[0] : out, error: null };
    };
    const api: any = {
      select: () => api, or: (f: string) => { q.tests.push(orFilter(f)); return api; }, eq: add((a, b) => a === b), gt: add((a, b) => a > b), gte: add((a, b) => a >= b), lt: add((a, b) => a < b), in: add((a, b) => b.includes(a)),
      order: () => api, limit: (n: number) => { q.limit = n; return api; }, range: (a: number, b: number) => { q.start = a; q.limit = b - a + 1; return api; }, single: () => { q.single = true; return api; },
      upsert: (rows: Row[], o: Row) => { Object.assign(q, { op: 'upsert', rows, conflict: o.onConflict, ignore: o.ignoreDuplicates }); return api; },
      insert: (rows: Row | Row[]) => { Object.assign(q, { op: 'insert', rows: [rows].flat() }); return api; },
      update: (r: Row) => { Object.assign(q, { op: 'update', rows: [r] }); return api; }, delete: () => { q.op = 'delete'; return api; },
      then: (ok: any, no: any) => run().then(ok, no),
    };
    return api;
  };
  const top = (table: string, p: string) => Math.max(0, ...(db.tables[table] || []).map((r) => (String(r.code).startsWith(p) ? +r.code.slice(2) : 0)));
  const rpc = async () => { db.lookups++; return db.lookup === 'ok' ? { data: { 'D-': top('deals', 'D-'), 'L-': top('leads', 'L-') }, error: null } : db.lookup === 'empty' ? { data: {}, error: null } : { data: null, error: { message: 'connection lost' } }; };
  const uploads: string[] = [];
  return { from, rpc, uploads, storage: { from: () => ({ upload: async (path: string) => { uploads.push(path); return { error: null }; } }) } } as any;
}
const dealRow = (code: string, business: string, owner = 'boss'): Row => ({ id: `row-${code}`, workspace_id: WS, code, business, industry: '', product: 'MCA', amount: 1000, stage: 'NEW', owner_id: owner, contact_name: 'Ann Lee', contact_title: '', contact_phone: '', contact_email: '', created_at: OLD, updated_at: OLD, extra: {} });
const leadRow = (code: string, business: string, owner = 'boss'): Row => ({ id: `row-${code}`, workspace_id: WS, code, name: business, business, phone: '', email: '', city: '', state: '', industry: '', product: 'MCA', amount: 0, use_of_funds: '', source: '', status: 'New', owner_id: owner, notes: '', created_at: OLD, updated_at: OLD, extra: {} });
function database(): Db {
  return { writes: [], lookup: 'ok', lookups: 0, tables: {
    workspaces: [{ id: WS, name: 'Test', initialized_at: OLD, default_points: 5, partner_split: 30, clawback_days: 90, dial_settings: { start: '09:00', end: '19:00', days: [1], lines: 1 }, setup_flags: Object.fromEntries(CLEAN_UPS.map((k: string) => [k, true])), legacy_state: {} }],
    members: Object.keys(people).map((k) => ({ id: k, workspace_id: WS, legacy_key: k, name: k, color: '#000', active: true, user_id: 'login-' + k, extra: {} })),
    pipeline_stages: [['NEW', 'New'], ['CON', 'Contacted'], ['SUB', 'Submitted']].map(([key, name], i) => ({ id: 's' + i, workspace_id: WS, key, name, kind: 'open', probability: 0.1, position: i + 1, extra: {} })),
    lenders: [{ id: 'lender-1', workspace_id: WS, code: 'LN1', name: 'Beacon', contact: '', email: '', phone: '', products: ['MCA'], excluded_industries: [], excluded_states: [], tiers: [], active: true, points: 5, extra: {} }],
    deals: [dealRow('D-1001', 'First')], leads: [leadRow('L-2101', 'First lead')], tasks: [], activities: [], audit_log: [], documents: [], submissions: [], offers: [],
  } };
}

// ---------- the real engine, run in memory with a minimal page ----------
function startEngine(boot: any, path: string) {
  const on: Record<string, any[]> = {}, els: Row = {}, sent: { url: string; body: any }[] = [];
  const el = (s: string): any => (els[s] ||= { name: s, own: {} as Row, textContent: '', hidden: true, innerHTML: '', style: {}, dataset: {}, files: [], addEventListener(t: string, f: any) { (this.own[t] ||= []).push(f); }, classList: { add() {}, remove() {}, toggle() {} }, focus() {}, click() {}, remove() {} });
  const listen = (t: string, f: any) => { (on[t] ||= []).push(f); }, location = { pathname: path }; let made = 0;
  const w: any = {
    console, JSON, Math, Date, Blob, clearTimeout, clearInterval, setTimeout: (f: any, ms: number) => setTimeout(f, ms).unref(), setInterval: (f: any, ms: number) => setInterval(f, ms).unref(),
    Event: class { type: string; constructor(t: string) { this.type = t; } }, HashChangeEvent: class { type: string; constructor(t: string) { this.type = t; } },
    FormData: class { f: any; constructor(f: any) { this.f = f; } *[Symbol.iterator]() { yield* Object.entries(this.f.values); } },
    URL: { createObjectURL: () => 'blob:', revokeObjectURL() {} }, scrollY: 0, scrollTo() {}, matchMedia: () => ({ matches: false }), location,
    fetch: async (url: string, o: any) => { sent.push({ url, body: JSON.parse(o.body) }); return { ok: true, json: async () => ({ code: 'F-1', commission: 50, renewal_date: '2027-01-01' }) }; },
    history: { replaceState: (_a: any, _b: any, p: string) => { location.pathname = p; }, pushState: (_a: any, _b: any, p: string) => { location.pathname = p; } },
    navigator: {}, addEventListener: listen, dispatchEvent: (e: any) => (on[e.type] || []).forEach((f) => f(e)),
    document: { addEventListener: listen, querySelector: el, querySelectorAll: () => [], createElement: () => el('new' + made++), body: { appendChild() {} }, documentElement: { dataset: {} }, activeElement: { tagName: 'BODY' }, title: '' },
  };
  w.window = w; w.__CRM_BOOT = boot;
  vm.runInNewContext(ENGINE, w);
  const fire = (type: string, target: any) => (on[type] || []).forEach((f) => f({ target, preventDefault() {}, button: 0 }));
  const form = (id: string, values: Row, dataset: Row = {}) => fire('submit', { id, dataset, values, reset() {} });
  const click = (act: string, data: Row = {}) => { const a = { dataset: { act, ...data }, closest: (s: string) => (s.includes('data-act') ? a : null), tagName: 'BUTTON' } as any; fire('click', a); };
  const deal = (business: string, owner: string) => ({ business, industry: 'Retail', product: 'MCA', amount: '5000', use: '', city: '', state: 'MA', cname: 'Bo Ray', ctitle: 'Owner', cphone: '', cemail: '', source: 'Website form', owner });
  return {
    w, crm: w.__CRM, sent, click, form, toast: () => els['#toast']?.textContent as string,
    newDeal(business: string, owner = 'boss') { click('new-deal'); form('mform', deal(business, owner)); return w.__CRM.S.deals.at(-1); },
    convert(id: string, business: string, owner = 'boss') { click('convert', { id }); form('mform', deal(business, owner)); return w.__CRM.S.deals.at(-1); },
    newLead(business: string, owner = 'boss') { click('new-lead'); form('mform', { business, name: business, phone: '', email: '', city: '', state: 'MA', product: 'MCA', amount: '0', source: 'Website form', status: 'New', owner, notes: 'lead note' }); return w.__CRM.S.leads.at(-1); },
    async csv(text: string) { const pick = Object.values(els).find((x: any) => x.accept === '.csv,text/csv') as any; pick.files = [{ name: 'leads.csv', text: async () => text }]; pick.own.change.forEach((f: any) => f()); await sleep(5); },
  };
}

// ---------- opens a tab the way DataBoot does ----------
async function open(db: Db, who = 'boss', path = '/deals') {
  const sb = client(db, who), ctx = { sb, ws: WS, myMemberId: who, ...people[who] } as any, status: any[] = [], moved: any[] = [];
  const { S, maps, timeline } = await load(ctx); addTimeline(S!, maps, await timeline);
  const floor = db.lookup === 'ok' ? (await sb.rpc()).data : { 'D-': 1001, 'L-': 2101 }; db.lookups = 0;
  const sync: any = createSync(ctx, maps, (s: any) => status.push(s), ((list: any[]) => moved.push(...list)) as never);
  sync.prime(S!);
  const e = startEngine({ S, floor, persist: (x: any) => sync.persist(x), now: sync.now, saved: sync.saved }, path);
  const settle = async () => { while (sync.busy()) await sleep(20); return status.at(-1); };
  await settle(); db.writes.length = 0;
  return { S: S!, sb, maps, sync, e, status, moved, settle, saved: async () => { const s = await settle(); assert.equal(s.state, 'saved', s.message); } };
}
const row = (db: Db, table: string, code: string) => db.tables[table].find((r) => r.code === code);
const names = (db: Db, table = 'deals') => Object.fromEntries(db.tables[table].map((r) => [r.code, r.business]));
/** Rows of every table that belong to this deal, by its database id. */
const attached = (db: Db, code: string) => Object.fromEntries(['tasks', 'documents', 'submissions', 'offers', 'activities'].map((t) => [t, db.tables[t].filter((r) => r.deal_id === row(db, 'deals', code)!.id).length]));

test('two tabs create a deal at the same time: both exist and the first is unchanged', async () => {
  const db = database(), a = await open(db), b = await open(db);
  a.e.newDeal('From tab A'); await a.saved();
  const first = structuredClone(row(db, 'deals', 'D-1002'));
  const d = b.e.newDeal('From tab B'); await b.saved();
  assert.deepEqual(names(db), { 'D-1001': 'First', 'D-1002': 'From tab A', 'D-1003': 'From tab B' });
  assert.deepEqual(row(db, 'deals', 'D-1002'), first);
  assert.equal(d.id, 'D-1003');
  assert.deepEqual(b.moved, [{ from: 'D-1002', to: 'D-1003' }]);
});

test('two tabs save at the very same moment', async () => {
  const db = database(), a = await open(db), b = await open(db), c = await open(db, 'proc');
  a.e.newDeal('A'); b.e.newDeal('B'); c.e.newDeal('C', 'proc');
  await Promise.all([a.saved(), b.saved(), c.saved()]);
  assert.deepEqual(Object.values(names(db)).sort(), ['A', 'B', 'C', 'First']);
  assert.equal(new Set(db.tables.deals.map((r) => r.code)).size, 4);
});

test('two tabs create a lead at the same time: both exist and the first is unchanged', async () => {
  const db = database(), a = await open(db), b = await open(db);
  a.e.newLead('Lead A'); await a.saved();
  const first = structuredClone(row(db, 'leads', 'L-2102'));
  b.e.newLead('Lead B'); await b.saved();
  assert.deepEqual(names(db, 'leads'), { 'L-2101': 'First lead', 'L-2102': 'Lead A', 'L-2103': 'Lead B' });
  assert.deepEqual(row(db, 'leads', 'L-2102'), first);
  assert.ok(db.tables.audit_log.some((r) => r.action === 'Lead L-2103 Lead B created'));
  assert.equal(db.tables.audit_log.filter((r) => r.action.includes('L-2102')).length, 1, 'history names the right lead');
});

test('a CSV of 600 leads where two numbers were taken meanwhile: nothing is overwritten and none is lost', async () => {
  const db = database(), a = await open(db);
  db.tables.leads.push(leadRow('L-2102', 'Website 1'), leadRow('L-2110', 'Website 2'));
  await a.e.csv('name,business\n' + Array.from({ length: 600 }, (_, i) => `P${i},Biz ${i}`).join('\n')); await a.saved();
  assert.equal(db.tables.leads.length, 603);
  assert.equal(new Set(db.tables.leads.map((r) => r.code)).size, 603);
  assert.equal(row(db, 'leads', 'L-2102')!.business, 'Website 1'); assert.equal(row(db, 'leads', 'L-2110')!.business, 'Website 2');
  assert.equal(new Set(db.tables.leads.map((r) => r.business)).size, 603);
});

test('Gmail or Jotform adds a deal while a tab is open: it stays, and the new deal gets the next number', async () => {
  const db = database(), a = await open(db);
  db.tables.deals.push(dealRow('D-1002', 'From Jotform'), dealRow('D-1003', 'From Gmail'));
  a.e.newDeal('By hand'); await a.saved();
  assert.deepEqual(names(db), { 'D-1001': 'First', 'D-1002': 'From Jotform', 'D-1003': 'From Gmail', 'D-1004': 'By hand' });
});

test('a rep collides with a deal they cannot see: next number, no error, and their other edits are saved', async () => {
  const db = database(); db.tables.deals.push(dealRow('D-1000', 'Mine', 'rep'));
  const a = await open(db, 'rep');
  assert.deepEqual(a.S.deals.map((d: any) => d.id), ['D-1000']);
  db.tables.deals.push(dealRow('D-1002', 'Hidden', 'other')); db.tables.leads.push(leadRow('L-2102', 'Hidden lead', 'other'));
  const hidden = structuredClone(row(db, 'deals', 'D-1002'));
  a.S.deals[0].amount = 777;
  a.e.newDeal('Rep deal', 'rep'); a.e.newLead('Rep lead', 'rep'); await a.saved();
  assert.deepEqual(names(db), { 'D-1001': 'First', 'D-1000': 'Mine', 'D-1002': 'Hidden', 'D-1003': 'Rep deal' });
  assert.equal(row(db, 'leads', 'L-2103')!.business, 'Rep lead');
  assert.equal(row(db, 'deals', 'D-1000')!.amount, 777);
  assert.deepEqual(row(db, 'deals', 'D-1002'), hidden);
});

test('the renumbered deal keeps its note, documents, task, lender line, offer, history and lead; the other deal gains nothing', async () => {
  const db = database(), a = await open(db);
  db.tables.deals.push(dealRow('D-1002', 'Someone else'));
  a.S.listFiles = [{ id: 'f1', name: 'list', recs: [] }]; a.S.voicemails.push({ id: 'v1', name: 'x', deal: 'D-1002', heard: true });
  const d = a.e.convert('L-2101', 'Converted');
  assert.equal(d.id, 'D-1002');
  a.e.form('noteform', { type: 'Note', text: 'remember me' }, { id: 'D-1002' });
  a.e.click('doc', { id: 'D-1002', k: 'dl' }); a.e.click('submit', { id: 'D-1002', l: 'LN1' });
  d.offers.push({ id: 'o1', lender: 'LN1', amount: 100, factor: 1.2, term: 6, status: 'Pending', date: Date.now() });
  a.S.tasks.push({ id: 't1', title: 'Call', deal: 'D-1002', due: '2026-12-31', owner: 'boss', done: false, created: Date.now() });
  a.S.calls.unshift({ t: Date.now(), kind: 'deal', id: 'D-1002', name: 'Bo', phone: '1', outcome: 'Connected', dur: 1, by: 'boss' });
  a.S.runs.unshift({ id: 'r1', wf: 'x', t: Date.now(), target: '', status: 'Success', detail: '', ctx: { d: 'D-1002' } });
  await a.saved();
  assert.equal(d.id, 'D-1003');
  assert.deepEqual(Object.values(attached(db, 'D-1002')), [0, 0, 0, 0, 0]);
  const mine = attached(db, 'D-1003');
  assert.equal(mine.tasks, 1); assert.ok(mine.documents >= 1); assert.equal(mine.submissions, 1); assert.equal(mine.offers, 1); assert.ok(mine.activities >= 3);
  const b = await open(db), x = b.S.deals.find((y: any) => y.id === 'D-1003');   // after opening the CRM again
  assert.equal(x.business, 'Converted'); assert.equal(x.docs.dl, true); assert.equal(x.subs.length, 1); assert.equal(x.offers.length, 1);
  assert.ok(x.act.some((y: any) => y.text === 'remember me')); assert.ok(x.act.some((y: any) => y.text === 'Deal created from lead L-2101'));
  assert.equal(b.S.tasks.find((t: any) => t.id === 't1').deal, 'D-1003');
  assert.equal(b.S.leads.find((l: any) => l.id === 'L-2101').deal, 'D-1003'); assert.equal(b.S.leads[0].status, 'Converted');
  assert.equal(b.S.calls[0].id, 'D-1003'); assert.equal(b.S.runs[0].ctx.d, 'D-1003'); assert.equal(b.S.voicemails[0].deal, 'D-1003');
  assert.ok(!db.tables.audit_log.some((r) => r.action.includes('D-1002')), 'history names the right deal');
  assert.ok(db.tables.audit_log.some((r) => r.action.startsWith('D-1003 Converted: ')));
  assert.equal(b.S.deals.find((y: any) => y.id === 'D-1002').act.length, 0);
  b.sync.persist(b.S); await b.settle(); assert.deepEqual(db.writes, [], 'nothing left to correct');
});

test('a new lead that is converted at once, with both numbers taken: the pair stays linked', async () => {
  const db = database(), a = await open(db);
  db.tables.deals.push(dealRow('D-1002', 'Other deal')); db.tables.leads.push(leadRow('L-2102', 'Other lead'));
  const l = a.e.newLead('Pair'); a.e.convert(l.id, 'Pair'); await a.saved();
  assert.equal(row(db, 'leads', 'L-2103')!.extra.deal, 'D-1003');
  assert.equal(row(db, 'deals', 'D-1003')!.business, 'Pair');
  assert.ok(db.writes.filter((w) => w.table === 'leads').every((w) => w.rows.every((r) => r.extra.deal !== 'D-1002')), 'never linked to the other deal, not even for a moment');
  assert.ok(db.tables.activities.some((r) => r.body === 'Deal created from lead L-2103'));
});

test('forms, buttons and uploads that still hold the old number reach the right deal', async () => {
  const db = database(), a = await open(db);
  db.tables.deals.push(dealRow('D-1002', 'Someone else')); db.tables.leads.push(leadRow('L-2102', 'Other lead'));
  const d = a.e.newDeal('Mine'), l = a.e.newLead('My lead');
  const file = createAssets(a.sb, WS, a.maps.deal, a.sync.saved).upload(new File(['x'], 'id.pdf'), { deal: 'D-1002', key: 'dl' });   // started before the first save
  a.e.click('new-task', { deal: 'D-1002' });   // a form left open while the number changes
  await a.saved(); await file;
  assert.equal(d.id, 'D-1003');
  assert.ok(a.sb.uploads[0].startsWith(`${WS}/${row(db, 'deals', 'D-1003')!.id}/`));
  a.e.form('mform', { title: 'Call Bo', deal: 'D-1002', due: '2026-12-31', owner: 'boss', status: 'Pending' });
  assert.equal(a.S.tasks.at(-1).deal, 'D-1003');
  a.e.form('noteform', { type: 'Note', text: 'late note' }, { id: 'D-1002' });
  a.e.click('edit-lead', { id: 'L-2102' }); a.e.form('mform', { ...l, status: 'Contacted' });
  await a.saved();
  assert.equal(db.tables.tasks[0].deal_id, row(db, 'deals', 'D-1003')!.id);
  assert.equal(db.tables.activities.find((r) => r.body === 'late note')!.deal_id, row(db, 'deals', 'D-1003')!.id);
  assert.equal(row(db, 'leads', 'L-2103')!.status, 'Contacted'); assert.equal(row(db, 'leads', 'L-2102')!.status, 'New');
  assert.equal(a.e.crm.h.deal('D-1002'), d, 'pages find it too');
  assert.equal(await a.sync.saved('D-1002'), 'D-1003');
});

test('Mark Funded waits for the first save and uses the final number', async () => {
  const db = database(), a = await open(db);
  db.tables.deals.push(dealRow('D-1002', 'Someone else'));
  const d = a.e.newDeal('Mine');
  a.e.click('fund', { id: 'D-1002' }); a.e.form('mform', { lender: 'LN1', amount: '1000', date: '2026-12-30', points: '5', psf: '', term: '6', unit: 'months', freq: 'daily', type: 'new', rep: '' });
  await a.settle(); for (let i = 0; i < 100 && !a.e.sent.length; i++) await sleep(20);
  assert.equal(d.id, 'D-1003');
  assert.equal(a.e.sent.find((x) => x.url === '/api/deals/fund')!.body.deal, 'D-1003');
});

test('the answer to a save is lost: the next save recognises the deal and makes no copy', async () => {
  const db = database(), a = await open(db); let n = 0;
  db.lose = (t) => t === 'deals' && n++ === 0;
  const d = a.e.newDeal('Once');
  assert.equal((await a.settle()).state, 'error');
  assert.equal(row(db, 'deals', 'D-1002')!.business, 'Once');
  d.amount = 9999; a.sync.persist(a.S); await a.saved();
  assert.deepEqual(names(db), { 'D-1001': 'First', 'D-1002': 'Once' });
  assert.equal(row(db, 'deals', 'D-1002')!.amount, 9999); assert.equal(d.id, 'D-1002');
});

test('the next numbers are taken too, again and again: it goes on until one is free', async () => {
  const db = database(), a = await open(db); let n = 0;
  db.before = (t, _op, rows) => { if (t === 'deals' && n < 5) { n++; for (const r of rows) if (!row(db, 'deals', r.code)) db.tables.deals.push(dealRow(r.code, `Race ${n}`)); } };
  a.e.newDeal('Patient'); await a.saved();
  assert.equal(row(db, 'deals', 'D-1007')!.business, 'Patient');
  for (let i = 1; i <= 5; i++) assert.equal(row(db, 'deals', `D-${1001 + i}`)!.business, `Race ${i}`);
  assert.deepEqual(a.moved, [{ from: 'D-1002', to: 'D-1007' }], 'told once, with the final number');
});

for (const [why, block] of [
  ['the number check fails', (db: Db) => { db.lookup = 'error'; db.tables.deals.push(dealRow('D-1002', 'Other')); }],
  ['the number check has no answer', (db: Db) => { db.lookup = 'empty'; db.tables.deals.push(dealRow('D-1002', 'Other')); }],
  ['all 20 tries fail', (db: Db) => { db.before = (t, _op, rows) => { if (t === 'deals') for (const r of rows) if (!row(db, 'deals', r.code)) db.tables.deals.push(dealRow(r.code, 'Other')); }; }],
] as [string, (db: Db) => void][]) test(`${why}: "Not saved", the deal stays on screen, nothing is written over and nothing links to the other deal`, async () => {
  const db = database(), a = await open(db); block(db);
  const d = a.e.newDeal('Waiting');
  a.S.tasks.push({ id: 't1', title: 'Call', deal: d.id, due: '2026-12-31', owner: 'boss', done: false, created: Date.now() });
  a.S.tasks.push({ id: 't2', title: 'Unrelated', deal: '', due: '2026-12-31', owner: 'boss', done: false, created: Date.now() });
  a.S.deals[0].amount = 4321;
  const s = await a.settle();
  assert.equal(s.state, 'error'); assert.match(s.message, /deals: /);
  assert.ok(db.lookups <= 20, `${db.lookups} tries`);
  assert.ok(a.S.deals.includes(d), 'still on screen'); assert.equal(d.business, 'Waiting');
  assert.ok(!db.tables.deals.some((r) => r.business === 'Waiting'));
  assert.ok(db.tables.deals.every((r) => r.code === 'D-1001' || r.business === 'Other'), 'nothing written over');
  assert.ok(db.writes.filter((w) => w.table === 'deals' && w.op !== 'add').every((w) => w.rows.every((r) => r.code === 'D-1001')));
  assert.deepEqual(db.tables.tasks.map((r) => r.code), ['t2'], 'its task waits, other work is saved');
  assert.equal(row(db, 'deals', 'D-1001')!.amount, 4321);
  assert.ok(!db.tables.audit_log.some((r) => /Waiting/.test(r.action)));
  await assert.rejects(a.sync.saved(d.id, 50), /not saved/);
  // when it works again, the next save finishes the job
  db.lookup = 'ok'; db.before = undefined; a.sync.persist(a.S); await a.saved();
  const mine = db.tables.deals.filter((r) => r.business === 'Waiting');
  assert.equal(mine.length, 1); assert.equal(mine[0].code, d.id);
  assert.equal(row(db, 'tasks', 't1')!.deal_id, mine[0].id);
});

test('editing an existing deal and lead updates the same rows; nothing is written without a change', async () => {
  const db = database(), a = await open(db), ids = [row(db, 'deals', 'D-1001')!.id, row(db, 'leads', 'L-2101')!.id];
  a.sync.persist(a.S); await a.saved();
  assert.equal(db.writes.length, 0);
  a.S.deals[0].business = 'First, renamed'; a.S.leads[0].notes = 'called'; a.sync.persist(a.S); await a.saved();
  assert.deepEqual(db.writes.map((w) => [w.table, w.op, w.rows.length]), [['leads', 'update', 1], ['deals', 'update', 1]]);
  assert.equal(row(db, 'deals', 'D-1001')!.business, 'First, renamed'); assert.equal(row(db, 'leads', 'L-2101')!.notes, 'called');
  assert.deepEqual([row(db, 'deals', 'D-1001')!.id, row(db, 'leads', 'L-2101')!.id], ids);
  assert.equal(db.lookups, 0);
});

test('a new deal is added once, and later edits update it', async () => {
  const db = database(), a = await open(db), d = a.e.newDeal('New one'); await a.saved();
  assert.deepEqual(db.writes.filter((w) => w.table === 'deals').map((w) => w.op), ['add']);
  d.amount = 1; a.sync.persist(a.S); await a.saved();
  assert.equal(db.tables.deals.length, 2); assert.equal(row(db, 'deals', 'D-1002')!.amount, 1);
  assert.deepEqual(a.moved, []);
});

test('renewals import: a taken number gives the next free one, other errors are reported, nothing is overwritten', async () => {
  const { addDeal } = await import('../lib/crm/numbers.ts');
  const db = database(), sb = client(db, 'boss');
  db.tables.deals.push(dealRow('D-1002', 'Taken'), dealRow('D-1003', 'Taken too'));
  const made: any = await addDeal(sb, WS, { business: 'Renewal', stage: 'NEW', owner_id: 'boss' }, 'id, code', 1001);
  assert.equal(made.code, 'D-1004'); assert.equal(made.business, 'Renewal');
  assert.deepEqual(names(db), { 'D-1001': 'First', 'D-1002': 'Taken', 'D-1003': 'Taken too', 'D-1004': 'Renewal' });
  assert.deepEqual(db.writes.map((w) => w.op), ['insert']);
  await assert.rejects(addDeal(client(db, 'rep'), WS, { business: 'x', owner_id: 'boss' }, 'id', 1004), /row-level security/);
  db.lookup = 'error'; await assert.rejects(addDeal(sb, WS, { business: 'x' }, 'id', 1001), /connection lost/);
  assert.equal(db.tables.deals.length, 4);
});

test('the page wires it up: notes, AI reading, lender emails and webhooks use the final number', () => {
  const src = (f: string) => readFileSync(root + f, 'utf8');
  const boot = src('components/shell/DataBoot.tsx');
  assert.match(boot, /now: sync\.now, saved: sync\.saved/);
  assert.match(boot, /createAssets\(sb, session\.workspaceId, maps\.deal, sync\.saved\)/);
  assert.match(src('components/crm/DealNotes.tsx'), /saved/); assert.match(src('components/crm/AiRead.tsx'), /saved/);
  assert.match(src('components/pages/DealPage.tsx'), /h\.deal\(id\)/);
});
