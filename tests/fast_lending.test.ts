/* eslint-disable @typescript-eslint/no-explicit-any */
// The fast Submissions, Offers, Lenders and Lender fit pages (lib/crm/quickLending.ts) must look exactly as with the old system, for every
// role; commission stays hidden; they only read. The pages are the real ones, drawn by React in a stand-in browser; the old system is the
// real load() and crm-engine.js; the database is a fake in memory with the access rules of each role. Its four functions answer like
// supabase/migrations/20270102000056_fast_lending.sql.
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
    if (s === 'next/navigation') return js('export const useSearchParams = () => new URLSearchParams(globalThis.__query), useRouter = () => ({}), usePathname = () => "";');
    if (s === '@/lib/supabase/client') return js('export const createClient = () => globalThis.__sb;');
    if (s === 'react' && c.parentURL?.startsWith('data:')) return next(pathToFileURL(need.resolve('react')).href, c);
    const base = s.startsWith('@/') ? root + s.slice(2) : s.startsWith('./') && c.parentURL?.startsWith('file:') && !c.parentURL.includes('node_modules') ? fileURLToPath(new URL(s, c.parentURL)) : '';
    for (const f of base ? [base, base + '.ts', base + '.tsx'] : []) if (existsSync(f) && statSync(f).isFile()) return next(pathToFileURL(f).href, c);
    return next(s, c);
  },
  load(url, c, next) {
    if (!url.endsWith('.tsx')) return next(url, c);
    const { code } = swc.transformSync(readFileSync(fileURLToPath(url), 'utf8'), { jsc: { parser: { syntax: 'typescript', tsx: true }, target: 'es2022', transform: { react: { runtime: 'automatic' } } }, module: { type: 'es6' } });
    return { format: 'module', source: code, shortCircuit: true };
  },
});
const { createSync, load } = await import('../lib/crm/sync.ts');
const { CLEAN_UPS } = await import('../lib/crm/timeline.ts');
const { isFastPage } = await import('../lib/crm/quick.ts');
const ENGINE = readFileSync(root + 'public/legacy/crm-engine.js', 'utf8');
const ROLES = ['global_admin', 'admin', 'manager', 'rep', 'processor', 'accounting', 'viewer'], MONEY = ['global_admin', 'accounting'];
const PAGES: Record<string, [string, string]> = { submissions: ['SubmissionsPage', ''], offers: ['OffersPage', ''], lenders: ['LendersPage', ''], fit: ['LenderFitPage', ''], 'fit of one deal': ['LenderFitPage', 'deal=D-1003'] };

type Row = Record<string, any>;
const u = (kind: number, n: number) => `${(n * 2654435761 % 4294967296).toString(16).padStart(8, '0')}-0000-4000-8000-${kind.toString(16).padStart(4, '0')}${n.toString(16).padStart(8, '0')}`;
const WS = u(1, 1), ME = u(2, 1), BOSS = u(2, 2), NOW = Date.now(), DAY = 864e5, ago = (ms: number) => new Date(NOW - ms).toISOString(), OLD = ago(90 * DAY);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => any, what: string, ms = 5000) => { for (const end = Date.now() + ms; !f(); await sleep(3)) if (Date.now() > end) assert.fail('waited too long for: ' + what); };
const SECRET = 77.125;   // the points and the PSF of every funding

// ---------- the fake database, as one person sees it ----------
type Db = { tables: Record<string, Row[]>; access: string; calls: string[]; bytes: number; writes: string[]; answers: string[]; down?: (what: string) => boolean };
function visible(db: Db, table: string): Row[] {
  const money = MONEY.includes(db.access), deal = new Map(db.tables.deals.map((d) => [d.id, d])), t = db.tables[table] || [];
  const may = (d?: Row) => !!d && (db.access === 'rep' ? d.owner_id === ME : db.access === 'accounting' ? ['FND', 'RNW'].includes(d.stage) || db.tables.fundings.some((f) => f.deal_id === d.id) : true);
  if (table === 'deals') return t.filter(may);
  if (table === 'fundings' || table === 'activities') return money ? t.filter((r) => may(deal.get(r.deal_id))) : [];
  if (table === 'fundings_team') return db.tables.fundings.filter((r) => may(deal.get(r.deal_id))).map((f) => ({ ...f, points: null, commission: null, psf: null, commission_paid: false }));
  return ['submissions', 'offers', 'documents'].includes(table) ? t.filter((r) => may(deal.get(r.deal_id))) : t;
}
/** What the four database functions answer. The SQL itself is compared with the old system in a real Postgres (see the pull request). */
async function answer(db: Db, name: string, a: Row): Promise<any> {
  const of = (t: string) => visible(db, t), ms = (v: any) => (v ? Date.parse(v) : 0), pos = (r: Row) => r.extra?.pos ?? 0, place = (x: Row, y: Row) => pos(x) - pos(y) || ms(x.created_at) - ms(y.created_at) || (x.id < y.id ? -1 : 1);
  const ny = (t: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(t)), money = MONEY.includes(db.access), code = new Map(db.tables.lenders.map((l) => [l.id, l.code]));
  const deals = of('deals').sort(place), group = (rows: Row[]) => { const m = new Map<string, Row[]>(); for (const r of rows) m.set(r.deal_id, [...(m.get(r.deal_id) || []), r]); return m; };
  const subs = group(of('submissions').sort(place)), offers = group(of('offers').sort(place)), funds = group(of(money ? 'fundings' : 'fundings_team').sort((x, y) => ms(x.funded_at) - ms(y.funded_at))), stage = new Map(db.tables.pipeline_stages.map((s) => [s.key, s]));
  const lines = (m: Map<string, Row[]>, key: string, at: string) => deals.flatMap((d) => [...(m.get(d.id) || []).map((r) => ({ d, r, x: null as any, p: pos(r), status: r.status, at: ms(r[at]), lender: code.get(r.lender_id), amount: +r.amount, points: +r.points })),
    ...(d.extra[key] || []).map((x: Row) => ({ d, r: null, x, p: x.pos ?? 0, status: x.status, at: x.date, lender: x.lender, amount: x.amount, points: x.points }))].sort((x, y) => x.p - y.p));
  const part = (rows: any[]) => rows.slice(a.p_skip, a.p_skip + a.p_take), small = ({ d, x }: any, key: string) => ({ code: d.code, business: d.business, amount: d.amount, stage: d.stage, extra: x ? { [key]: [x] } : {} });
  const S = lines(subs, 'subsUnlinked', 'submitted_at'), O = lines(offers, 'offersUnlinked', 'offered_at');
  if (name === 'submissions_page') {
    const dated = S.filter((l) => (!a.p_from || ny(l.at) >= a.p_from) && (!a.p_to || ny(l.at) <= a.p_to)), inS = (l: any) => !a.p_stages || a.p_stages.includes(l.d.stage), inT = (l: any) => !a.p_statuses || a.p_statuses.includes(l.status), hit = dated.filter((l) => inS(l) && inT(l)).sort((x, y) => y.at - x.at);
    const count = (all: any[], rows: any[], key: (l: any) => string) => Object.fromEntries([...new Set(all.map(key))].map((k) => [k, rows.filter((l) => key(l) === k).length]));
    return { all: S.length, total: hit.length, stages: count(S, dated.filter(inT), (l) => l.d.stage), statuses: count(S, dated.filter(inS), (l) => l.status), rows: part(hit).map((l) => ({ line: l.r, deal: small(l, 'subsUnlinked') })) };
  }
  if (name === 'offers_page') {
    const rank = (l: any) => (l.status === 'Pending' ? 0 : l.status === 'Revised' ? 2 : 1), found = O.filter((l) => l.d.stage !== 'ARC' && (!a.p_month || ny(l.at).slice(0, 7) === a.p_month)).sort((x, y) => rank(x) - rank(y) || y.at - x.at), waits = found.filter((l) => l.status === 'Pending' && stage.get(l.d.stage)!.kind === 'open' && !funds.has(l.d.id));
    const said = deals.flatMap((d) => Object.values(d.extra.stageDates || {}) as string[]), usual = (v: string) => /^\d{4}-\d\d-\d\dT.*Z$/.test(v), days = [...S.map((l) => l.at), ...O.map((l) => l.at), ...[...funds.values()].flat().map((f) => ms(f.funded_at)), ...said.filter(usual).map(ms), ...deals.flatMap((d) => [...(S.some((l) => l.d === d) ? [] : [ms(d.created_at)]), ...(d.stage === 'FND' && !funds.has(d.id) ? [NOW] : [])])];
    return { total: found.length, waiting: waits.length, worth: money ? waits.reduce((n, l) => n + (l.amount * l.points) / 100, 0) : null, months: [...new Set(days.map((t) => ny(t).slice(0, 7)))], dates: said.filter((v) => !usual(v)), rows: part(found).map((l) => ({ line: l.r, funded: funds.has(l.d.id) || l.d.stage === 'FND', deal: small(l, 'offersUnlinked') })) };
  }
  if (name === 'fit_page') {
    const open = deals.filter((d) => stage.get(d.stage)!.kind === 'open').sort((x, y) => stage.get(y.stage)!.position - stage.get(x.stage)!.position);
    return { total: open.length, rows: part(open).map((d) => ({ deal: { ...d, extra: { docsRest: d.extra.docsRest, subsUnlinked: d.extra.subsUnlinked } }, documents: of('documents').filter((c) => c.deal_id === d.id && c.received).map((c) => ({ doc_key: c.doc_key, received: true, file_name: null })), subs: (subs.get(d.id) || []).length })) };
  }
  assert.equal(name, 'lender_totals'); const out: Row = {}, one = (k: string) => (out[k] ||= { n: 0, ap: 0, dec: 0, wait: 0, f: 0, v: 0, ...(money ? { c: 0 } : {}) });
  for (const l of S) { const t = one(l.lender!); t.n++; if (l.status === 'Approved') t.ap++; else if (l.status === 'Declined') t.dec++; else t.wait++; }
  for (const d of deals) {
    const o = O.filter((l) => l.d === d), made = o.find((l) => l.status === 'Accepted') ?? o[0];
    for (const f of funds.get(d.id) ?? (d.stage === 'FND' && made ? [{ extra: { lender: made.lender }, amount: made.amount, commission: Math.round(made.amount * made.points / 100) } as Row] : [])) { const t = one(f.extra.lender ?? code.get(f.lender_id)); t.f++; t.v += +f.amount; if (money) t.c += +f.commission; }
  }
  return out;
}
function client(db: Db) {
  const say = (data: any) => { const text = JSON.stringify(data); db.bytes += text.length; db.answers.push(text); return structuredClone(data); };
  const from = (table: string) => {
    const q: Row = { tests: [], cols: '*', order: [] }, add = (f: (a: any, b: any) => boolean) => (col: string, v: any) => { q.tests.push((r: Row) => f(r[col], v)); return api; }, no = (op: string) => () => { db.writes.push(`${op} ${table}`); return api; };
    const run = async () => {
      db.calls.push(table); await sleep(0); if (db.down?.(table)) return { data: null, error: { message: 'connection lost' } };
      let out = visible(db, table).filter((r) => q.tests.every((f: any) => f(r))); const count = out.length;
      out = [...out].sort((a, b) => { for (const [c, up] of q.order) if (a[c] !== b[c]) return (a[c] < b[c] ? -1 : 1) * (up ? 1 : -1); return 0; }).slice(q.start || 0, (q.start || 0) + Math.min(q.limit ?? 1000, 1000));
      if (q.cols !== '*') out = out.map((r) => Object.fromEntries(q.cols.split(',').map((c: string) => { const m = c.match(/^(\w+):(\w+)->(\w+)$/); if (!m) assert.ok(c in r, `${table}.${c}`); return m ? [m[1], r[m[2]]?.[m[3]] ?? null] : [c, r[c]]; })));
      return { data: say(q.single ? out[0] : out), error: null, count };
    };
    const api: any = { select: (c = '*') => { q.cols = c; return api; }, or: (f: string) => { q.tests.push(orFilter(f)); return api; }, eq: add((a, b) => a === b), gt: add((a, b) => a > b), gte: add((a, b) => a >= b), lt: add((a, b) => a < b), in: add((a, b) => b.includes(a)),
      order: (c: string, o?: Row) => { q.order.push([c, o?.ascending !== false]); return api; }, limit: (n: number) => { q.limit = n; return api; }, range: (a: number, b: number) => { q.start = a; q.limit = b - a + 1; return api; }, single: () => { q.single = true; return api; },
      upsert: no('upsert'), insert: no('insert'), update: no('update'), delete: no('delete'), then: (ok: any, bad: any) => run().then(ok, bad) };
    return api;
  };
  const rpc = async (name: string, { ws: _w, ...a }: Row) => { db.calls.push(name); await sleep(0); return db.down?.(name) ? { data: null, error: { message: `Could not find the function public.${name}` } } : { data: say(await answer(db, name, a)), error: null }; };
  return { from, rpc } as any;
}

// ---------- data: about 70 deals with every kind of line, many equal dates, and lenders that are not in the list ----------
function database(access = 'global_admin'): Db {
  let seed = 7; const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n, pick = <T,>(l: T[]) => l[rnd(l.length)];
  const t: Record<string, Row[]> = { deals: [], submissions: [], offers: [], fundings: [], documents: [], activities: [], leads: [], tasks: [] };
  const STAGES = ['NEW', 'SUB', 'REV', 'OFR', 'ACC', 'FND', 'RNW', 'NAP', 'ARC'], STATUS = ['Submitted', 'In review', 'Approved', 'Declined'], NOTES = ['', 'SUBMITTED 12-15-26 — emailed — DECLINED low revenue', '2026-12-11 declined: Hello <b> & thank you', 'PORTAL ATTEMPTED'];
  const put = (kind: string, n: number, more: Row) => { const i = t[kind].length, r = { id: u(n, i + 1), workspace_id: WS, code: `${kind[0]}${i}`, created_at: OLD, updated_at: OLD, ...more, extra: { pos: i % 7, ...(more.extra || {}) } }; t[kind].push(r); return r; };
  for (let i = 0; i < 70; i++) {
    const stage = i < 8 ? 'FND' : pick(STAGES), d = put('deals', 3, { code: `D-${1001 + i}`, business: `Biz ${i} & <Co>`, industry: pick(['Retail', 'Trucking']), product: pick(['MCA', 'Term Loan', 'Own list']), amount: pick([0, 25000, 50000.55]), use_of_funds: '', city: 'Miami', state: pick(['FL', 'CA']), source: '', source_raw: '', external_ref: '', stage, owner_id: i % 2 ? ME : BOSS, agent_name: '',
      contact_name: 'Ann', contact_title: '', contact_phone: '', contact_email: '', monthly_revenue: pick([null, 9000, 60000]), avg_daily_balance: 900, monthly_deposits: 9, nsf_count: rnd(6), fico: pick([null, 560, 700]), tib_months: pick([3, 40]), positions: rnd(4), financials_confirmed: false, created_at: ago((i % 9) * 12 * DAY + 90 * DAY),
      extra: { pos: i % 11, ...(i % 6 ? {} : { stageDates: { SUB: ago((i * 9) * DAY), OFR: '2026-03-01', FND: 'soon' } }), ...(i % 10 === 3 ? { docsRest: { odd: true }, subsUnlinked: [{ id: `x${i}`, lender: 'GONE', date: NOW - 4 * DAY, status: 'Declined', note: 'Old lender', pos: 1 }, { id: `y${i}`, lender: 'LN1', date: NOW - 9 * DAY, status: 'Submitted', note: '', pos: 90 }], offersUnlinked: [{ id: `z${i}`, lender: 'GONE', date: NOW - 2 * DAY, amount: 4000.1, factor: 1.2, term: 5, freq: 'Daily', points: 7.7, status: pick(['Pending', 'Accepted']), pos: 2 }] } : {}) } });
    for (let k = rnd(4); k > 0; k--) put('submissions', 4, { deal_id: d.id, lender_id: u(5, 1 + rnd(28)), status: pick(STATUS), note: pick(NOTES), sheet_row: pick([null, 4]), submitted_at: ago(rnd(12) * 5 * DAY), extra: k === 1 ? { gmailStatus: 'Approved', sentProof: { at: ago(DAY) } } : {} });
    for (let k = rnd(3); k > 0; k--) put('offers', 6, { deal_id: d.id, lender_id: u(5, 1 + rnd(28)), amount: pick([5000, 12345.67, 800.1]), factor: 1.31, term: pick([6, 4.5]), frequency: pick(['Daily', 'Weekly', null]), points: pick([8, 3.3, 7.5]), status: pick(['Pending', 'Pending', 'Accepted', 'Declined', 'Revised']), offered_at: ago(rnd(9) * 11 * DAY), extra: k === 1 ? { note: 'best', termUnit: 'months' } : {} });
    for (let k = stage === 'FND' ? i % 3 : stage === 'RNW' || i % 13 === 0 ? 1 : 0; k > 0; k--) { const amount = pick([20000, 33333.33]); put('fundings', 7, { deal_id: d.id, lender_id: k > 1 ? null : u(5, 1 + rnd(28)), offer_id: null, amount, points: SECRET, commission: Math.round(amount * SECRET) / 100, psf: SECRET, commission_paid: false, funded_at: ago((k * 30 + i) * DAY), term_count: null, term_unit: null, payment_freq: null, funding_type: null, renewal_date: null, marked_by: null, marked_at: null, rep_id: null, rep_name: '', source: 'manual', extra: k > 1 ? { lender: 'Only a name' } : {} }); }
    for (const k of ['app', 'bs1', 'bs2', 'bs3', 'bs4', 'stips', 'tax']) if (rnd(3)) put('documents', 8, { deal_id: d.id, doc_key: k, received: !!rnd(2), file_name: null, storage_path: null, mime_type: null, size_bytes: null, extracted: null });
  }
  const stage = (key: string, kind: string, position: number) => ({ workspace_id: WS, key, name: 'Stage ' + key, kind, probability: 0.5, position, extra: {} });
  return { access, calls: [], bytes: 0, writes: [], answers: [], tables: { ...t,
    workspaces: [{ id: WS, name: 'Test CRM', initialized_at: OLD, default_points: 6, partner_split: 30, clawback_days: 90, dial_settings: { start: '09:00', end: '19:00', days: [1], lines: 1 }, setup_flags: Object.fromEntries(CLEAN_UPS.map((k: string) => [k, true])), legacy_state: { pdocs: { 'Own list': ['app', 'bs1', 'odd'] }, extraProducts: ['Own list'] } }],
    members: [{ id: ME, legacy_key: 'u1', name: 'Mary Ann', color: '#111', access }, { id: BOSS, legacy_key: null, name: 'Boss Person', color: '#222', access: 'global_admin' }].map((m, i) => ({ workspace_id: WS, active: true, user_id: u(9, i + 1), role: 'agent', created_at: OLD, extra: { pos: i }, ...m })),
    pipeline_stages: [stage('NEW', 'open', 1), stage('SUB', 'open', 2), stage('REV', 'open', 3), stage('OFR', 'open', 4), stage('ACC', 'open', 5), stage('FND', 'won', 6), stage('RNW', 'open', 7), stage('NAP', 'lost', 8), stage('ARC', 'lost', 9)],
    lenders: Array.from({ length: 28 }, (_, i) => ({ id: u(5, i + 1), workspace_id: WS, code: 'LN' + i, name: `Lender ${(i * 11) % 28}`, contact: i % 3 ? '' : 'Joe', email: '', phone: '', portal: i % 2 ? 'x' : '', products: i % 4 ? ['MCA', 'Own list'] : ['Term Loan'], min_amount: 1000, max_amount: i % 2 ? null : 30000, min_revenue: 10000, min_fico: 550, min_tib: 6, min_positions: null, max_positions: 3, max_nsf: i % 3 ? null : 4, min_adb: null, min_deposits: null, excluded_industries: i % 5 ? [] : ['Retail'], excluded_states: i % 7 ? [] : ['FL'], tiers: [], restricted: '', active: i % 6 !== 5, inactive_reason: 'Slow', notes: '', sheet_name: '', stage: (i % 3) + 1, funding_days: 2, points: 5 + i / 4, created_at: OLD, extra: { pos: i, ...(i % 4 === 1 ? { b2: true } : {}) } })),
    lender_guideline_changes: Array.from({ length: 23 }, (_, i) => ({ id: u(10, i + 1), workspace_id: WS, lender_id: u(5, (i % 9) + 1), changed_by: i % 2 ? ME : BOSS, changes: [['Min FICO', String(i), '600']], code: 'g' + i, created_at: ago(i * DAY), extra: i % 5 ? {} : { by: 'u1' } })),
    eligibility_rules: [] } };
}

// ---------- the page ----------
/** What is drawn: every element, attribute, text and filled-in box. Buttons that wait are compared apart. `hidden`: without the commission column, which this role does not see. */
function drawn(el: any, hidden = false): string {
  if (el.nodeType !== 1) return el.nodeType === 3 ? el.data : '';
  if (/Getting ready…/.test(el.textContent) && el.nodeName === 'SPAN') return ''; if (hidden && /\bmny\b/.test(el.attrs.class || '')) return '<hidden>';
  const style = Object.fromEntries(Object.entries(el.style).filter(([k, v]) => k !== 'setProperty' && v !== '')), attrs = Object.entries({ ...el.attrs, ...(Object.keys(style).length ? { style: JSON.stringify(style) } : {}), ...(['INPUT', 'SELECT'].includes(el.nodeName) ? { now: el.value } : {}) }).filter(([k]) => k !== 'disabled').sort(([a], [b]) => (a < b ? -1 : 1));
  return `\n<${el.nodeName.toLowerCase()}${attrs.map(([k, v]) => ` ${k}="${v}"`).join('')}>${el.kids.map((x: any) => drawn(x, hidden)).join('')}`;
}
async function page(db: Db, name: string) {
  const b = browser(), w = b.window, scrolls: number[] = [], [file, query] = PAGES[name]; w.scrollTo = (_x: number, y: number) => { scrolls.push(y); w.scrollY = y; }; w.fetch = async () => ({ ok: true, json: async () => ({}) });
  for (const k of ['window', 'document', 'FormData', 'MutationObserver', 'sessionStorage', 'localStorage', 'fetch', 'location', 'history']) Object.defineProperty(g, k, { value: k === 'window' ? w : w[k], configurable: true, writable: true });
  g.__sb = client(db); g.__query = query;
  const { createElement } = await import('react'), { createRoot } = await import('react-dom/client');
  const Page = (await import(`../components/pages/${file}.tsx`))[file], { SessionProvider } = await import('../components/auth/SessionProvider.tsx' as string);
  const session = { memberId: ME, workspaceId: WS, access: db.access, role: ['global_admin', 'admin'].includes(db.access) ? 'owner' : 'agent' };
  const at = b.make(); b.body.appendChild(at); const r = createRoot(at as any); r.render(createElement(SessionProvider, { value: session } as any, createElement(Page)));
  const all = () => at.all().filter((x: any) => x.nodeType === 1) as any[], text = () => at.textContent as string, still = async () => { await sleep(4); await until(() => text() && !/^Loading Allstate|Loading…/.test(text()) && !all().some((x) => 'aria-busy' in x.attrs), name + ': the answer'); await sleep(4); };
  const t = { b, w, all, text, still, scrolls, close: () => r.unmount(), html: () => drawn(at, !MONEY.includes(db.access)),
    button: (s: string) => all().find((x) => x.nodeName === 'BUTTON' && x.textContent.startsWith(s) && /^( · )?[\d…]*$/.test(x.textContent.slice(s.length))), box: (s: string) => all().find((x) => x.attrs['aria-label'] === s),
    /** What this role does not have is skipped; then the page without it must be the same too. */ has: (x: any, s: string) => { assert.ok(x || db.access !== 'global_admin', s); return !!x; },
    click: async (s: string) => { const x = t.button(s); if (!t.has(x, s)) return; b.fire(x, 'click'); await sleep(4); }, type: async (s: string, v: string) => { const x = t.box(s); if (!t.has(x, s)) return; x.focus(); x.typed = v; if (x.nodeName === 'SELECT') x.value = v; b.fire(x, x.nodeName === 'SELECT' ? 'change' : 'input'); await sleep(4); },
    /** The old system arrives, the way DataBoot does it. */ async old() {
      const ctx: any = { sb: g.__sb, ws: WS, myMemberId: ME, role: session.role, access: db.access }, { S, maps } = await load(ctx) as any, sync: any = createSync(ctx, maps, () => {}); sync.prime(S);
      w.__CRM_BOOT = { S, floor: {}, persist: (x: any) => sync.persist(x), now: sync.now, saved: sync.saved, refresh: () => null }; vm.runInNewContext(ENGINE, w); await until(() => !/Getting ready…|Loading/.test(text()), 'the old system'); await sleep(8);
    } };
  return t;
}
/** Equal, or the first line that is not. */
const alike = (a: string, b: string, what: string) => { if (a === b) return; const x = a.split('\n'), y = b.split('\n'), i = x.findIndex((l, n) => l !== y[n]); assert.fail(`${what}, line ${i}\nfast: ${x.slice(i - 2, i + 2).join(' ')}\nold:  ${y.slice(i - 2, i + 2).join(' ')}`); };
type P = Awaited<ReturnType<typeof page>>;
const day = (n: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(NOW - n * DAY));
/** What a person does on each page; the page is compared after every step. */
const STEPS: Record<string, ((p: P) => any)[]> = {
  submissions: [() => {}, (p) => p.click('Stage FND'), (p) => p.click('Stage REV'), (p) => p.click('Declined'), (p) => p.click('Approved'), (p) => p.type('Sent from', day(25)), (p) => p.type('Sent to', day(5)), (p) => p.click('Clear filters'), (p) => p.click('Next ›')],
  offers: [() => {}, (p) => p.type('Month', day(22).slice(0, 7)), (p) => p.type('Month', ''), (p) => p.click('Next ›')],
  lenders: [() => {}, (p) => p.click('Stage 2'), (p) => p.click('B2 lenders'), (p) => p.click('All lenders'), (p) => p.type('Search lenders', 'joe'), (p) => p.type('Search lenders', ''), (p) => p.click('All'), (p) => p.click('Next ›'), (p) => p.click('Compare credit boxes'), (p) => p.click('Performance'), (p) => p.click('Next ›'), (p) => p.click('Guideline changes'), (p) => p.click('Next ›')],
  fit: [() => {}, (p) => p.click('Next ›')], 'fit of one deal': [() => {}, (p) => p.type('Search lenders', 'lender 1')],
};

// =====================================================================================
test('every page, tab and filter shows the same rows, order, counts and totals as the old system, for every role', async () => {
  let steps = 0;
  for (const access of ROLES) for (const name of Object.keys(PAGES)) {
    const db = database(access), fast = await page(db, name), seen: string[] = []; await fast.still();
    for (const go of STEPS[name]) { await go(fast); await fast.still(); seen.push(fast.html()); } assert.ok(!db.calls.includes('leads'), 'without the old system'); assert.deepEqual(db.writes, []); fast.close();
    const old = await page(db, name); await old.old();
    for (const [i, go] of STEPS[name].entries()) { await go(old); await sleep(4); alike(seen[i], old.html(), `${access}, ${name}, step ${i}`); steps++; } old.close();
  }
  assert.ok(steps > 150, String(steps));
});

test('commission stays hidden: without the right to see it, no commission, points of a funding or PSF reaches the browser', async () => {
  for (const access of ROLES) for (const name of ['offers', 'lenders']) {
    const db = database(access), p = await page(db, name), money = MONEY.includes(access); await p.still(); const got = db.answers.join('\n');
    assert.ok(!got.includes(String(SECRET)) && !/commission/.test(got), access); assert.equal(/"worth":\d|"c":\d/.test(got), money, `${access}, ${name}`); assert.equal(/in commission/.test(p.text()), money && name === 'offers'); p.close();
  }
});

test('opening a page writes nothing, loads no list of deals and is small', async (t) => {
  const want: Record<string, string[]> = { submissions: ['submissions_page'], offers: ['offers_page'], lenders: ['eligibility_rules', 'lender_guideline_changes', 'lender_totals'], fit: ['eligibility_rules', 'fit_page'], 'fit of one deal': ['deals', 'documents', 'eligibility_rules', 'submissions'] };
  for (const name of Object.keys(PAGES)) {
    const db = database(), p = await page(db, name); await p.still(); assert.deepEqual([...db.calls].sort(), [...want[name], 'lenders', 'members', 'pipeline_stages', 'workspaces'].sort()); assert.deepEqual(db.writes, []);
    const calls = db.calls.length, kb = db.bytes / 1024; db.calls.length = 0; if (p.button('Next ›') && name !== 'lenders') { await p.click('Next ›'); await p.still(); assert.equal(db.calls.length, 1, 'the next page'); }
    db.bytes = 0; db.calls.length = 0; await p.old(); await sleep(8); assert.deepEqual(db.writes, []); t.diagnostic(`${name}: ${calls} requests, ${kb.toFixed(0)} KB; old system: ${db.calls.length} requests, ${(db.bytes / 1024).toFixed(0)} KB without the timeline`); p.close();
  }
});

test('buttons that save wait and say so; when the old system is ready they work', async () => {
  for (const name of ['submissions', 'offers', 'lenders', 'fit of one deal']) {
    const p = await page(database(), name); await p.still(); const acts = () => p.all().filter((x) => x.attrs['data-act'] && x.nodeName !== 'TR'); assert.ok(acts().length > 3, name);
    assert.match(p.text(), /Getting ready…/); for (const x of acts()) assert.ok('disabled' in x.attrs, `${name}: ${x.attrs['data-act']}`);
    await p.old(); for (const x of acts()) assert.ok(!('disabled' in x.attrs) || x.attrs['data-act'] === 'submit-all', `${name}: ${x.attrs['data-act']}`); p.close();
  }
});

test('the switch keeps the page, the filters, the place on the page and typed text', async () => {
  const same = async (name: string, go: (p: P) => Promise<any>, check: (p: P) => void) => { const db = database(), p = await page(db, name); await p.still(); await go(p); await p.still(); p.w.scrollY = 740; const was = p.html(), row = p.all().find((x) => x.nodeName === 'TD'); await p.old(); alike(was, p.html(), name); assert.equal(p.all().find((x) => x.nodeName === 'TD'), row, 'the same lines stay'); assert.deepEqual([p.w.scrollY, p.scrolls], [740, []]); check(p); p.close(); };
  await same('submissions', async (p) => { await p.type('Sent to', day(1)); await p.click('Next ›'); }, (p) => { assert.match(p.text(), /Showing 21–40 of/); assert.equal(p.box('Sent to').value, day(1)); });
  await same('offers', (p) => p.click('Next ›'), (p) => assert.match(p.text(), /Showing 21–/)); await same('fit', (p) => p.click('Next ›'), (p) => assert.match(p.text(), /Showing 21–/));
  await same('lenders', (p) => p.type('Search lenders', 'lender 1'), (p) => { assert.equal(p.box('Search lenders').value, 'lender 1'); assert.equal(p.b.doc.activeElement, p.box('Search lenders')); }); await same('lenders', async (p) => { await p.click('Guideline changes'); await p.click('Next ›'); }, (p) => assert.match(p.text(), /Showing 21–23 of 23/));
});

test('a failed read, or the SQL file not run yet: the page waits for the old system and works as before', async () => {
  for (const [name, what] of [['submissions', 'submissions_page'], ['submissions', 'members'], ['offers', 'offers_page'], ['lenders', 'lender_totals'], ['lenders', 'lender_guideline_changes'], ['fit', 'fit_page'], ['fit of one deal', 'documents']]) {
    const db = database('manager'); db.down = (x) => x === what; const p = await page(db, name); await until(() => db.calls.includes(what), what); await sleep(20); assert.match(p.text(), /^Loading Allstate Fund Pros CRM…$/, what); db.down = undefined;
    await p.old(); assert.match(p.text(), /Biz \d|Lender \d/); assert.deepEqual(db.writes, []); p.close();
  }
});

test('"Last update" and "All" per page say "Loading…" until the old system is ready; a deal that is not there shows the list', async () => {
  const p = await page(database(), 'submissions'); await p.still(); await p.type('Last update from', day(9)); assert.match(p.text(), /Loading…/); assert.doesNotMatch(p.text(), /No submissions/); await p.old(); assert.match(p.text(), /Biz \d/); assert.equal(p.box('Last update from').value, day(9)); p.close();
  const q = await page(database(), 'offers'); await q.still(); await q.type('Rows per page', '0'); assert.match(q.text(), /Loading…/); await q.old(); assert.match(q.text(), /Page 1 of 1/); q.close();
  const db = database('rep'); db.tables.deals.forEach((d) => { if (d.code === 'D-1003') d.owner_id = BOSS; }); const r = await page(db, 'fit of one deal'); await r.still(); const was = r.html(); assert.match(r.text(), /Match an application/); assert.doesNotMatch(r.text(), /Biz 2 /); await r.old(); alike(was, r.html(), 'not there'); r.close();
});

test('the SQL files only read; only the private helper runs with more rights, and it is closed to people who are not logged in', () => {
  const sql = readFileSync(root + 'supabase/migrations/20270102000056_fast_lending.sql', 'utf8').replace(/--.*$/gm, ''), parts = sql.split('create or replace function ').slice(1); assert.equal(parts.length, 5);
  for (const f of parts) assert.match(f, f.startsWith('private.') ? /stable security definer set search_path = ''/ : /stable security invoker set search_path = ''/, f.slice(0, 40));
  assert.ok(!/\b(insert|update|delete|drop|alter|truncate|policy|trigger)\b/i.test(sql)); assert.match(sql, /revoke all on function private\.lending_deals\(uuid\) from public, anon;/); assert.match(sql, /revoke all on function public\.submissions_page[^;]*public\.offers_page[^;]*public\.fit_page[^;]*public\.lender_totals[^;]* from public, anon;/);
  const check = readFileSync(root + 'supabase/READ_ONLY_check_fast_lending.sql', 'utf8').replace(/--.*$/gm, ''); assert.match(check, /begin transaction read only;/); assert.ok(!/\b(insert|update|delete|drop|alter|create|truncate|grant)\b/i.test(check));
  assert.deepEqual(['/submissions', '/offers', '/lenders', '/fit', '/deals/D-1', '/fitness', '/tasks'].map(isFastPage), [true, true, true, true, true, false, false]);
});
