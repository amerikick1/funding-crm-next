/* eslint-disable @typescript-eslint/no-explicit-any */
// The fast Deals list (lib/crm/quick.ts) must draw exactly what the old system draws: the same lines, amounts, commission,
// order and totals, for every role, and it only reads. The database is a fake in memory; its deals_page answers in the shape of
// supabase/migrations/20270102000054_deals_page.sql. The other side is the real load() and the real crm-engine.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { orFilter } from './or_filter.ts';

const root = fileURLToPath(new URL('../', import.meta.url)), require = createRequire(import.meta.url), file = (p: string) => readFileSync(root + p, 'utf8');
const swc = require('next/dist/build/swc'); await swc.loadBindings();
registerHooks({
  resolve(s, c, next) {
    const base = s.startsWith('@/') ? root + s.slice(2) : '';
    for (const f of base ? [base, base + '.ts', base + '.tsx'] : []) if (existsSync(f) && statSync(f).isFile()) return next(pathToFileURL(f).href, c);
    // a line of the table needs neither links nor routes
    if (s === 'next/link') return { url: 'data:text/javascript,export default "a"', shortCircuit: true };
    if (s === 'next/navigation') return { url: 'data:text/javascript,export const useRouter=()=>({}),useSearchParams=()=>new URLSearchParams(),usePathname=()=>""', shortCircuit: true };
    return next(s, c);
  },
  load(url, c, next) {
    if (!url.endsWith('.tsx')) return next(url, c);
    const source = swc.transformSync(readFileSync(fileURLToPath(url), 'utf8'), { filename: url, jsc: { parser: { syntax: 'typescript', tsx: true }, target: 'es2022', transform: { react: { runtime: 'automatic' } } }, module: { type: 'es6' } }).code;
    return { format: 'module', source, shortCircuit: true };
  },
});
const C = await import('../lib/crm/calc.ts');
const { addTimeline, createSync, load } = await import('../lib/crm/sync.ts');
const { CLEAN_UPS } = await import('../lib/crm/timeline.ts');
const { crmOf, firstRows, firstRowsShown, readBasics, readDeals } = await import('../lib/crm/quick.ts');
const { DealRow } = await import('../components/pages/DealsPage.tsx' as string);
const { pager } = await import('../components/crm/Pager.tsx' as string);
const { createElement } = await import('react'), { renderToStaticMarkup } = await import('react-dom/server');

type Row = Record<string, any>;
const WS = 'ws-1', NOW = Date.now(), DAY = 864e5, ago = (ms: number) => new Date(NOW - ms).toISOString();
const clone = structuredClone, time = (v: any) => (v ? Date.parse(v) : 0);

// ---------- the fake database ----------
type Db = { tables: Record<string, Row[]>; calls: string[]; writes: string[]; access: string; fail?: string };
const money = (db: Db) => ['global_admin', 'accounting'].includes(db.access);
const team = (f: Row): Row => ({ ...f, points: null, commission: null, psf: null, commission_paid: false });
/** What deals_page answers. Its SQL is tested against the real access rules in a real Postgres (see the pull request). */
function dealsPage(db: Db, a: Row) {
  const t = db.tables, of = (name: string, id: string) => (t[name] || []).filter((r) => r.deal_id === id), key = (m: Row) => [m.id, m.legacy_key];
  const all = t.deals.map((d) => ({ d, last: Math.max(...[d.created_at, d.updated_at, ...of('submissions', d.id).map((s) => s.updated_at), ...of('offers', d.id).map((o) => o.updated_at), ...of('activities', d.id).map((x) => x.occurred_at)].map(time)) }));
  const day = (v: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(v));
  const found = all.filter(({ d }) => (a.p_stages ? a.p_stages.includes(d.stage) : d.stage !== 'ARC') && (!a.p_owner || (d.owner_id ? t.members.some((m) => m.id === d.owner_id && key(m).includes(a.p_owner)) : d.extra.owner === a.p_owner))
    && (!a.p_product || d.product === a.p_product) && (!a.p_search || [d.business, d.code, d.contact_name, d.industry, d.city].join(' ').toLowerCase().includes(a.p_search.toLowerCase()))
    && (!a.p_from || day(d.created_at) >= a.p_from) && (!a.p_to || day(d.created_at) <= a.p_to) && (!a.p_since || time(d.created_at) >= time(a.p_since)))
    .sort((x, y) => y.last - x.last || (x.d.extra.pos ?? 0) - (y.d.extra.pos ?? 0) || time(x.d.created_at) - time(y.d.created_at) || (x.d.id < y.d.id ? -1 : 1));
  const some = (rows: Row[]) => (rows.length ? rows : null);
  return { total: found.length, all: all.length, rows: found.slice(a.p_skip, a.p_skip + a.p_take).map(({ d, last }) => ({ last: new Date(last).toISOString(),
    deal: { ...d, extra: Object.fromEntries(Object.entries(d.extra).filter(([k]) => !['ai', 'aiHistory', 'sheetNotes', 'matches', 'docCheck', 'sheetFields'].includes(k))) },
    submissions: some(of('submissions', d.id).map(({ note: _n, ...s }) => ({ ...s, extra: { pos: s.extra.pos ?? null } }))), offers: some(of('offers', d.id)),
    fundings: some(of('fundings', d.id).map((f) => (money(db) ? f : team(f)))), documents: some(of('documents', d.id).map(({ extracted: _e, ...c }) => c)) })) };
}
function client(db: Db) {
  const from = (table: string) => {
    const q: Row = { tests: [], cols: '*' }, source = () => (table === 'fundings_team' ? db.tables.fundings.map(team) : table === 'activities_team' ? db.tables.activities : (db.tables[table] ||= []));
    const add = (f: (a: any, b: any) => boolean) => (col: string, v: any) => { q.tests.push((r: Row) => f(r[col], v)); return api; }, no = (op: string) => () => { db.writes.push(`${op} ${table}`); return api; };
    const run = async () => {
      db.calls.push(table); await new Promise((r) => setImmediate(r));
      if (db.fail === table) return { data: null, error: { message: 'connection lost' } };
      let rows = source().filter((r) => q.tests.every((f: any) => f(r))); if (q.order) rows = [...rows].sort((a, b) => (a[q.order] < b[q.order] ? -1 : 1));
      rows = clone(rows.slice(q.start || 0, (q.start || 0) + Math.min(q.limit ?? 1000, 1000)));
      if (q.cols !== '*') rows = rows.map((r) => Object.fromEntries(q.cols.split(',').map((c: string) => { const m = c.match(/^(\w+):(\w+)->(\w+)$/); if (!m) assert.ok(c in r, `${table}.${c}`); return m ? [m[1], r[m[2]]?.[m[3]] ?? null] : [c, r[c]]; })));
      return { data: q.single ? rows[0] : rows, error: null };
    };
    const api: any = { select: (c = '*') => { q.cols = c; return api; }, or: (f: string) => { q.tests.push(orFilter(f)); return api; }, eq: add((a, b) => a === b), gt: add((a, b) => a > b), gte: add((a, b) => a >= b), lt: add((a, b) => a < b), in: add((a, b) => b.includes(a)),
      order: (c: string) => { q.order ||= c; return api; }, limit: (n: number) => { q.limit = n; return api; }, range: (a: number, b: number) => { q.start = a; q.limit = b - a + 1; return api; }, single: () => { q.single = true; return api; },
      upsert: no('upsert'), insert: no('insert'), update: no('update'), delete: no('delete'), then: (ok: any, bad: any) => run().then(ok, bad) };
    return api;
  };
  const rpc = async (name: string, args: Row) => { db.calls.push(name); await new Promise((r) => setImmediate(r)); return db.fail === name ? { data: null, error: { message: 'Could not find the function public.deals_page' } } : { data: clone(dealsPage(db, args)), error: null }; };
  return { from, rpc } as any;
}

// ---------- data: every kind of line the list can show ----------
const id = (kind: string, n: number) => `${kind}${n.toString(16).padStart(7, '0')}-0000-4000-8000-000000000000`;
function database(access = 'global_admin', legacy: Row = {}): Db {
  const deals: Row[] = [], submissions: Row[] = [], offers: Row[] = [], fundings: Row[] = [], documents: Row[] = [], activities: Row[] = [];
  const deal = (more: Row = {}) => { const n = deals.length, d = { id: id('d', (n * 7919) % 1000), workspace_id: WS, code: `D-${1001 + n}`, business: `Biz ${n}`, industry: 'Retail', product: 'MCA', amount: 1000, use_of_funds: '', city: 'Miami', state: 'FL', source: '', source_raw: '', external_ref: '',
    stage: 'NEW', owner_id: 'boss', agent_name: '', contact_name: 'Ann Lee', contact_title: '', contact_phone: '', contact_email: '', monthly_revenue: null, avg_daily_balance: null, monthly_deposits: null, nsf_count: null, fico: null, tib_months: null, positions: null, financials_confirmed: false,
    created_at: ago((n + 1) * DAY), updated_at: ago((n + 1) * DAY), ...more, extra: { pos: n, ...(more.extra || {}) } }; deals.push(d); return d; };
  const line = (list: Row[], kind: string, d: Row, more: Row) => list.push({ id: id(kind, list.length), workspace_id: WS, deal_id: d.id, code: kind + list.length, created_at: d.created_at, updated_at: d.created_at, extra: { pos: list.length }, ...more });
  const offer = (d: Row, more: Row) => line(offers, 'b', d, { lender_id: 'l1', amount: 5000, factor: 1.3, term: 6, frequency: 'Daily', points: 8, status: 'Pending', offered_at: d.created_at, ...more });
  const fund = (d: Row, more: Row) => line(fundings, 'f', d, { lender_id: 'l1', offer_id: null, amount: 20000, points: 8, commission: 1600, psf: 99, commission_paid: false, funded_at: ago(5 * DAY), term_count: null, term_unit: null, payment_freq: null, funding_type: null, renewal_date: null, marked_by: null, marked_at: null, rep_id: null, rep_name: '', source: 'manual', ...more });
  const doc = (d: Row, k: string, more: Row = {}) => line(documents, 'c', d, { doc_key: k, received: false, file_name: null, storage_path: null, mime_type: null, size_bytes: null, extracted: null, ...more });
  const act = (d: Row, t: string, extra: Row = {}) => line(activities, 'a', d, { lead_id: null, kind: 'Note', body: 'x', actor_id: 'boss', occurred_at: t, extra });
  let d = deal({ stage: 'FND', extra: { tags: ['Renewal'], lastIn: { by: 'Gmail', what: 'email', at: ago(60e3) } } }); fund(d, { funded_at: ago(9 * DAY), commission: 900.5, lender_id: 'l2' }); fund(d, {});   // several fundings
  d = deal({ stage: 'FND', amount: 0 }); fund(d, { lender_id: null, commission: 1234.56, extra: { pos: 0, lender: 'Only a name' } });
  d = deal({ stage: 'OFR', amount: 0 }); offer(d, {}); offer(d, { amount: 9000, points: 3 });
  d = deal({ stage: 'ACC', product: 'Term Loan' }); offer(d, { status: 'Accepted', amount: 7000, points: 7.5 }); doc(d, 'dl', { received: true });
  deal({ amount: 0, city: '', state: '' });   // "Not given"
  d = deal({ product: 'Own list', stage: 'SUB' }); doc(d, 'bs4'); doc(d, 'app', { received: true });
  d = deal({ stage: 'REV', external_ref: 'JF-1' }); for (const k of ['bs1', 'bs2']) doc(d, k, { received: true, file_name: k + '.pdf', storage_path: 'p/' + k, mime_type: 'application/pdf', size_bytes: 9, extracted: { type: 'bank', signed: null } }); doc(d, 'bs5'); doc(d, 'bs12', { received: true }); doc(d, 'vc');
  deal({ owner_id: null }); deal({ owner_id: null, extra: { owner: 'u2' } }); deal({ owner_id: 'gone', external_ref: 'GS-7' });
  deal({ monthly_revenue: 60000, tib_months: 40, fico: 700, positions: 1, nsf_count: 0, external_ref: 'GM-1' }); deal({ monthly_revenue: 20000, tib_months: 14, positions: 3, product: 'Equipment Financing' });
  deal({ stage: 'ARC' }); deal({ stage: 'XXX', amount: 12345.67 }); deal({ business: 'Émile & <Söhne> 100%', extra: { ai: { big: 1 }, sheetNotes: 'secret' } });
  d = deal(); line(submissions, 'e', d, { lender_id: 'l1', status: 'Submitted', note: 'secret', sheet_row: null, submitted_at: d.created_at, updated_at: ago(30e3) });
  d = deal(); act(d, ago(3 * 3600e3), { funding: 'f1', before: {}, after: {} }); d = deal(); act(d, ago(12 * 60e3));
  d = deal(); offer(d, { updated_at: ago(2 * 3600e3), status: 'Declined' });
  d = deal({ product: 'Own list' }); for (const k of ['app', 'bs1', 'bs2', 'bs3']) doc(d, k, { received: true });
  for (let i = 0; i < 30; i++) deal({ updated_at: ago(40 * DAY), created_at: ago(41 * DAY + (i % 3) * 1000), stage: i % 2 ? 'NEW' : 'SUB', owner_id: i % 4 ? 'boss' : 'rep', extra: { pos: i % 5 - 2.5 } });   // many equal dates
  const stage = (key: string, kind: string, position: number, probability: number) => ({ workspace_id: WS, key, name: 'Stage ' + key, kind, probability, position, extra: {} });
  return { calls: [], writes: [], access, tables: {
    workspaces: [{ id: WS, name: 'Test', initialized_at: ago(0), default_points: 6, partner_split: 30, clawback_days: 90, dial_settings: { start: '09:00', end: '19:00', days: [1], lines: 1 }, setup_flags: Object.fromEntries(CLEAN_UPS.map((k: string) => [k, true])),
      legacy_state: { pdocs: { 'Own list': ['app', 'bs1', 'bs2', 'bs3'] }, extraProducts: ['Own list', 'MCA'], settingsRest: { defPoints: 99 }, ...legacy } }],
    members: [{ id: 'boss', legacy_key: 'u1', name: 'Mary Ann Boss', color: '#111' }, { id: 'rep', legacy_key: null, name: 'Rep', color: '#222' }, { id: 'gone', legacy_key: 'u9', name: 'Gone', color: '#333', active: false }]
      .map((m, i) => ({ workspace_id: WS, active: true, user_id: i ? null : 'login', access: 'rep', role: 'agent', created_at: ago(0), extra: { pos: -i }, ...m })),
    pipeline_stages: [stage('RDY', 'open', 3, 0.3), stage('NEW', 'open', 1, 0.125), stage('SUB', 'open', 4, 0.4), stage('REV', 'open', 5, 0.4), stage('OFR', 'open', 6, 0.6), stage('ACC', 'open', 7, 0.8), stage('FND', 'won', 8, 1), stage('NAP', 'lost', 9, 0), stage('ARC', 'lost', 10, 0)],
    lenders: [['l1', 'Beacon'], ['l2', 'Álamo']].map(([lid, name], i) => ({ id: lid, workspace_id: WS, code: 'LN' + i, name, contact: '', email: '', phone: '', products: ['MCA'], excluded_industries: [], excluded_states: [], tiers: [], active: true, points: 5, created_at: ago(0), extra: { pos: i } })),
    deals, submissions, offers, fundings, documents, activities, leads: [], tasks: [] } };
}

// ---------- both sides ----------
const ctx = (db: Db) => ({ sb: client(db), ws: WS, myMemberId: 'boss', role: 'owner' as const, access: db.access as any });
const engineCode = file('public/legacy/crm-engine.js');
/** The page as it was: everything loaded, the timeline added, and the helpers of the real old system. */
async function oldPage(db: Db) {
  const c = ctx(db), { S, maps, timeline } = await load(c) as any; addTimeline(S, maps, await timeline);
  const sync: any = createSync(c, maps, () => {}); sync.prime(S);
  const on: Record<string, any[]> = {}, els: Row = {}, listen = (t: string, f: any) => { (on[t] ||= []).push(f); };
  const el = (s: string): any => (els[s] ||= { textContent: '', hidden: true, innerHTML: '', style: {}, dataset: {}, files: [], addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} }, focus() {}, click() {}, remove() {} });
  const w: any = { console, JSON, Math, Date, Blob, Intl, clearTimeout, clearInterval, setTimeout: (f: any, ms: number) => setTimeout(f, ms).unref(), setInterval: (f: any, ms: number) => setInterval(f, ms).unref(), Event: class { type: string; constructor(t: string) { this.type = t; } }, FormData: class {},
    URL: { createObjectURL: () => 'blob:', revokeObjectURL() {} }, scrollY: 0, scrollTo() {}, matchMedia: () => ({ matches: false }), location: { pathname: '/' }, history: { replaceState() {}, pushState() {} }, navigator: {}, fetch: async () => ({ ok: true, json: async () => ({}) }),
    addEventListener: listen, dispatchEvent: (e: any) => (on[e.type] || []).forEach((f) => f(e)), document: { addEventListener: listen, querySelector: el, querySelectorAll: () => [], createElement: () => el('new'), body: { appendChild() {} }, documentElement: { dataset: {} }, activeElement: { tagName: 'BODY' }, title: '' } };
  w.window = w; w.__CRM_BOOT = { S, floor: {}, persist() {}, now: (x: string) => x, saved: async (x: string) => x }; w.__crmAssets = {};
  vm.runInNewContext(engineCode, w);
  const crm = w.__CRM, rows = (keep: (d: any) => boolean = () => true) => [...crm.S.deals].filter((d: any) => !C.isArchived(d) && keep(d)).sort((a: any, b: any) => crm.h.last(b) - crm.h.last(a));
  return { crm, rows };
}
const ask = (more: Row = {}) => ({ owner: '', stages: null, product: '', search: '', from: '', to: '', since: '', skip: 0, take: 20, ...more });
async function fastPage(db: Db, more: Row = {}) {
  const c = ctx(db), [base, a] = await Promise.all([readBasics(c), readDeals(c, ask(more))]);
  return { crm: crmOf(base.S), rows: base.toDeals(a.rows) as any[], total: a.total, all: a.all };
}
const html = (crm: any, rows: any[]) => rows.map((d, i) => renderToStaticMarkup(createElement('table', null, createElement('tbody', null, createElement(DealRow, { crm, d, i, tlReady: true })))));

test('every line looks exactly the same as in the old list, for people with and without commissions', async () => {
  for (const access of ['global_admin', 'accounting', 'admin', 'manager', 'rep', 'processor', 'viewer']) {
    const db = database(access), old = await oldPage(db), want = old.rows(); assert.ok(want.length > 40);
    for (let skip = 0; skip < want.length; skip += 20) {
      const f = await fastPage(db, { skip }); assert.equal(f.total, want.length); assert.equal(f.all, old.crm.S.deals.length);
      assert.deepEqual(html(f.crm, f.rows), html(old.crm, want.slice(skip, skip + 20)), `${access}, from ${skip}`);
    }
    const text = html(old.crm, want).join(''); for (const x of ['Only a name', 'Beacon', 'Álamo', 'Not given', '(offer)', '(funded)', 'Unassigned', 'complete', 'A-paper', 'No grade yet', 'just now', 'm ago', 'h ago', '↻ Gmail', 'Renewal', 'From Jotform']) assert.ok(text.includes(x), `the data has a line with ${x}`);
  }
});

test('the commission of a deal with several fundings is that of the newest one, as in the old list', async () => {
  const db = database(), f = await fastPage(db), d = f.rows.find((x) => x.fundings.length === 2)!;
  assert.equal(f.crm.h.money(f.crm.h.estComm(d)), '$1,600'); assert.equal(C.estComm(f.crm.S, d), 2500.5);
});

test('without the right to see commissions, no commission, points or PSF reaches the browser', async () => {
  const db = database('manager'), a = await readDeals(ctx(db), ask({ take: 100 }));
  for (const r of a.rows) for (const x of r.fundings || []) assert.deepEqual([x.commission, x.points, x.psf], [null, null, null]);
  assert.ok(!JSON.stringify(a).includes('secret'));
});

test('the filters give the same deals in the same order, with the same total', async () => {
  const db = database(), old = await oldPage(db), ny = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(ms)), today = C.startDay(NOW);
  const find = (q: string) => (d: any) => (d.business + ' ' + d.id + ' ' + d.contact.name + ' ' + d.industry + ' ' + d.city).toLowerCase().includes(q.toLowerCase()), from = ny(NOW - 9 * DAY), to = ny(NOW - 3 * DAY);
  const cases: [Row, (d: any) => boolean][] = [[{ owner: 'u1' }, (d) => d.owner === 'u1'], [{ owner: 'rep' }, (d) => d.owner === 'rep'], [{ owner: 'u2' }, (d) => d.owner === 'u2'], [{ stages: ['SUB', 'REV'] }, (d) => ['SUB', 'REV'].includes(d.stage)], [{ stages: [] }, () => false],
    [{ product: 'Own list' }, (d) => d.product === 'Own list'], ...['BIZ 1', '100%', '%', '_', 'émile', 'd-1002', 'ann lee retail', "'"].map((q): [Row, (d: any) => boolean] => [{ search: q }, find(q)]), [{ from, to }, (d) => ny(d.created) >= from && ny(d.created) <= to], [{ since: new Date(today).toISOString() }, (d) => d.created >= today]];
  for (const [q, keep] of cases) { const f = await fastPage(db, q), want = old.rows(keep); assert.deepEqual([f.total, f.rows.map((d) => d.id)], [want.length, want.slice(0, 20).map((d: any) => d.id)], JSON.stringify(q)); }
  const arc = await fastPage(db, { stages: ['ARC'] }); assert.deepEqual(arc.rows.map((d) => d.stage), ['ARC']);
});

test('the filter lists are the same: people, stages and products; "my" id too', async () => {
  const db = database(), old = await oldPage(db), f = await fastPage(db), names = (l: any[]) => [...l].map((x) => [x.id, x.name]);
  assert.deepEqual(names(f.crm.S.team), names(old.crm.S.team)); assert.deepEqual(names(f.crm.S.stages), names(old.crm.S.stages));
  assert.deepEqual([...f.crm.c.PRODUCTS], [...old.crm.c.PRODUCTS]); assert.equal(f.crm.S.settings.user, old.crm.S.settings.user); assert.equal(f.crm.S.settings.defPoints, 6);
});

test('every helper the Deals page and its parts ask for exists in the fast version, and says the same as the old system', async () => {
  const used = new Set(['components/pages/DealsPage.tsx', 'components/crm/ui.tsx'].flatMap((f) => { const code = file(f).replace(/export function TaskRow[\s\S]*?\n}\n/, ''), body = f.includes('DealsPage') ? code.replace(/if \(mode === 'board'\)[\s\S]*?if \(mode === 'funnel'\)[\s\S]*?\n  }\n/, '') : code; return [...body.matchAll(/\bh\.(\w+)/g)].map((m) => m[1]); }));
  const db = database(), old = await oldPage(db), f = await fastPage(db, { take: 100 }), byId = new Map(old.rows().map((d: any) => [d.id, d]));
  assert.ok(used.has('stalled') && used.size > 10); for (const k of used) assert.equal(typeof (f.crm.h as any)[k], 'function', k);
  for (const d of f.rows) for (const k of ['stalled', 'open', 'missing', 'need', 'last', 'estComm']) assert.deepEqual(JSON.stringify((f.crm.h as any)[k](d)), JSON.stringify(old.crm.h[k](byId.get(d.id))), `${d.id} ${k}`);
});

test('5 requests for the first page, 1 for the next, and nothing is ever written', async () => {
  const db = database(), c = ctx(db); await fastPage(db);
  assert.deepEqual([...db.calls].sort(), ['deals_page', 'lenders', 'members', 'pipeline_stages', 'workspaces']);
  db.calls.length = 0; await readDeals(c, ask({ skip: 20 })); assert.deepEqual(db.calls, ['deals_page']); assert.deepEqual(db.writes, []);
});

test('if a read fails, it says so, and the page goes on with the old system', async () => {
  const db = database(), c = ctx(db); db.fail = 'deals_page'; await assert.rejects(readDeals(c, ask()), /deals_page: Could not find the function/);
  for (const t of ['workspaces', 'members', 'lenders', 'pipeline_stages']) { db.fail = t; await assert.rejects(readBasics(c), /connection lost/); }
});

test('pages: 20 only where it is asked for, the bar also for 21 to 25 rows, and other lists as before', () => {
  const st = (p: number, size: number, n: number) => ({ st: { p, size, n }, set() {}, sizes: size === 20 ? [20, 25, 50, 100] : [25, 50, 100] }), rows = (n: number) => Array.from({ length: n }, (_, i) => i), show = (x: any) => (x ? renderToStaticMarkup(x) : '');
  assert.equal(pager(st(0, 20, -1), rows(20)).bar, null); assert.match(show(pager(st(0, 20, -1), rows(21)).bar), /Showing 1–20 of 21/);
  assert.equal(pager(st(0, 50, -1), rows(25)).bar, null); assert.ok(!show(pager(st(0, 50, -1), rows(60)).bar).includes('value="20"'));
  assert.deepEqual(pager(st(1, 20, 45), rows(45)).items, rows(45).slice(20, 40)); assert.deepEqual(pager(st(1, 20, 44), rows(45)).items, rows(20), 'another length: back to page 1, as before');
  const one = pager(st(1, 20, 45), rows(20), 46); assert.equal(one.items.length, 20); assert.match(show(one.bar), /Showing 21–40 of 46/);
});

test('the old system waits for the first rows, but never longer than the limit', async () => {
  let t = Date.now(); await firstRows(60); assert.ok(Date.now() - t >= 50);
  setTimeout(firstRowsShown, 10); t = Date.now(); await firstRows(5000); assert.ok(Date.now() - t < 1000);
});

test('the SQL file: it reads only, runs as the person who is logged in, and only its private helper does not', () => {
  const sql = file('supabase/migrations/20270102000054_deals_page.sql').replace(/--.*$/gm, ''), [helper, page] = [sql.indexOf('private.deals_order(ws uuid)'), sql.indexOf('function public.deals_page(ws uuid')];
  assert.ok(helper > 0 && page > helper); assert.match(sql.slice(helper, page), /stable security definer set search_path = ''/); assert.match(sql.slice(page), /stable security invoker set search_path = ''/);
  assert.ok(!/\b(insert|update|delete|drop|alter|truncate|policy|trigger)\b/i.test(sql)); assert.ok(!/security definer/.test(sql.slice(page)));
  assert.match(sql, /revoke all on function private\.deals_order\(uuid\) from public, anon;/); assert.match(sql, /revoke all on function public\.deals_page\([^)]*\) from public, anon;/);
  const check = file('supabase/READ_ONLY_check_deals_page.sql').replace(/--.*$/gm, ''); assert.match(check, /begin transaction read only;/); assert.ok(!/\b(insert|update|delete|drop|alter|create|truncate|grant)\b/i.test(check));
});
