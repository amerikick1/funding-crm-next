/* eslint-disable @typescript-eslint/no-explicit-any */
// Home, Tasks and Leads first show data straight from the database (useQuickPage in lib/crm/quick.ts). They must look exactly like
// the pages with the old system, for every role; they only read; and the switch to the old system keeps what the person was doing.
// The pages are the real ones drawn by React in a stand-in browser, the old system is the real load() and crm-engine.js, the database
// is a fake in memory with the access rules of each role. It answers like 20270102000055_home_tasks_leads.sql, which was compared
// with the same pages in a real Postgres (see the pull request).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { orFilter } from './or_filter.ts';
import { browser } from './stand_in_browser.ts';

const root = fileURLToPath(new URL('../', import.meta.url)), need = createRequire(import.meta.url), g = globalThis as any;
const js = (code: string) => ({ url: 'data:text/javascript,' + encodeURIComponent(code), shortCircuit: true });
const swc = need('next/dist/build/swc'); await swc.loadBindings();
registerHooks({
  resolve(s, c, next) {
    if (s === 'next/link') return js(`import { createElement } from 'react'; export default ({ href, ...p }) => createElement('a', { href, ...p });`);
    if (s === 'next/navigation') return js('const r = { push() {} }; export const useRouter = () => r;');
    if (s === '@/lib/supabase/client') return js('export const createClient = () => globalThis.__sb;');
    if (s === 'react' && c.parentURL?.startsWith('data:')) return next(pathToFileURL(need.resolve('react')).href, c);
    const base = s.startsWith('@/') ? root + s.slice(2) : s.startsWith('./') && c.parentURL?.startsWith('file:') && !c.parentURL.includes('node_modules') ? fileURLToPath(new URL(s, c.parentURL)) : '';
    for (const f of base ? [base, base + '.ts', base + '.tsx'] : []) if (existsSync(f) && statSync(f).isFile()) return next(pathToFileURL(f).href, c);
    return next(s, c);
  },
  load(url, c, next) {
    if (!url.endsWith('.tsx')) return next(url, c);
    const { code } = swc.transformSync(readFileSync(fileURLToPath(url), 'utf8'), { filename: url, jsc: { parser: { syntax: 'typescript', tsx: true }, target: 'es2022', transform: { react: { runtime: 'automatic' } } }, module: { type: 'es6' } });
    return { format: 'module', source: code, shortCircuit: true };
  },
});
const C = await import('../lib/crm/calc.ts');
const { addTimeline, createSync, knowPeople, load, newMaps, records } = await import('../lib/crm/sync.ts');
const { CLEAN_UPS, followTimeline } = await import('../lib/crm/timeline.ts');
const ENGINE = readFileSync(root + 'public/legacy/crm-engine.js', 'utf8');
const ROLES = ['global_admin', 'admin', 'manager', 'rep', 'processor', 'accounting', 'viewer'], MONEY = ['global_admin', 'accounting'];

type Row = Record<string, any>;
const uid = (kind: string, n: number) => `${kind.padEnd(4, '0')}${n.toString(16).padStart(4, '0')}-0000-4000-8000-${((n * 7919) % 65536).toString(16).padStart(12, '0')}`;
const WS = uid('aaa', 1), ME = uid('bbb', 1), BOSS = uid('bbb', 2), GONE = uid('bbb', 3), NOW = Date.now(), DAY = 864e5, HOUR = 3600e3, SECRET = 777123;
const ago = (ms: number) => new Date(NOW - ms).toISOString(), ymd = (days: number) => { const d = new Date(NOW + days * DAY); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => any, what: string, ms = 8000) => { for (const end = Date.now() + ms; !f(); await sleep(3)) if (Date.now() > end) assert.fail('waited too long for: ' + what); };

// ---------- data: every kind of deal, task and lead the pages can count or show ----------
type Db = { tables: Record<string, Row[]>; access: string; calls: string[]; bytes: number; writes: string[]; answers: string[]; down?: (table: string) => boolean };
function database(access = 'global_admin'): Db {
  const t: Record<string, Row[]> = { deals: [], submissions: [], offers: [], fundings: [], documents: [], activities: [], tasks: [], leads: [], lenders: [] }, kinds = Object.keys(t), OLD = ago(90 * DAY);
  const put = (kind: string, more: Row) => { const n = t[kind].length, r = { id: uid('c' + kinds.indexOf(kind).toString(16), n), workspace_id: WS, code: `${kind}${n}`, created_at: OLD, updated_at: OLD, ...more, extra: { pos: n, ...(more.extra || {}) } }; t[kind].push(r); return r; };
  const deal = (stage: string, more: Row = {}) => put('deals', { code: 'D-' + (1001 + t.deals.length), business: 'Biz ' + t.deals.length, industry: 'Retail', product: 'MCA', amount: 50000, use_of_funds: '', city: 'Miami', state: 'FL', source: '', source_raw: '', external_ref: '', stage, owner_id: t.deals.length % 3 ? ME : BOSS, agent_name: '',
    contact_name: 'Ann', contact_title: '', contact_phone: '', contact_email: '', monthly_revenue: null, avg_daily_balance: null, monthly_deposits: null, nsf_count: null, fico: null, tib_months: null, positions: null, financials_confirmed: false, ...more });
  const offer = (d: Row, more: Row = {}) => put('offers', { deal_id: d.id, lender_id: uid('c8', 0), amount: 5000, factor: 1.3, term: 6, frequency: 'Daily', points: 8, status: 'Pending', offered_at: OLD, ...more });
  const fund = (d: Row, more: Row = {}) => put('fundings', { deal_id: d.id, lender_id: uid('c8', 0), offer_id: null, amount: 20000.55, points: 10, commission: SECRET, psf: SECRET, commission_paid: true, funded_at: ago(60 * DAY), term_count: 6, term_unit: 'months', payment_freq: 'daily', funding_type: 'new', renewal_date: null, marked_by: null, marked_at: null, rep_id: BOSS, rep_name: '', source: 'manual', ...more });
  const doc = (d: Row, k: string, received = true) => put('documents', { deal_id: d.id, doc_key: k, received, file_name: null, storage_path: null, mime_type: null, size_bytes: null, extracted: null });
  put('lenders', { name: 'Beacon' }); put('lenders', { name: 'Álamo' });
  for (const l of t.lenders) Object.assign(l, { contact: '', email: '', phone: '', portal: '', products: ['MCA'], min_amount: null, max_amount: null, min_revenue: 0, min_fico: 0, min_tib: 0, min_positions: null, max_positions: 3, max_nsf: null, min_adb: null, min_deposits: null, excluded_industries: [], excluded_states: [], tiers: [], restricted: '', active: true, inactive_reason: '', notes: '', sheet_name: '', stage: 1, funding_days: 2, points: 5 });
  deal('NEW', { created_at: ago(1000), updated_at: ago(1000) }); deal('XXX', { amount: 12345.67 }); deal('ARC', { external_ref: 'GS-9' }); deal('NEW', { external_ref: 'GS-1', owner_id: null, extra: { owner: 'u9' } }); deal('NAP', { external_ref: 'GS-2', amount: 99.99 });
  let d = deal('OFR', { extra: { pos: 50 } }); offer(d); offer(d, { amount: 9000.1, points: 3 }); offer(d, { amount: 70000, status: 'Declined' });
  d = deal('OFR', { amount: 1234.5, extra: { offersUnlinked: [{ lender: 'Old name', amount: 30000, points: 5.5, status: 'Pending', pos: -1 }] } }); offer(d, { amount: 10000, points: 16.5 });
  d = deal('ACC', { product: 'Term Loan' }); offer(d, { amount: 4000, status: 'Accepted', points: 7.5 }); offer(d, { amount: 90000 }); doc(d, 'dl'); doc(d, 'app'); doc(d, 'tax', false);
  d = deal('ONA'); offer(d, { status: 'Revised', amount: 88000 }); deal('ONA', { amount: 0 });
  d = deal('DOC', { product: 'Own list' }); doc(d, 'app'); doc(d, 'bs1'); d = deal('DOC', { product: 'Own list', extra: { docsRest: { lease: true } } }); for (const k of ['app', 'bs1']) doc(d, k);
  deal('APP', { product: 'SBA Loan' }); deal('CON'); deal('RDY', { business: 'Émile & <Söhne>' }); deal('RDY', { product: 'Equipment Financing', updated_at: ago(HOUR) });
  d = deal('SUB'); put('submissions', { deal_id: d.id, lender_id: uid('c8', 0), status: 'Submitted', note: '', sheet_row: null, submitted_at: OLD, updated_at: ago(2 * DAY) });
  d = deal('SUB'); put('activities', { deal_id: d.id, lead_id: null, kind: 'Note', body: 'x', actor_id: BOSS, occurred_at: ago(DAY) });
  d = deal('FND'); fund(d, { funded_at: ago(1000), commission: 1600, renewal_date: ymd(3) }); fund(d, { funded_at: ago(300 * DAY), renewal_date: ymd(-40), commission: SECRET + 1 });
  d = deal('FND'); fund(d, { funded_at: ago(500), lender_id: null, extra: { lender: 'Only a name' }, renewal_date: ymd(0) }); d = deal('FND', { amount: 7000 }); offer(d, { amount: 6000, points: 9 });   // no funding: the old system makes one up
  for (const [days, extra] of [[-5, {}], [-90, {}], [20, {}], [20, {}], [80, {}], [200, {}], [-10, { nextCheckDate: ymd(9), nextCheckReason: 'Call in May' }], [-12, { nextCheckDate: ymd(-1), nextCheckReason: 'old' }]] as [number, Row][]) fund(deal('RNW'), { renewal_date: ymd(days), extra });
  const task = (more: Row) => put('tasks', { title: 'Task ' + t.tasks.length, deal_id: null, lead_id: null, due_date: ymd(1), owner_id: ME, done: false, done_at: null, created_by_workflow: null, ...more });
  for (let i = 0; i < 52; i++) task({ due_date: ymd((i * 5) % 13 - 6), owner_id: i % 4 ? ME : BOSS, deal_id: i % 2 ? t.deals[i % t.deals.length].id : null, done: i % 9 === 4, extra: { pos: i % 7, ...(i % 5 ? {} : { status: 'Started' }) } });
  task({ due_date: null, title: 'No date' }); task({ owner_id: null, extra: { owner: 'u9' } }); task({ extra: { deal: 'D-1020' } }); task({ extra: { deal: 'D-9999' } }); task({ done: true, extra: { status: 'Approved', deal: '' } });
  for (let i = 0; i < 64; i++) put('leads', { code: 'L-' + (2101 + i), name: 'Ann ' + i, business: 'Lead ' + i, phone: '555', email: '', city: 'Miami', state: 'FL', industry: '', product: i % 3 ? 'MCA' : null, amount: i * 1000.5, use_of_funds: '', source: 'Website', status: ['New', 'Contacted', 'Qualified', 'Converted'][i % 4], owner_id: i % 5 ? BOSS : ME, notes: 'long note', created_at: ago((i % 20) * DAY + 5 * HOUR), extra: { pos: -i, ...(i % 8 === 3 ? { deal: 'D-1001' } : {}) } });
  const stage = (key: string, kind: string, position: number, probability: number) => ({ workspace_id: WS, key, name: 'Stage ' + key, kind, probability, position, extra: {} });
  return { access, calls: [], bytes: 0, writes: [], answers: [], tables: { ...t,
    workspaces: [{ id: WS, name: 'Test CRM', initialized_at: OLD, default_points: 6, partner_split: 30, clawback_days: 90, dial_settings: { start: '09:00', end: '19:00', days: [1], lines: 1 }, setup_flags: Object.fromEntries(CLEAN_UPS.map((k: string) => [k, true])), legacy_state: { pdocs: { 'Own list': ['app', 'bs1', 'lease'] }, extraProducts: ['Own list'] } }],
    members: [{ id: ME, legacy_key: 'u1', name: 'Mary Ann', color: '#111', access }, { id: BOSS, legacy_key: null, name: 'Boss Person', color: '#222', access: 'global_admin' }, { id: GONE, legacy_key: 'u9', name: 'Gone', color: '#333', active: false, access: 'rep' }].map((m, i) => ({ workspace_id: WS, active: true, user_id: i < 2 ? uid('ddd', i) : null, role: ['global_admin', 'admin'].includes(m.access) ? 'owner' : 'agent', created_at: OLD, extra: { pos: i }, ...m })),
    pipeline_stages: [stage('NEW', 'open', 1, 0.1), stage('CON', 'open', 2, 0.1), stage('APP', 'open', 3, 0.2), stage('DOC', 'open', 4, 0.25), stage('RDY', 'open', 5, 0.3), stage('SUB', 'open', 6, 0.4), stage('OFR', 'open', 8, 0.6), stage('ACC', 'open', 9, 0.8), stage('FND', 'won', 10, 1), stage('RNW', 'won', 11, 1), stage('ONA', 'lost', 12, 0), stage('NAP', 'lost', 13, 0), stage('ARC', 'lost', 14, 0)] } };
}

// ---------- the fake database, as one person sees it ----------
function client(db: Db): any {
  const money = MONEY.includes(db.access), boss = ['global_admin', 'admin'].includes(db.access), deal = (id: string) => db.tables.deals.find((d) => d.id === id);
  const mayRead = (d?: Row) => !!d && (db.access === 'rep' ? d.owner_id === ME : db.access === 'accounting' ? ['FND', 'RNW'].includes(d.stage) || db.tables.fundings.some((f) => f.deal_id === d.id) : true);
  const rows = (table: string): Row[] => {
    const t = db.tables[table] || [];
    if (table === 'deals') return t.filter(mayRead);
    if (table === 'fundings' || table === 'activities') return money ? t.filter((r) => mayRead(deal(r.deal_id))) : [];
    if (table === 'fundings_team') return db.tables.fundings.filter((r) => mayRead(deal(r.deal_id))).map((f) => ({ ...f, points: null, commission: null, psf: null, commission_paid: false }));
    if (table === 'activities_team') return db.tables.activities.filter((r) => mayRead(deal(r.deal_id)));
    if (table === 'tasks') return t.filter((r) => boss || r.owner_id === ME || mayRead(deal(r.deal_id)));
    if (table === 'leads') return t.filter((r) => r.owner_id === ME || !['rep', 'accounting'].includes(db.access));
    return ['submissions', 'offers', 'documents'].includes(table) ? t.filter((r) => mayRead(deal(r.deal_id))) : t;
  };
  const say = async (what: string, make: () => any) => {
    db.calls.push(what); await sleep(0); if (db.down?.(what)) return { data: null, error: { message: 'connection lost' } };
    const data = structuredClone(make()), text = JSON.stringify(data); db.bytes += text.length; db.answers.push(text); return { data, error: null };
  };
  const from = (table: string) => {
    const q: Row = { tests: [], cols: '*', order: [] }, add = (f: (a: any, b: any) => boolean) => (col: string, v: any) => { q.tests.push((r: Row) => f(r[col], v)); return api; }, no = (op: string) => () => { db.writes.push(`${op} ${table}`); return api; };
    const run = () => say(table, () => {
      let out = rows(table).filter((r) => q.tests.every((f: any) => f(r)));
      out = [...out].sort((a, b) => { for (const [c, up] of q.order) if (a[c] !== b[c]) return (a[c] < b[c] ? -1 : 1) * (up ? 1 : -1); return 0; }).slice(q.start || 0, (q.start || 0) + Math.min(q.limit ?? 1000, 1000));
      if (q.cols !== '*') out = out.map((r) => Object.fromEntries(q.cols.split(',').map((c: string) => { const m = c.match(/^(\w+):(\w+)->(\w+)$/); if (!m) assert.ok(c in r, `${table}.${c}`); return m ? [m[1], r[m[2]]?.[m[3]] ?? null] : [c, r[c]]; })));
      return q.single ? out[0] : out;
    });
    const api: any = { select: (c = '*') => { q.cols = c; return api; }, or: (f: string) => { q.tests.push(orFilter(f)); return api; }, eq: add((a, b) => a === b), gt: add((a, b) => a > b), gte: add((a, b) => a >= b), lt: add((a, b) => a < b), in: add((a, b) => b.includes(a)),
      order: (c: string, o?: Row) => { q.order.push([c, o?.ascending !== false]); return api; }, limit: (n: number) => { q.limit = n; return api; }, range: (a: number, b: number) => { q.start = a; q.limit = b - a + 1; return api; }, single: () => { q.single = true; return api; },
      upsert: no('upsert'), insert: no('insert'), update: no('update'), delete: no('delete'), then: (ok: any, bad: any) => run().then(ok, bad) };
    return api;
  };
  // the three functions of the SQL file, worked out with the rules of calc.ts
  const answer = (name: string, a: Row) => {
    const maps = newMaps(); knowPeople(maps, db.tables.members, db.tables.lenders); for (const d of rows('deals')) { maps.deal.set(d.code, d.id); maps.dealCode.set(d.id, d.code); }
    const rec = records(maps), of = (t: string, id: string) => rows(t).filter((r) => r.deal_id === id), kind = (k: string) => db.tables.pipeline_stages.find((s) => s.key === k)?.kind ?? 'open', cut = (l: Row[]) => l.slice(a.p_skip ?? 0, (a.p_skip ?? 0) + a.p_take);
    if (name === 'leads_page') {
      const all = rows('leads').sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at) || rec.byPos(x, y)), counts: Row = {}; for (const l of all) counts[l.status] = (counts[l.status] || 0) + 1;
      return { all: all.length, counts, rows: cut(all.filter((l) => !a.p_status || l.status === a.p_status)).map(({ notes: _n, ...l }) => l) };
    }
    if (name === 'tasks_page') {
      const all = rows('tasks').sort(rec.byPos).map((row) => { const t = rec.toTask(row), d = rows('deals').find((x) => x.code === t.deal); return { row, t, d, due: t.due || '1900-01-01', closed: !!d && kind(d.stage) !== 'open' }; }).sort((x, y) => (x.t.due < y.t.due ? -1 : x.t.due > y.t.due ? 1 : 0));
      const is: Record<string, (x: any) => boolean> = { mine: (x) => !x.t.done && x.t.owner === 'u1', open: (x) => !x.t.done, overdue: (x) => !x.t.done && x.due < a.p_day, today: (x) => !x.t.done && x.due === a.p_day, upcoming: (x) => !x.t.done && x.due > a.p_day, done: (x) => x.t.done, closed: (x) => x.closed, late: (x) => !x.t.done && x.t.owner === 'u1' && x.due < a.p_day };
      const page = cut(all.filter(is[a.p_filter]));
      return { odd: false, counts: Object.fromEntries(Object.entries(is).map(([k, f]) => [k, all.filter(f).length])), rows: page.map((x) => x.row), deals: [...new Set(page.map((x) => x.d).filter(Boolean))].map((d: any) => ({ id: d.id, code: d.code, business: d.business })) };
    }
    const w = db.tables.workspaces[0], last = (r: Row) => Math.max(...[r.created_at, r.updated_at, ...of('submissions', r.id).map((x) => x.updated_at), ...of('offers', r.id).map((x) => x.updated_at), ...db.tables.activities.filter((x) => x.deal_id === r.id).map((x) => x.occurred_at)].map((x) => Date.parse(x)));
    const S: any = { pdocs: w.legacy_state.pdocs, stages: db.tables.pipeline_stages.map((s) => ({ id: s.key, type: s.kind, prob: s.probability })), settings: { defPoints: w.default_points } }, sum = (l: any[], f: (x: any) => number) => l.reduce((n, x) => n + f(x), 0), month = Date.parse(a.p_month);
    const ds = rows('deals').sort(rec.byPos).map((r) => { const d: any = rec.toDeal(r, of('documents', r.id), of('submissions', r.id), of('offers', r.id), of(money ? 'fundings' : 'fundings_team', r.id)); d.last = last(r); d.saved = d.fundings; if (d.stage === 'FND' && !d.funding) { d.funding = C.fundingFor(S, d); d.fundings = [d.funding]; } return d; }).filter((d: any) => !a.p_mine || d.owner === 'u1');
    const od = ds.filter((d: any) => C.isOpen(S, d)), com = (d: any) => (d.funding ? d.funding.commission : C.estComm(S, d)), best = (d: any) => { const live = d.offers.filter((o: any) => !['Declined', 'Revised'].includes(o.status)), yes = live.find((o: any) => o.status === 'Accepted'); return yes ? yes.amount : live.length ? Math.max(...live.map((o: any) => o.amount)) : d.amount; };
    const pipe = ds.filter((d: any) => ['OFR', 'ACC', 'ONA'].includes(d.stage)), ofr = od.filter((d: any) => d.stage === 'OFR'), gaps = od.filter((d: any) => C.sIdx(S, d.stage) >= C.sIdx(S, 'APP')).map((d: any) => C.missing(S, d).length).filter(Boolean), fm = C.fundingRowsOf(ds).filter((d: any) => d.funding.date >= month), stages: Row = {};
    for (const d of ds) if (String(d.ref).startsWith('GS-') || d.created >= month) { const m = (stages[d.stage] ||= { n: 0, v: 0 }); m.n++; m.v += d.amount; }
    return { open: od.length, new: ds.filter((d: any) => d.created >= Date.parse(a.p_today)).length, stalled: od.filter((d: any) => Date.now() - d.last > 3 * DAY).length, pipe: { n: pipe.length, v: sum(pipe, best) }, weighted: money ? sum(od, (d) => com(d) * C.stage(S, d.stage).prob) : null,
      offers: { n: ofr.length, first: ofr[0]?.id ?? null, commission: money ? sum(ofr, com) : null }, ready: od.filter((d: any) => d.stage === 'RDY').map((d: any) => d.business), missing: { n: gaps.length, items: sum(gaps, (x) => x) },
      funded: money ? { n: fm.length, merchants: C.merchantCount(fm), amount: sum(fm, (d) => d.funding.amount), commission: sum(fm, (d) => d.funding.commission) } : null, month: stages,
      renewals: ds.map((d: any) => ({ d, f: of('fundings', maps.deal.get(d.id)!).concat(money ? [] : of('fundings_team', maps.deal.get(d.id)!)).filter((f) => f.renewal_date).sort((x, y) => Date.parse(y.funded_at) - Date.parse(x.funded_at))[0] })).filter((x: any) => x.f)
        .map(({ d, f }: any) => ({ code: d.id, business: d.business, owner: d.owner, funding: { code: f.code, lender_id: f.lender_id, funded_at: f.funded_at, renewal_date: f.renewal_date, extra: { lender: f.extra.lender, nextCheckDate: f.extra.nextCheckDate, nextCheckReason: f.extra.nextCheckReason } } })) };
  };
  return { from, rpc: (name: string, a: Row) => say(name, () => answer(name, a)) };
}

// ---------- the page ----------
/** What is drawn: every element, attribute, text and filled-in box. Buttons that wait are compared apart. */
function drawn(el: any): string {
  if (el.nodeType !== 1) return el.nodeType === 3 ? el.data : '';
  const { setProperty: _s, ...all } = el.style, style = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== '')), attrs = Object.entries({ ...el.attrs, ...(Object.keys(style).length ? { style: JSON.stringify(style) } : {}), ...(['INPUT', 'SELECT'].includes(el.nodeName) ? { now: el.value } : {}) }).filter(([k]) => k !== 'disabled').sort(([a], [b]) => (a < b ? -1 : 1));
  return `\n<${el.nodeName.toLowerCase()}${attrs.map(([k, v]) => ` ${k}="${v}"`).join('')}>${el.kids.map(drawn).join('')}`;
}
const LOADING = 'Loading Allstate Fund Pros CRM…', { setMine } = await import('../lib/crm/store.ts');
async function page(db: Db, name: 'Home' | 'Tasks' | 'Leads') {
  const b = browser(), w = b.window, scrolls: number[] = [], sent: string[] = []; w.location.pathname = '/'; w.scrollTo = (_x: number, y: number) => { scrolls.push(y); w.scrollY = y; }; w.confirm = () => true;
  w.fetch = async (url: string, o: any) => { sent.push(`${o?.method || 'GET'} ${url}`); return { ok: true, json: async () => ({ total: 5, monthTotal: 1, withPsf: 1, fundings: 2 }) }; };
  for (const k of ['window', 'document', 'FormData', 'MutationObserver', 'sessionStorage', 'localStorage', 'fetch', 'location', 'history', 'confirm']) Object.defineProperty(g, k, { value: k === 'window' ? w : w[k], configurable: true, writable: true });
  g.__sb = client(db); setMine(false);
  const { createElement } = await import('react'), { createRoot } = await import('react-dom/client'), { SessionProvider } = await import('../components/auth/SessionProvider.tsx' as string);
  const Page = (await import(`../components/pages/${name}Page.tsx`))[name + 'Page'], role = ['global_admin', 'admin'].includes(db.access) ? 'owner' : 'agent', ctx: any = { sb: g.__sb, ws: WS, myMemberId: ME, role, access: db.access };
  const at = b.make(); b.body.appendChild(at); const r = createRoot(at as any); r.render(createElement(SessionProvider, { value: { memberId: ME, workspaceId: WS, access: db.access, role } } as any, createElement(Page)));
  const all = () => at.all().filter((x: any) => x.nodeType === 1) as any[], button = (t: RegExp) => all().find((x) => x.nodeName === 'BUTTON' && t.test(x.textContent));
  const settled = async () => { await sleep(1); await until(() => !/aria-busy/.test(drawn(at)) && !/PSF 2026…/.test(at.textContent), 'the answer'); };
  const p = { b, w, at, all, button, scrolls, sent, settled, sync: null as any, text: () => at.textContent as string, close: () => r.unmount(), html: () => drawn(at).replace(/\n<span class="mute" role="status">Getting ready…/g, ''),
    click: async (x: any) => { assert.ok(x && !('disabled' in x.attrs), 'a button that works'); b.fire(x, 'click'); await settled(); },
    fast: async () => { await until(() => /Getting ready…/.test(at.textContent), 'the page'); await settled(); },
    /** The old system arrives, the way DataBoot does it. `hold`: its timeline comes later, with the function this returns. */
    async old(hold = false) {
      const { S, maps, timeline } = await load(ctx) as any, sync: any = createSync(ctx, maps, () => {}), rows = await timeline; let go!: () => void;
      sync.prime(S); const changed = () => { if (w.__CRM) { w.__CRM.v++; w.dispatchEvent(new w.Event('crm:change')); } }, follow = followTimeline(hold ? new Promise<any>((ok) => { go = () => ok(rows); }) : Promise.resolve(rows), async () => rows, (x) => addTimeline(w.__CRM?.S ?? S, maps, x), changed);
      if (!hold) await follow.ready;
      w.__CRM_BOOT = { S, floor: {}, persist: () => {}, timeline: follow, now: (x: string) => x, saved: async (x: string) => x, refresh: () => null }; vm.runInNewContext(ENGINE, w); p.sync = sync;
      await until(() => !/Getting ready…|Loading Allstate/.test(at.textContent), 'the old system'); await settled();
      return async () => { go(); await follow.ready; await sleep(5); };
    } };
  return p;
}
/** Goes through every filter and every page, and returns what each looks like. */
async function walk(p: any) {
  const out: string[] = [], chips = p.all().filter((x: any) => x.attrs.class?.startsWith('chip')).length;
  for (let i = 0; i < chips; i++) { await p.click(p.all().filter((x: any) => x.attrs.class?.startsWith('chip'))[i]); for (;;) { out.push(p.html()); const next = p.button(/^Next ›$/); if (!next || 'disabled' in next.attrs) break; await p.click(next); } const first = p.button(/^«$/); if (first && !('disabled' in first.attrs)) await p.click(first); }
  return out;
}
const RENEWALS = [/^Today · /, /^This week/, /^Next 3 months/, /^All upcoming/, /^Past due/, /^Pending/, /^This month/];
async function walkHome(p: any) {
  const out: string[] = [];
  for (const scope of [/^My view/, /^Owner view/]) { await p.click(p.button(scope)); for (const t of RENEWALS) { await p.click(p.button(t)); out.push(p.html()); } await p.click(p.button(/Oldest first/)); out.push(p.html()); await p.click(p.button(/Newest first/)); }
  return out;
}

// =====================================================================================
for (const name of ['Tasks', 'Leads', 'Home'] as const) test(`${name}: the same rows, order, counts and totals as with the old system, for every role`, async () => {
  const seen = name === 'Home' ? walkHome : walk; let long = 0;
  for (const access of ROLES) {
    const db = database(access), p = await page(db, name); await p.fast(); const fast = await seen(p); await p.old(); const old = await seen(p);
    assert.equal(fast.length, old.length, access); fast.forEach((x, i) => assert.equal(x, old[i], `${access}, view ${i}`)); long = Math.max(long, fast.length); assert.deepEqual(db.writes, []); p.close();
  }
  assert.ok(long >= (name === 'Tasks' ? 12 : name === 'Leads' ? 7 : 16), String(long));
});

test('the numbers of Home that are easy to check by hand', async () => {
  const p = await page(database(), 'Home'); await p.fast(); const t = p.text();
  assert.match(t, /2 deals with offers on the table, about \$2,050 in commission/); assert.match(t, /2 complete files ready for lender matching: Émile & <Söhne>, Biz 15\./); assert.match(t, /Funded this month\$46\.0k3 fundings, 3 merchants/); assert.match(t, /Pipeline value\$[\d.]+k5 approved deals/); p.close();
});

test('without the right to see commissions, none reaches the browser', async () => {
  for (const access of ROLES) { const db = database(access); for (const name of ['Home', 'Tasks', 'Leads'] as const) { const p = await page(db, name); await p.fast(); if (name === 'Home') assert.equal(/in commission|Commission this month/.test(p.text()), MONEY.includes(access), access); p.close(); }
    const home = db.answers.filter((x) => x.includes('"weighted"')); assert.equal(home.length, 1); if (MONEY.includes(access)) assert.match(home[0], /"funded":\{/); else { assert.match(home[0], /"weighted":null/); assert.match(home[0], /"funded":null/); assert.match(home[0], /"commission":null/); assert.ok(!db.answers.join().includes(String(SECRET)), access); } }
});

test('opening a page writes nothing and takes few requests; one more page is one request', async (t) => {
  for (const [name, want] of [['Home', ['home_page', 'leads_page', 'tasks_page']], ['Tasks', ['tasks_page']], ['Leads', ['leads_page']]] as const) {
    const db = database(), p = await page(db, name); await p.fast(); assert.deepEqual([...db.calls].sort(), [...want, 'lenders', 'members', 'pipeline_stages', 'workspaces'].sort()); assert.deepEqual([db.writes, p.sent.filter((x) => !x.startsWith('GET'))], [[], []]);
    t.diagnostic(`${name}: ${db.calls.length} requests, ${(db.bytes / 1024).toFixed(1)} KB`); if (name !== 'Home') { db.calls.length = 0; await p.click(p.button(/^Next ›$/)); assert.deepEqual(db.calls, [...want]); } p.close();
  }
});

test('a failed read, or the SQL file not run yet: the page waits for the old system and works as before', async () => {
  for (const [name, bad] of [['Home', 'home_page'], ['Home', 'tasks_page'], ['Tasks', 'tasks_page'], ['Leads', 'leads_page'], ['Leads', 'members']] as const) {
    const db = database('admin'); db.down = (x) => x === bad; const p = await page(db, name); await until(() => db.calls.includes(bad), bad); await sleep(20); assert.equal(p.text(), LOADING); db.down = undefined; await p.old(); assert.match(p.text(), name === 'Home' ? /Daily briefing/ : name === 'Tasks' ? /Task \d/ : /Lead \d/); p.close();
  }
});

test('what saves waits and says so; the switch keeps the page, filter, place and typed text; then it works', async () => {
  for (const name of ['Tasks', 'Leads'] as const) {
    const db = database(), p = await page(db, name); await p.fast(); await p.click(p.button(name === 'Tasks' ? /^All open/ : /^All ·/)); await p.click(p.button(/^Next ›$/)); const waits = () => p.all().filter((x: any) => /^check/.test(x.attrs.class || '') || x.attrs['data-act'] || x.nodeName === 'SELECT' && x.attrs['aria-label'] !== 'Rows per page' || /^Delete/.test(x.attrs['aria-label'] || ''));
    assert.ok(waits().length > 40 && waits().every((x: any) => 'disabled' in x.attrs)); const was = p.html(), row = waits()[5]; p.w.scrollY = 740; p.scrolls.length = 0; await p.old(true);
    assert.equal(p.html(), was); assert.equal(waits()[5], row, 'the same element'); assert.deepEqual([p.w.scrollY, p.scrolls], [740, []]); assert.ok(waits().every((x: any) => !('disabled' in x.attrs)));
    const list = () => p.w.__CRM.S[name.toLowerCase()].length, n = list(); await p.click(p.all().find((x: any) => x.attrs['aria-label'] === 'Select')); assert.match(p.text(), /Delete selected \(1\)/); await p.click(p.button(/^Delete selected/)); assert.equal(list(), n - 1); p.close();
  }
  const p = await page(database(), 'Home'); await p.fast(); await p.click(p.button(/^Past due/)); await p.click(p.button(/^Snooze$/)); const box = p.all().find((x: any) => x.attrs.placeholder?.startsWith('Reason')); box.focus(); box.typed = 'Call in Ma'; p.b.fire(box, 'input');
  for (const x of [p.button(/^\+ Add$/), p.button(/^Snooze$/), ...p.all().filter((y: any) => /^check/.test(y.attrs.class || '') || y.attrs['aria-label'] === 'Delete task')]) assert.ok('disabled' in x.attrs, x.textContent);
  const was = p.html(), timeline = await p.old(true); assert.equal(p.html(), was, 'also before its timeline is here'); await timeline(); assert.equal(p.html(), was); assert.equal(p.all().find((x: any) => x.attrs.placeholder?.startsWith('Reason')), box); assert.equal(box.value, 'Call in Ma'); assert.equal(p.b.doc.activeElement, box); assert.ok(!('disabled' in p.button(/^\+ Add$/).attrs)); p.close();
});

test('the SQL file only reads and runs as the person who is logged in, except its private helper', () => {
  const sql = readFileSync(root + 'supabase/migrations/20270102000055_home_tasks_leads.sql', 'utf8').replace(/--.*$/gm, ''); assert.ok(!/\b(insert|update|delete|drop|alter|truncate|policy|trigger)\b/i.test(sql)); assert.equal(sql.match(/security definer/g)!.length, 1); assert.match(sql, /function private\.home_deals[^$]*stable security definer set search_path = ''/);
  for (const f of ['home_page', 'tasks_page', 'leads_page']) { assert.match(sql, new RegExp(`function public\\.${f}\\([^$]*stable security invoker set search_path = ''`)); assert.match(sql, new RegExp(`revoke all on function [^;]*public\\.${f}\\([^;]* from public, anon;`)); }
  const check = readFileSync(root + 'supabase/READ_ONLY_check_home_tasks_leads.sql', 'utf8').replace(/--.*$/gm, ''); assert.match(check, /begin transaction read only;/); assert.ok(!/\b(insert|update|delete|drop|alter|create|truncate|grant)\b/i.test(check));
});
