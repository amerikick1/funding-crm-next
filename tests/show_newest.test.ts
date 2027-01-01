/* eslint-disable @typescript-eslint/no-explicit-any */
// The newest data of one deal or lead, without reloading the page: on opening a deal page, on Edit, and on coming back to a
// tab that shows a deal. Nothing typed or changed here may get lost, and nothing may be saved by only looking.
// The database is a fake in memory shared by all tabs; the engine is the real crm-engine.js; the deal page is the real
// DealPage.tsx, drawn by React in a small stand-in browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orFilter } from './or_filter.ts';
import { createRequire, registerHooks } from 'node:module';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url)), need = createRequire(import.meta.url);
const LINK = 'data:text/javascript,' + encodeURIComponent(`import { createElement } from 'react'; export default ({ href, ...p }) => createElement('a', { href, ...p });`);
const swc = need('next/dist/build/swc');
registerHooks({
  resolve(s, c, next) {
    if (s === 'next/link') return { url: LINK, shortCircuit: true };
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
await swc.loadBindings();
const { addTimeline, createSync, load } = await import('../lib/crm/sync.ts');
const { CLEAN_UPS } = await import('../lib/crm/timeline.ts');
const ENGINE = readFileSync(new URL('../public/legacy/crm-engine.js', import.meta.url), 'utf8');

type Row = Record<string, any>;
const WS = 'ws-1', OLD = '2026-10-01T00:00:00.000Z';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => any, what: string, ms = 4000) => { for (const end = Date.now() + ms; !f(); await sleep(5)) if (Date.now() > end) assert.fail('waited too long for: ' + what); };
const people: Row = { boss: 'global_admin', admin: 'admin', mgr: 'manager', rep: 'rep', other: 'rep' };
const roleOf = (access: string) => (['global_admin', 'admin'].includes(access) ? 'owner' : 'agent');

// ---------- one database, one client per person ----------
type Db = { tables: Record<string, Row[]>; log: { table: string; op: string; rows: Row[] }[]; clock: number; slow?: number; slowSave?: number; down?: (table: string, op: string) => boolean };
const stamp = (db: Db) => new Date(Date.parse('2026-12-01T00:00:00Z') + ++db.clock * 1000).toISOString();
type Read = { table: string; where: Row; rows: number };
function client(db: Db, who: string) {
  const access = () => db.tables.members.find((m) => m.id === who)!.access, dealOf = (r: Row) => db.tables.deals.find((d) => d.id === r.deal_id);
  const sees = (table: string, r: Row): boolean => {
    if (table === 'fundings') return access() === 'global_admin';
    if (access() !== 'rep') return true;
    if (table === 'deals' || table === 'leads') return r.owner_id === who;
    return ['submissions', 'offers', 'documents', 'fundings_team'].includes(table) ? dealOf(r)?.owner_id === who : true;
  };
  const reads: Read[] = [];
  const from = (table: string) => {
    const q: Row = { op: 'select', tests: [], where: {} };
    const add = (f: (a: any, b: any) => boolean) => (col: string, v: any) => { q.where[col] = v; q.tests.push((r: Row) => f(r[col], v)); return api; };
    const work = (): { data: any; error: any } => {
      const t = (db.tables[table] ||= []), hit = (r: Row) => q.tests.every((f: any) => f(r)) && sees(table, r);
      if (db.down?.(table, q.op)) return { data: null, error: { message: 'Failed to fetch' } };
      if (q.op === 'select') {
        let rows = t.filter(hit); if (q.order) rows = [...rows].sort((a, b) => (a[q.order] < b[q.order] ? -1 : 1));
        rows = rows.slice(q.start || 0, (q.start || 0) + (q.limit ?? 1000)).map((r) => structuredClone(r));
        return { data: q.single ? rows[0] : rows, error: null };
      }
      db.log.push({ table, op: q.op, rows: structuredClone(q.rows || []) });
      if (q.op === 'delete') { db.tables[table] = t.filter((r) => !(hit(r) && access() === 'global_admin')); return { data: null, error: null }; }
      if (q.op === 'update') {
        const out = t.filter(hit); for (const r of out) Object.assign(r, structuredClone(q.rows[0]), 'updated_at' in r ? { updated_at: stamp(db) } : {});
        return { data: out.map((r) => structuredClone(r)), error: null };
      }
      const keys: string[] = (q.conflict || 'workspace_id,code').split(','), added: Row[] = [];
      for (const r of structuredClone(q.rows) as Row[]) if (!t.some((x) => keys.every((k) => x[k] === r[k]))) added.push({ id: crypto.randomUUID(), created_at: stamp(db), updated_at: stamp(db), ...r });
      t.push(...added); return { data: structuredClone(added), error: null };
    };
    const run = async () => {
      const wait = q.op === 'select' ? db.slow : db.slowSave; if (!wait) await new Promise((r) => setImmediate(r));
      const out = work(); if (q.op === 'select') reads.push({ table, where: q.where, rows: out.data?.length ?? 0 });
      if (wait) await sleep(wait);   // the answer travels slowly
      return out;
    };
    const api: any = {
      select: () => api, or: (f: string) => { q.tests.push(orFilter(f)); return api; }, eq: add((a, b) => a === b), gt: add((a, b) => a > b), gte: add((a, b) => a >= b), lt: add((a, b) => a < b), in: add((a, b) => b.includes(a)),
      order: (c: string) => { q.order ||= c; return api; }, limit: (n: number) => { q.limit = n; return api; }, range: (a: number, b: number) => { q.start = a; q.limit = b - a + 1; return api; }, single: () => { q.single = true; return api; },
      upsert: (rows: Row[], o: Row) => { Object.assign(q, { op: 'upsert', rows, conflict: o.onConflict }); return api; }, insert: (rows: Row | Row[]) => { Object.assign(q, { op: 'insert', rows: [rows].flat() }); return api; },
      update: (r: Row) => { Object.assign(q, { op: 'update', rows: [r] }); return api; }, delete: () => { q.op = 'delete'; return api; },
      then: (ok: any, no: any) => run().then(ok, no),
    };
    return api;
  };
  const top = (table: string, p: string) => Math.max(0, ...db.tables[table].map((r) => (String(r.code).startsWith(p) ? +r.code.slice(2) : 0)));
  return { from, reads, rpc: async () => ({ data: { 'D-': top('deals', 'D-'), 'L-': top('leads', 'L-') }, error: null }) } as any;
}

const base = (table: string, code: string, extra: Row = {}): Row => ({ id: `${table}-${code}`, workspace_id: WS, code, created_at: OLD, updated_at: OLD, extra });
const dealRow = (n: number): Row => ({ ...base('deals', `D-${1001 + n}`, { pos: n, contactRest: { dob: 'secret' } }), business: `Biz ${n}`, industry: 'Retail', product: 'MCA', amount: 1000, use_of_funds: 'Old use', city: 'Old city', state: 'MA', source: 'Renewal', source_raw: '', external_ref: '', stage: 'NEW', owner_id: 'rep', agent_name: '',
  contact_name: 'Ann Lee', contact_title: '', contact_phone: '', contact_email: '', monthly_revenue: 500, avg_daily_balance: 50, monthly_deposits: 5, nsf_count: 0, fico: 600, tib_months: 24, positions: 0, financials_confirmed: false });
const leadRow = (n: number): Row => ({ ...base('leads', `L-${2101 + n}`, { pos: n - 3, owner: 'rep' }), name: `Lead ${n}`, business: `Shop ${n}`, phone: '', email: '', city: 'Old city', state: 'MA', industry: '', product: 'MCA', amount: 0, use_of_funds: '', source: 'Renewal', status: 'New', owner_id: 'rep', notes: '' });
const subRow = (n: number, deal = 'D-1001'): Row => ({ ...base('submissions', `sub${n}`, { pos: n }), deal_id: 'deals-' + deal, lender_id: `lenders-LN${n}`, status: 'Submitted', note: '', sheet_row: null, submitted_at: OLD });
const offerRow = (n: number, deal = 'D-1001'): Row => ({ ...base('offers', `off${n}`, { pos: n }), deal_id: 'deals-' + deal, lender_id: `lenders-LN${n}`, amount: 100, factor: 1.2, term: 6, frequency: 'daily', points: 5, status: 'Pending', offered_at: OLD });
const docRow = (k: string, more: Row = {}): Row => ({ ...base('documents', `jf:${k}`), deal_id: 'deals-D-1001', doc_key: k, received: false, file_name: null, storage_path: null, mime_type: null, size_bytes: null, extracted: null, ...more });
const fundRow = (code: string, more: Row = {}): Row => ({ ...base('fundings', code), deal_id: 'deals-D-1001', lender_id: 'lenders-LN0', amount: 900, points: 5, commission: 45, commission_paid: false, funded_at: '2026-11-01T12:00:00.000Z', term_count: 6, term_unit: 'months', payment_freq: 'daily', funding_type: 'new', renewal_date: '2027-02-01', marked_by: 'boss', marked_at: OLD, rep_id: 'rep', rep_name: 'rep', psf: null, source: 'manual', ...more });
const lenderRow = (n: number): Row => ({ ...base('lenders', `LN${n}`, { pos: n }), name: `Lender ${n}`, contact: '', email: '', phone: '', portal: '', products: ['MCA'], excluded_industries: [], excluded_states: [], tiers: [], restricted: '', active: true, inactive_reason: '', notes: '', sheet_name: '', points: 5 });
function database(): Db {
  const three = (f: (n: number) => Row) => [0, 1, 2].map(f);
  return { log: [], clock: 0, tables: {
    workspaces: [{ id: WS, name: 'Test', initialized_at: OLD, default_points: 5, partner_split: 30, clawback_days: 90, dial_settings: { start: '09:00', end: '19:00', days: [1], lines: 1 }, setup_flags: Object.fromEntries(CLEAN_UPS.map((k: string) => [k, true])), legacy_state: {} }],
    members: Object.entries(people).map(([k, access]) => ({ id: k, workspace_id: WS, legacy_key: k, name: k, color: '#000', active: true, user_id: 'login-' + k, access, role: roleOf(access as string), extra: {} })),
    pipeline_stages: [['NEW', 'New', 'open'], ['CON', 'Contacted', 'open'], ['SUB', 'Submitted', 'open'], ['FND', 'Funded', 'won'], ['DEC', 'Declined', 'lost']].map(([key, name, kind], i) => ({ workspace_id: WS, key, name, kind, probability: 0.1, position: i + 1, extra: {} })),
    lenders: three(lenderRow), deals: three(dealRow), leads: three(leadRow), submissions: [subRow(0), subRow(1)], offers: [offerRow(0), offerRow(1)], documents: [docRow('app'), docRow('dl')],
    activities: [{ id: 'act-1', workspace_id: WS, code: 'act1', deal_id: 'deals-D-1001', kind: 'Note', body: 'first note', actor_id: 'rep', occurred_at: OLD, created_at: OLD, extra: { pos: -1 } }],
    fundings: [], fundings_team: [],
  } };
}
const row = (db: Db, table: string, code: string) => db.tables[table].find((r) => r.code === code)!;
/** A teammate changes a record: straight in the database. */
const mate = (db: Db, table: string, code: string, to: Row) => { const r = row(db, table, code), { extra, ...cols } = to; Object.assign(r, cols, { extra: { ...r.extra, ...(extra || {}) }, updated_at: stamp(db) }); };

// =====================================================================================
// the stand-in browser
// =====================================================================================
const text = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_m, k) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" } as Row)[k]);
const attr = (s: string, k: string) => { const m = s.match(new RegExp(`\\b${k}="([^"]*)"`)); return m ? text(m[1]) : undefined; };
/** What the boxes of a form written as HTML show when it opens. */
function boxes(html: string): Row {
  const out: Row = {};
  for (const m of html.matchAll(/<input ([^>]*)>|<select ([^>]*)>(.*?)<\/select>|<textarea ([^>]*)>([\s\S]*?)<\/textarea>/g)) {
    if (m[1]) out[attr(m[1], 'name')!] = attr(m[1], 'value') ?? '';
    else if (m[2]) { const o = [...m[3].matchAll(/<option ([^>]*)>/g)].map((x) => x[1]); out[attr(m[2], 'name')!] = attr(o.find((x) => / selected/.test(x)) ?? o[0] ?? '', 'value') ?? ''; } else out[attr(m[4], 'name')!] = text(m[5]);
  }
  return out;
}
function browser() {
  const window: any = {}; let doc: any;
  class Target {
    on: [string, any, boolean][] = [];
    addEventListener(t: string, f: any, o?: any) { this.on.push([t, f, !!(o?.capture ?? o)]); }
    removeEventListener(t: string, f: any, o?: any) { this.on = this.on.filter((x) => !(x[0] === t && x[1] === f && x[2] === !!(o?.capture ?? o))); }
  }
  const camel = (k: string) => k.slice(5).replace(/-(\w)/g, (_m, c) => c.toUpperCase());
  class El extends Target {
    nodeType: number; nodeName: string; tagName: string; kids: El[] = []; parentNode: any = null; attrs: Row = {}; data = ''; namespaceURI = 'http://www.w3.org/1999/xhtml'; typed: string | null = null; picked = false; defaultSelected = false; style: any; selectionStart = 0; selectionEnd = 0;
    constructor(type: number, name: string) { super(); this.nodeType = type; this.nodeName = this.tagName = type === 1 ? name.toUpperCase() : name; this.style = { setProperty(k: string, v: string) { this[k] = v; } }; }
    get ownerDocument() { return doc; } get childNodes(): El[] { return this.kids; } get firstChild(): El | null { return this.kids[0] ?? null; } get lastChild(): El | null { return this.kids.at(-1) ?? null; } get parentElement() { return this.parentNode; }
    get nextSibling() { const k = this.parentNode?.kids; return k?.[k.indexOf(this) + 1] ?? null; } get previousSibling() { const k = this.parentNode?.kids; return k?.[k.indexOf(this) - 1] ?? null; }
    get nodeValue() { return this.nodeType === 1 ? null : this.data; } set nodeValue(v: any) { this.data = String(v); }
    get textContent(): string { return this.nodeType === 1 ? this.kids.map((k) => k.textContent).join('') : this.nodeType === 3 ? this.data : ''; }
    set textContent(v: string) { if (this.nodeType !== 1) { this.data = v; return; } for (const k of [...this.kids]) this.removeChild(k); if (v) { const t = new El(3, '#text'); t.data = String(v); this.appendChild(t); } }
    removeChild(k: El) { if (k.contains(doc.activeElement)) doc.activeElement = doc.body; this.kids.splice(this.kids.indexOf(k), 1); k.parentNode = null; return k; }
    appendChild(k: El) { return this.insertBefore(k, null); }
    insertBefore(k: El, at: El | null) { const focused = doc.activeElement; k.parentNode?.removeChild(k); if (at) this.kids.splice(this.kids.indexOf(at), 0, k); else this.kids.push(k); k.parentNode = this; void focused; return k; }
    contains(x: any): boolean { for (let n = x; n; n = n.parentNode) if (n === this) return true; return false; }
    setAttribute(k: string, v: any) { this.attrs[k] = String(v); } removeAttribute(k: string) { delete this.attrs[k]; } getAttribute(k: string) { return this.attrs[k] ?? null; } hasAttribute(k: string) { return k in this.attrs; }
    get dataset() { return Object.fromEntries(Object.keys(this.attrs).filter((k) => k.startsWith('data-')).map((k) => [camel(k), this.attrs[k]])); }
    get id() { return this.attrs.id ?? ''; } get name() { return this.attrs.name ?? ''; } set name(v: string) { this.attrs.name = v; } get type() { return this.attrs.type ?? ''; } set type(v: string) { this.attrs.type = v; }
    all(): El[] { return this.kids.flatMap((k) => [k, ...k.all()]); }
    get options() { return this.all().filter((x) => x.nodeName === 'OPTION'); } get elements() { return this.all().filter((x) => ['INPUT', 'SELECT', 'TEXTAREA'].includes(x.nodeName)); }
    get selected() { return this.picked; } set selected(v: boolean) { this.picked = v; }
    get selectedIndex() { const o = this.options, i = o.findIndex((x) => x.picked); return i < 0 && this.typed !== '' ? (o.length ? 0 : -1) : i; } set selectedIndex(n: number) { this.options.forEach((o, i) => { o.picked = i === n; }); this.typed = null; }
    get defaultValue() { return this.attrs.value ?? ''; } set defaultValue(v: string) { this.attrs.value = String(v); }
    get value(): string { return this.nodeName === 'SELECT' ? this.options[this.selectedIndex]?.value ?? '' : this.nodeName === 'OPTION' ? this.attrs.value ?? this.textContent : this.typed ?? this.defaultValue; }
    set value(v: string) { if (this.nodeName === 'SELECT') { this.options.forEach((o) => { o.picked = o.value === String(v); }); this.typed = this.options.some((o) => o.picked) ? null : ''; } else if (this.nodeName === 'OPTION') this.attrs.value = String(v); else this.typed = String(v); }
    matches(s: string) { return s.split(',').some((x) => { const m = x.trim().match(/^([a-z]*)(?:#([\w-]+))?(?:\[([\w-]+)(?:\^?="?([^"\]]*)"?)?\])?$/i); return !!m && (!m[1] || this.nodeName === m[1].toUpperCase()) && (!m[2] || this.id === m[2]) && (!m[3] || (m[3] in this.attrs && (m[4] === undefined || (x.includes('^=') ? this.attrs[m[3]].startsWith(m[4]) : this.attrs[m[3]] === m[4])))); }); }
    closest(s: string): any { for (let n: any = this; n && n.nodeType === 1; n = n.parentNode) if (n.matches(s)) return n; return null; }
    focus() { const was = doc.activeElement; if (was === this) return; if (was && was !== doc.body) { fire(was, 'blur', { relatedTarget: this }, false); fire(was, 'focusout', { relatedTarget: this }); } doc.activeElement = this; fire(this, 'focusin', { relatedTarget: was }); }
    blur() { doc.activeElement = doc.body; fire(this, 'focusout', { relatedTarget: null }); }
    reset() { this.elements.forEach((x) => { x.typed = null; }); }
    get isConnected() { return doc.contains(this); } getRootNode() { return doc; }
  }
  function fire(target: any, type: string, more: Row = {}, bubbles = true) {
    const path: any[] = []; for (let n = target; n; n = n.parentNode) path.push(n); if (path.at(-1) === doc) path.push(window);
    const e: any = { type, target, bubbles, cancelable: true, defaultPrevented: false, timeStamp: Date.now(), button: 0, isTrusted: true, ...more, preventDefault() { e.defaultPrevented = true; }, stopPropagation() { e.stop = true; }, stopImmediatePropagation() { e.stop = e.now = true; } };
    const call = (n: any, capture: boolean) => { for (const [t, f, c] of [...(n.on || [])]) if (t === type && c === capture && !e.now) { e.currentTarget = n; (f.handleEvent ? f.handleEvent(e) : f.call(n, e)); } };
    for (const n of [...path].reverse()) if (!e.stop) call(n, true);
    for (const n of bubbles ? path : [target]) if (!e.stop) call(n, false);
    return e;
  }
  doc = new El(9, '#document');
  const html = new El(1, 'html'), head = new El(1, 'head'), body = new El(1, 'body'); doc.appendChild(html); html.appendChild(head); html.appendChild(body);
  const stubs: Row = {}; let made = 0;
  const stub = (s: string): any => (stubs[s] ||= { textContent: '', hidden: true, innerHTML: '', style: {}, dataset: {}, files: [], addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} }, focus() {}, click() {}, remove() {} });
  Object.assign(doc, {
    documentElement: html, head, body, activeElement: body, defaultView: window, title: '', visibilityState: 'visible', hidden: false, compatMode: 'CSS1Compat', oninput: null,
    createElement: (t: string) => new El(1, t), createElementNS: (ns: string, t: string) => Object.assign(new El(1, t), { namespaceURI: ns }), createComment: (t: string) => Object.assign(new El(8, '#comment'), { data: t }),
    createTextNode: (t: string) => Object.assign(new El(3, '#text'), { data: String(t) }), querySelectorAll: () => [], getSelection: () => null,
    // the engine's own boxes: the pop-up form is read from the HTML the engine wrote
    querySelector: (s: string) => (s === '#view' || s === '#mform [name]' ? null : s === '#mform' ? (/id="mform"/.test(stub('#mbox').innerHTML) ? { elements: [1], values: boxes(stub('#mbox').innerHTML), querySelectorAll: () => [], addEventListener() {} } : null) : stub(s)),
  });
  const win = new Target() as any;
  Object.assign(window, {
    window, document: doc, on: win.on, addEventListener: (t: string, f: any, o?: any) => window.on.push([t, f, !!(o?.capture ?? o)]), removeEventListener: (t: string, f: any) => { window.on = window.on.filter((x: any) => !(x[0] === t && x[1] === f)); },
    dispatchEvent: (e: any) => { for (const [t, f] of [...window.on]) if (t === e.type) f(e); return true; },
    Event: class { type: string; constructor(t: string) { this.type = t; } }, HashChangeEvent: class { type: string; constructor(t: string) { this.type = t; } }, HTMLIFrameElement: class {}, getSelection: () => null,
    FormData: class { all: [string, string][]; constructor(f: any) { this.all = f.values ? Object.entries(f.values) : f.elements.map((x: any) => [x.name, x.value]); } *[Symbol.iterator]() { yield* this.all; } get(k: string) { return this.all.find((x) => x[0] === k)?.[1] ?? null; } },
    MutationObserver: class { observe() {} disconnect() {} }, sessionStorage: { getItem: () => null, setItem() {} }, localStorage: { getItem: () => null, setItem() {} },
    URL: { createObjectURL: () => 'blob:', revokeObjectURL() {} }, scrollY: 0, scrollTo() {}, matchMedia: () => ({ matches: false }), location: { pathname: '/deals/D-1001', href: 'http://crm/deals/D-1001', protocol: 'http:' },
    history: { replaceState() {}, pushState() {} }, navigator: { userAgent: 'test' }, console, JSON, Math, Date, Blob, clearTimeout, clearInterval,
    setTimeout: (f: any, ms: number) => { const t = setTimeout(f, ms); t.unref?.(); return t; }, setInterval: (f: any, ms: number) => { const t = setInterval(f, ms); t.unref?.(); return t; },
  });
  const sent: { url: string; body: any }[] = [];
  window.fetch = async (url: string, o: any) => { sent.push({ url, body: o?.body ? JSON.parse(o.body) : null }); return { ok: true, json: async () => ({ notes: [], members: [] }) }; };
  return { window, doc, body, fire, stub, sent, make: () => { made++; return new El(1, 'div'); } };
}

// ---------- opens a tab the way DataBoot does ----------
async function open(db: Db, who = 'boss') {
  const access = db.tables.members.find((m) => m.id === who)!.access, sb = client(db, who), status: any[] = [], ctx = { sb, ws: WS, myMemberId: who, role: roleOf(access), access } as any;
  const { S, maps, timeline } = await load(ctx) as any; addTimeline(S, maps, await timeline);
  const sync: any = createSync(ctx, maps, (s: any) => status.push(s)), b = browser(), w = b.window;
  sync.prime(S);
  const settle = async () => { while (sync.busy()) await sleep(5); return status.at(-1); };
  const changed = () => { w.__CRM.v++; w.dispatchEvent(new w.Event('crm:change')); };
  w.__CRM_BOOT = { S, floor: { 'D-': 1003, 'L-': 2103 }, persist: (x: any) => sync.persist(x), now: sync.now, saved: sync.saved,
    refresh: (table: string, code: string) => { const r = sync.refresh?.(S, table, code); return r ? r.then((x: any) => { if (x.changed) changed(); return x; }) : null; } };
  vm.runInNewContext(ENGINE, w);
  await settle(); sb.reads.length = 0; db.log.length = 0;
  const box = b.stub('#modal'), title = () => (box.hidden ? '' : text(b.stub('#mbox').innerHTML.match(/<h2>(.*?)<\/h2>/)?.[1] ?? ''));
  const button = (act: string, data: Row = {}) => { const a: any = { dataset: { act, ...data }, closest: (s: string) => (s.includes('data-act') ? a : null), tagName: 'BUTTON', textContent: 'Edit' }; return a; };
  const press = (a: any) => b.fire({ ...a, closest: a.closest, parentNode: b.doc }, 'click', { target: a });
  const click = (act: string, data: Row = {}) => { const a = button(act, data); press(a); return a; };
  const form = (id: string, values: Row, dataset: Row = {}) => b.fire({ id, dataset, values, reset() {}, on: [], parentNode: b.doc }, 'submit');
  return {
    S: S as Row, d: S.deals[0] as Row, l: S.leads[0] as Row, sync, settle, b, w, button, press, click, form, title, status, reads: sb.reads as Read[],
    save: async () => { sync.persist(S); return settle(); },
    /** the whole pop-up as HTML, '' when none is open */ html: () => (box.hidden ? '' : b.stub('#mbox').innerHTML as string),
    shown: () => boxes(b.stub('#mbox').innerHTML),
    /** presses Edit and waits for what comes up */ async edit(kind: 'deal' | 'lead' = 'deal', id = kind === 'deal' ? 'D-1001' : 'L-2101') { const a = click('edit-' + kind, { id }); await until(() => title(), 'the form'); return a; },
    /** types in the open form and presses Save */ submit(to: Row) { form('mform', { ...boxes(b.stub('#mbox').innerHTML), ...to }); },
    back: (code = 'D-1001', table = 'deals') => w.__CRM_BOOT.refresh(table, code),
  };
}
const quiet = async (f: () => Promise<void>) => { const old = console.error; console.error = () => {}; try { await f(); } finally { console.error = old; } };
const NOTE = /Could not check for newer changes/;

// =====================================================================================
// 1. two tabs
// =====================================================================================
test('two tabs: Edit shows the newest city and use of funds, and nothing is saved by looking', async () => {
  const db = database(), a = await open(db), b = await open(db);
  await a.edit(); a.submit({ city: 'New city', use: 'New use' }); await a.settle();
  assert.equal(row(db, 'deals', 'D-1001').city, 'New city');
  db.log.length = 0;
  await b.edit();
  assert.equal(b.title(), 'Edit deal'); assert.equal(b.shown().city, 'New city'); assert.equal(b.shown().use, 'New use');
  assert.doesNotMatch(b.html(), NOTE);
  b.click('mclose'); await b.settle(); await b.save();
  assert.deepEqual(db.log, [], 'opening and closing Edit saves nothing');
});

test('two tabs, a lead: Edit shows the newest data, and nothing is saved by looking', async () => {
  const db = database(), a = await open(db), b = await open(db);
  await a.edit('lead'); a.submit({ city: 'New city', notes: 'Call <after> 5', amount: '700' }); await a.settle(); db.log.length = 0;
  await b.edit('lead');
  assert.equal(b.title(), 'Edit lead'); assert.deepEqual([b.shown().city, b.shown().notes, b.shown().amount], ['New city', 'Call <after> 5', '700']);
  b.click('mclose'); await b.save();
  assert.deepEqual(db.log, []);
});

test('everything of the deal is updated in the same objects; the timeline stays as it is', async () => {
  const db = database(); db.tables.fundings.push(fundRow('F-1'));
  db.tables.documents.push(docRow('tax', { received: true, file_name: 'tax.pdf', storage_path: 'p/tax', mime_type: 'application/pdf', size_bytes: 3 }));
  const b = await open(db), { d } = b, keep = { d, contact: d.contact, fin: d.fin, docs: d.docs, files: d.files, blobs: d.blobs, blob: d.blobs.tax, subs: d.subs, sub: d.subs[0], offers: d.offers, offer: d.offers[0], f: d.fundings[0], act: d.act, acts: JSON.stringify(d.act) };
  mate(db, 'deals', 'D-1001', { stage: 'SUB', owner_id: 'other', contact_phone: '555', monthly_revenue: 9000, product: 'Term Loan', extra: { contactRest: { dob: 'secret', ssn4: '1234' }, tags: ['hot'] } });
  mate(db, 'submissions', 'sub0', { status: 'Approved', note: 'ok' }); db.tables.submissions = db.tables.submissions.filter((r) => r.code !== 'sub1'); db.tables.submissions.push(subRow(2));
  mate(db, 'offers', 'off0', { status: 'Accepted', amount: 777 }); db.tables.offers = db.tables.offers.filter((r) => r.code !== 'off1'); db.tables.offers.unshift({ ...offerRow(2), extra: { pos: -1, termUnit: 'months' } });
  mate(db, 'documents', 'jf:dl', { received: true, file_name: 'id.pdf', storage_path: 'p/id', mime_type: 'application/pdf', size_bytes: 7, extracted: { type: 'dl', signed: null } });
  mate(db, 'fundings', 'F-1', { amount: 950, psf: 20, term_count: 9 }); db.tables.fundings.push(fundRow('F-2', { funded_at: '2026-12-20T12:00:00.000Z', amount: 1500 }));
  db.tables.activities.push({ ...db.tables.activities[0], id: 'act-2', code: 'act2', body: 'someone else' });
  const r = await b.back();
  assert.equal(r.state, 'ok'); assert.equal(r.changed, true);
  assert.deepEqual([d.stage, d.owner, d.contact.phone, d.contact.ssn4, d.contact.dob, d.fin.revenue, d.product, d.tags], ['SUB', 'other', '555', '1234', 'secret', 9000, 'Term Loan', ['hot']].map((x) => x));
  assert.deepEqual(d.subs.map((s: Row) => [s.id, s.status, s.note]), [['sub0', 'Approved', 'ok'], ['sub2', 'Submitted', '']]);
  assert.deepEqual(d.offers.map((o: Row) => [o.id, o.status, o.amount]), [['off2', 'Pending', 100], ['off0', 'Accepted', 777]], 'at its own place in the list');
  assert.equal(d.docs.dl, true); assert.equal(d.files.dl, 'id.pdf'); assert.equal(d.blobs.dl.id, 'p/id'); assert.equal(d.blobs.dl.ai.type, 'dl');
  assert.deepEqual(d.fundings.map((f: Row) => [f.id, f.amount, f.psf, f.termCount]), [['F-1', 950, 20, 9], ['F-2', 1500, null, 6]]); assert.equal(d.funding, d.fundings[1]);
  assert.deepEqual([b.S.deals[0] === keep.d, d.contact === keep.contact, d.fin === keep.fin, d.docs === keep.docs, d.files === keep.files, d.blobs === keep.blobs, d.blobs.tax === keep.blob, d.subs === keep.subs, d.subs[0] === keep.sub, d.offers === keep.offers, d.offers[1] === keep.offer, d.fundings[0] === keep.f, d.act === keep.act], Array(13).fill(true));
  assert.equal(JSON.stringify(d.act), keep.acts);
  await b.save(); assert.deepEqual(db.log, [], 'the newest data is not saved back');
  assert.equal((await b.back()).changed, false, 'the same again changes nothing');
});

test('an older deal that has a funding but no list of fundings keeps it', async () => {
  const db = database(); db.tables.fundings.push(fundRow('D-1001')); const b = await open(db), f = b.d.funding; delete b.d.fundings; delete f.id;
  mate(db, 'fundings', 'D-1001', { amount: 950 }); await b.back(); assert.equal(b.d.funding, f); assert.equal(f.amount, 950); assert.deepEqual(b.d.fundings, [f]);
  await b.save(); assert.deepEqual(db.log, []); assert.equal(db.tables.fundings.length, 1);
});

test('only this one record is read, never a list', async () => {
  const db = database(), b = await open(db);
  await b.edit(); assert.deepEqual(b.reads.map((r) => r.table).sort(), ['deals', 'documents', 'fundings', 'offers', 'submissions']);
  for (const r of b.reads) assert.equal(r.table === 'deals' ? r.where.id : r.where.deal_id, 'deals-D-1001', r.table + ' is read for this deal only');
  b.click('mclose'); b.reads.length = 0;
  await b.edit('lead'); assert.deepEqual(b.reads.map((r) => [r.table, r.where.id, r.rows]), [['leads', 'leads-L-2101', 1]]);
});

test('a role without commissions reads the fundings without them, as on opening', async () => {
  const db = database(), b = await open(db, 'rep'); const { commission: _c, points: _p, psf: _f, ...f } = fundRow('F-1'); db.tables.fundings_team.push(f);
  await b.edit(); assert.ok(b.reads.some((r) => r.table === 'fundings_team')); assert.ok(!b.reads.some((r) => r.table === 'fundings'));
  assert.equal(b.d.fundings[0].amount, 900); assert.equal(b.d.fundings[0].commission, null);
  b.click('mclose'); await b.save(); assert.deepEqual(db.log, []);
});

test('a lender or teammate added after this tab opened: nothing wrong is shown as changed or saved', async () => {
  const db = database(), b = await open(db);
  db.tables.lenders.push(lenderRow(9)); db.tables.members.push({ ...db.tables.members[3], id: 'newbie', legacy_key: 'newbie', name: 'newbie' });
  db.tables.submissions.push(subRow(9)); db.tables.offers.push(offerRow(9)); mate(db, 'submissions', 'sub0', { lender_id: 'lenders-LN9' }); mate(db, 'deals', 'D-1001', { owner_id: 'newbie', city: 'X' });
  await b.edit(); assert.equal(b.shown().city, 'X'); assert.deepEqual(b.d.subs.map((s: Row) => s.id), ['sub0', 'sub1']);
  b.submit({ city: 'Y' }); await b.settle();
  const r = row(db, 'deals', 'D-1001'); assert.deepEqual([r.city, r.owner_id, r.extra.subsUnlinked, r.extra.offersUnlinked], ['Y', 'newbie', undefined, undefined]);
  assert.equal(row(db, 'submissions', 'sub0').lender_id, 'lenders-LN9'); assert.equal(db.tables.submissions.length, 3); assert.equal(db.tables.offers.length, 3);
});

// =====================================================================================
// 2. changes made here
// =====================================================================================
test('changes made here and not saved yet stay; the other fields are updated', async () => {
  const db = database(), b = await open(db), { d } = b;
  d.business = 'Mine'; d.contact.email = 'mine@x'; d.fin.fico = 700; d.subs[0].note = 'mine'; d.docs.app = true; d.tag = 'mine'; d.subs.push({ id: 'subnew', lender: 'LN2', date: Date.now(), status: 'Submitted', note: '' }); d.offers.splice(1, 1);
  mate(db, 'deals', 'D-1001', { business: 'Theirs', city: 'Theirs', contact_email: 'theirs', contact_phone: 'theirs', fico: 800, positions: 3, extra: { tag: 'theirs', other: 'theirs' } });
  mate(db, 'submissions', 'sub0', { note: 'theirs', status: 'Approved' }); mate(db, 'documents', 'jf:app', { file_name: 'app.pdf', storage_path: 'p/app', mime_type: 'application/pdf', size_bytes: 1 });
  await b.back();
  const seen = () => [d.business, d.city, d.contact.email, d.contact.phone, d.fin.fico, d.fin.positions, d.tag, d.other, d.subs[0].note, d.subs[0].status, d.docs.app, d.files.app];
  const want = ['Mine', 'Theirs', 'mine@x', 'theirs', 700, 3, 'mine', 'theirs', 'mine', 'Approved', true, 'app.pdf'];
  assert.deepEqual(seen(), want); assert.deepEqual(d.subs.map((s: Row) => s.id), ['sub0', 'sub1', 'subnew']); assert.deepEqual(d.offers.map((o: Row) => o.id), ['off0'], 'deleted here: it does not come back');
  assert.equal((await b.save()).state, 'saved');
  const r = row(db, 'deals', 'D-1001'), s = row(db, 'submissions', 'sub0'), doc = row(db, 'documents', 'jf:app');
  assert.deepEqual([r.business, r.city, r.contact_email, r.contact_phone, r.fico, r.positions, r.extra.tag, r.extra.other, s.note, s.status, doc.received, doc.file_name], want);
  assert.ok(row(db, 'submissions', 'subnew')); assert.ok(!row(db, 'offers', 'off1'));
  await b.back(); assert.deepEqual(seen(), want);
});

test('a lead: changes not saved yet stay, the others are updated', async () => {
  const db = database(), b = await open(db); b.l.phone = 'mine';
  mate(db, 'leads', 'L-2101', { phone: 'theirs', notes: 'theirs', status: 'Qualified', owner_id: 'other', extra: { owner: 'other', hot: 1 } });
  await b.back('L-2101', 'leads'); assert.deepEqual([b.l.phone, b.l.notes, b.l.status, b.l.owner, b.l.hot], ['mine', 'theirs', 'Qualified', 'other', 1]);
  await b.save(); const r = row(db, 'leads', 'L-2101'); assert.deepEqual([r.phone, r.notes, r.status, r.owner_id, r.extra.hot], ['mine', 'theirs', 'Qualified', 'other', 1]);
});

test('a change that is being saved right now stays, and a save in the middle of checking does not mix things up', async () => {
  const db = database(), b = await open(db), { d } = b; db.slowSave = 150;
  d.city = 'Mine'; b.sync.persist(b.S); await sleep(430);   // the save is on its way
  mate(db, 'deals', 'D-1001', { contact_phone: 'theirs' });
  assert.equal((await b.back()).state, 'ok'); assert.deepEqual([d.city, d.contact.phone], ['Mine', 'theirs']);
  db.slow = 300; d.use = 'Mine too'; b.sync.persist(b.S);
  const r = b.back(); await sleep(50); d.state = 'NY'; b.sync.persist(b.S);   // changed while the answer is on its way
  await r; assert.deepEqual([d.city, d.use, d.state, d.contact.phone], ['Mine', 'Mine too', 'NY', 'theirs']);
  db.slow = db.slowSave = 0; assert.equal((await b.settle()).state, 'saved'); await b.save();
  const x = row(db, 'deals', 'D-1001'); assert.deepEqual([x.city, x.use_of_funds, x.state, x.contact_phone], ['Mine', 'Mine too', 'NY', 'theirs']);
});

// =====================================================================================
// 3. an open form
// =====================================================================================
test('someone else changes a field while my form is open: the form stays as it is, and both changes stay', async () => {
  const db = database(), b = await open(db);
  await b.edit(); const before = b.html();
  mate(db, 'deals', 'D-1001', { contact_phone: '555', industry: 'Childcare', amount: 9999, use_of_funds: 'Theirs' });
  await b.back(); assert.equal(b.html(), before, 'an open form is never changed'); assert.equal(b.d.contact.phone, '555');
  const contact = b.d.contact; b.submit({ city: 'Mine', use: 'Mine' }); await b.settle();
  const r = row(db, 'deals', 'D-1001'); assert.deepEqual([r.city, r.use_of_funds, r.contact_phone, r.industry, r.amount], ['Mine', 'Mine', '555', 'Childcare', 9999]);
  assert.equal(b.d.contact, contact); assert.equal(r.extra.contactRest.dob, 'secret', 'the other contact details stay'); assert.equal(r.contact_title, '', 'a suggested value nobody chose is not saved');
});

test('the same for a lead', async () => {
  const db = database(), b = await open(db); await b.edit('lead');
  mate(db, 'leads', 'L-2101', { status: 'Qualified', amount: 50, notes: 'theirs' }); await b.back('L-2101', 'leads');
  b.submit({ phone: '123' }); await b.settle(); const r = row(db, 'leads', 'L-2101'); assert.deepEqual([r.phone, r.status, r.amount, r.notes], ['123', 'Qualified', 50, 'theirs']);
});

test('Edit funding sends only what was changed in the form', async () => {
  const db = database(); db.tables.fundings.push(fundRow('F-1')); const b = await open(db);
  b.click('edit-fund', { id: 'D-1001', f: 'F-1' }); assert.match(b.title(), /^Edit funding/);
  mate(db, 'fundings', 'F-1', { amount: 1234, term_count: 12, commission_paid: true }); await b.back(); assert.equal(b.d.fundings[0].amount, 1234);
  b.submit({ psf: '20' }); await until(() => b.b.sent.some((x) => x.url === '/api/fundings/edit'), 'the request');
  assert.deepEqual(b.b.sent.find((x) => x.url === '/api/fundings/edit')!.body, { code: 'F-1', changes: { psf: 20 } });
});

test('a new deal and a new lead are still saved with every field of the form', async () => {
  const db = database(), b = await open(db);
  b.click('new-deal'); b.submit({ business: 'Fresh', amount: '5', cname: 'Bo' }); b.click('new-lead'); b.submit({ business: 'Fresh lead', name: 'Al', phone: '1' }); await b.settle();
  const d = db.tables.deals.at(-1)!, l = db.tables.leads.at(-1)!; assert.deepEqual([d.business, d.amount, d.contact_name, d.contact_title, d.state, d.product, d.source], ['Fresh', 5, 'Bo', 'Owner', 'MA', 'MCA', 'Website form']);
  assert.deepEqual([l.business, l.name, l.phone, l.status, l.state, l.amount], ['Fresh lead', 'Al', '1', 'New', 'MA', 0]);
});

// =====================================================================================
// 4. slow, failed, pressed twice, moved on
// =====================================================================================
for (const kind of ['deal', 'lead'] as const) test(`slow connection (${kind}): after 2 seconds the form opens with what we have and a note, and a late answer changes nothing`, async () => {
  const db = database(), b = await open(db), table = kind + 's', rec = kind === 'deal' ? b.d : b.l; db.slow = 2400; mate(db, table, kind === 'deal' ? 'D-1001' : 'L-2101', { city: 'New city' });
  const t = Date.now(), a = await b.edit(kind), took = Date.now() - t;
  assert.ok(took >= 1900 && took < 2300, `opened after ${took} ms`); assert.match(b.html(), NOTE); assert.equal(b.shown().city, 'Old city'); assert.equal(a.textContent, 'Edit');
  const before = b.html(); await sleep(700); assert.equal(b.html(), before); assert.equal(rec.city, 'Old city');
  db.slow = 0; b.click('mclose'); await b.edit(kind); assert.doesNotMatch(b.html(), NOTE); assert.equal(b.shown().city, 'New city');
});

for (const kind of ['deal', 'lead'] as const) test(`failed connection (${kind}): the form opens with what we have and a note, and saving still works`, async () => {
  const db = database(), b = await open(db); db.down = (_t, op) => op === 'select';
  const a = await b.edit(kind); assert.match(b.html(), NOTE); assert.equal(a.textContent, 'Edit'); db.down = undefined;
  b.submit({ city: 'Mine' }); await b.settle(); assert.equal(row(db, kind + 's', kind === 'deal' ? 'D-1001' : 'L-2101').city, 'Mine');
});

test('only a part of the deal fails to load: nothing is updated halfway', async () => {
  const db = database(), b = await open(db); mate(db, 'deals', 'D-1001', { city: 'New' }); db.down = (t, op) => t === 'offers' && op === 'select';
  const before = JSON.stringify(b.d); await b.edit(); assert.match(b.html(), NOTE); assert.equal(JSON.stringify(b.d), before);
});

test('"Checking…" shows on the button while waiting, and a second click does nothing', async () => {
  for (const how of ['ok', 'failed', 'deleted'] as const) {
    const db = database(), b = await open(db); db.slow = 60; if (how === 'failed') db.down = (t) => t === 'deals'; if (how === 'deleted') db.tables.deals.shift();
    const a = b.button('edit-deal', { id: 'D-1001' }); b.press(a); assert.equal(a.textContent, 'Checking…'); assert.equal(b.title(), '');
    b.press(a); await until(() => b.title(), 'the form'); assert.equal(a.textContent, 'Edit', how);
    if (how === 'ok') assert.equal(b.reads.filter((r) => r.table === 'deals').length, 1, 'asked once');
    b.click('mclose'); await sleep(150); assert.equal(b.title(), '', 'one form, not two');
  }
});

test('someone who already moved on gets no form in between', async () => {
  const db = database(), b = await open(db); db.slow = 60;
  let a = b.click('edit-deal', { id: 'D-1001' }); b.click('new-task'); const before = b.html(); assert.match(b.title(), /New task/); await sleep(200); assert.equal(b.html(), before, 'the form that was opened meanwhile stays'); assert.equal(a.textContent, 'Edit');
  b.click('mclose'); a = b.click('edit-deal', { id: 'D-1001' }); b.w.location.pathname = '/tasks'; await sleep(200); assert.equal(b.title(), ''); assert.equal(a.textContent, 'Edit');
  const one = b.click('edit-lead', { id: 'L-2101' }); await sleep(10); const two = b.click('edit-lead', { id: 'L-2102' }); await until(() => b.title(), 'the form'); await sleep(100); assert.equal(b.shown().name, 'Lead 1', 'the last one pressed'); assert.deepEqual([one.textContent, two.textContent], ['Edit', 'Edit']);
});

// =====================================================================================
// 5. new, deleted, no access
// =====================================================================================
test('a brand new deal or lead that is not in the database yet: the form opens straight away', async () => quiet(async () => {
  const db = database(), b = await open(db); db.down = (_t, op) => op === 'upsert';
  b.click('new-deal'); b.submit({ business: 'Fresh', cname: 'Bo' }); b.click('new-lead'); b.submit({ business: 'Fresh lead', name: 'Al' }); b.reads.length = 0;
  let a = b.click('edit-deal', { id: 'D-1004' }); assert.equal(b.title(), 'Edit deal'); assert.equal(b.shown().business, 'Fresh'); assert.equal(a.textContent, 'Edit'); assert.doesNotMatch(b.html(), NOTE); b.click('mclose');
  a = b.click('edit-lead', { id: 'L-2104' }); assert.equal(b.title(), 'Edit lead'); assert.equal(b.shown().name, 'Al'); assert.equal(a.textContent, 'Edit');
  assert.equal(b.back('D-1004'), null); assert.deepEqual(b.reads, [], 'nothing is read for it');
  b.submit({ phone: '1' }); await sleep(450); db.down = undefined; await b.save(); assert.equal(db.tables.deals.at(-1)!.business, 'Fresh'); assert.equal(db.tables.leads.at(-1)!.phone, '1');
}));

for (const kind of ['deal', 'lead'] as const) test(`deleted by someone else (${kind}), and we are sure: a clear message, no form, and it is not brought back`, async () => quiet(async () => {
  const db = database(), b = await open(db, 'mgr'), table = kind + 's', rec = kind === 'deal' ? b.d : b.l; rec.city = 'not saved yet'; db.tables[table].shift();
  const a = await b.edit(kind); assert.doesNotMatch(b.html(), /name="business"/); assert.match(b.html(), new RegExp(`This ${kind} was deleted by someone else`)); assert.doesNotMatch(b.html(), /no longer have access/); assert.equal(a.textContent, 'Edit');
  b.click('mclose'); await b.save(); rec.city = 'again'; await b.save(); assert.equal(db.tables[table].length, 2); assert.deepEqual(db.log.filter((x) => x.table === table), []);
}));

for (const kind of ['deal', 'lead'] as const) test(`no access any more (${kind}), or deleted: we cannot tell, so it is said, no form opens, and it works again when access comes back`, async () => quiet(async () => {
  const db = database(), b = await open(db, 'rep'), table = kind + 's', code = kind === 'deal' ? 'D-1001' : 'L-2101'; mate(db, table, code, { owner_id: 'other' });
  await b.edit(kind); assert.doesNotMatch(b.html(), /name="business"/); assert.match(b.html(), new RegExp(`This ${kind} was deleted, or you no longer have access to it`)); b.click('mclose');
  mate(db, table, code, { owner_id: 'rep', city: 'Newest' });
  await b.edit(kind); assert.equal(b.title(), 'Edit ' + kind); assert.equal(b.shown().city, 'Newest'); b.submit({ city: 'Mine' }); assert.equal((await b.settle()).state, 'saved'); assert.equal(row(db, table, code).city, 'Mine', 'and it is saved again');
}));

// =====================================================================================
// 6. the deal page: typing is never lost
// =====================================================================================
async function page(db: Db, tab: string, who = 'boss') {
  const t = await open(db, who), { b, w } = t, g = globalThis as any;
  for (const k of ['window', 'document', 'FormData', 'MutationObserver', 'sessionStorage', 'localStorage', 'fetch', 'location', 'history']) Object.defineProperty(g, k, { value: k === 'window' ? w : w[k], configurable: true, writable: true });
  const { createElement } = await import('react'), { createRoot } = await import('react-dom/client');
  const { DealPage } = await import('../components/pages/DealPage.tsx' as string), { SessionProvider } = await import('../components/auth/SessionProvider.tsx' as string);
  const at = b.make(); b.body.appendChild(at); const reactRoot = createRoot(at as any);
  const access = people[who], draw = (id = 'D-1001') => reactRoot.render(createElement(SessionProvider, { value: { memberId: who, access, role: roleOf(access) } } as any, createElement(DealPage, { id })));
  w.__CRM.ui.openDeal('D-1001'); t.click('tab', { v: tab }); draw();
  const find = (s: string) => at.all().find((x: any) => x.nodeType === 1 && x.matches(s)) as any;
  await until(() => find('main'), 'the page'); await sleep(60);
  return { ...t, find, draw, text: () => at.textContent as string, close: () => reactRoot.unmount(),
    /** leaves the tab and comes back to it */ async comeBack() { b.doc.visibilityState = 'hidden'; b.fire(b.doc, 'visibilitychange'); await sleep(5); const n = t.reads.length; b.doc.visibilityState = 'visible'; b.fire(b.doc, 'visibilitychange'); await until(() => t.reads.length > n, 'the check'); await sleep(60); },
    type(box: any, v: string) { box.focus(); box.value = v; box.selectionStart = box.selectionEnd = 3; b.fire(box, 'input'); } };
}

test('deal page: opening it and coming back to the tab show the newest data, leaving the tab asks nothing', async () => {
  const db = database(), p = await page(db, 'overview'); assert.ok(p.reads.some((r) => r.table === 'deals'), 'checked on opening');
  mate(db, 'deals', 'D-1001', { city: 'Newtown', stage: 'SUB', owner_id: 'other' }); await p.comeBack();
  assert.match(p.text(), /Newtown/); assert.equal(p.find('select[data-act="stage"]').value, 'SUB'); assert.equal(p.find('select[data-act="owner"]').value, 'other');
  p.reads.length = 0; p.b.doc.visibilityState = 'hidden'; p.b.fire(p.b.doc, 'visibilitychange'); await sleep(30); assert.deepEqual(p.reads, []);
  p.b.doc.visibilityState = 'visible'; mate(db, 'deals', 'D-1002', { city: 'Otherville' }); p.w.location.pathname = '/deals/D-1002'; p.draw('D-1002'); await until(() => /Otherville/.test(p.text()), 'the other deal');
  db.tables.deals = db.tables.deals.filter((r) => r.code !== 'D-1002'); await p.comeBack(); assert.match(p.text(), /was deleted by someone else/); db.slow = 80; p.draw('D-1003'); await sleep(40); assert.doesNotMatch(p.text(), /was deleted/, 'not said about the next deal'); db.slow = 0; await sleep(200);
  await p.save(); assert.deepEqual(db.log, []); p.close(); p.reads.length = 0; p.b.fire(p.b.doc, 'visibilitychange'); await sleep(30); assert.deepEqual(p.reads, [], 'a closed page asks nothing');
});

test('deal page: a note that is being typed keeps its text and the cursor during an update', async () => {
  const db = database(), p = await page(db, 'activity'), box = p.find('input[name="text"]'), kind = p.find('select[name="type"]'); kind.value = 'Call'; p.type(box, 'Spoke to Ann, she');
  mate(db, 'deals', 'D-1001', { city: 'Newtown', stage: 'SUB', owner_id: 'other', monthly_revenue: 1 }); db.tables.submissions.push(subRow(2)); await p.comeBack();
  assert.match(p.text(), /Newtown/, 'the page is updated');
  assert.equal(p.find('input[name="text"]'), box, 'the same box'); assert.deepEqual([box.value, box.selectionStart, box.selectionEnd, kind.value], ['Spoke to Ann, she', 3, 3, 'Call']); assert.equal(p.b.doc.activeElement, box, 'the cursor stays in it');
  db.down = (_t, op) => op === 'select'; await p.comeBack(); assert.match(p.text(), NOTE); assert.equal(box.value, 'Spoke to Ann, she'); assert.equal(p.b.doc.activeElement, box); db.down = undefined; await p.comeBack(); assert.doesNotMatch(p.text(), NOTE);
  db.tables.deals.shift(); await p.comeBack(); assert.match(p.text(), /This deal was deleted by someone else/); assert.equal(p.find('input[name="text"]'), box); assert.equal(box.value, 'Spoke to Ann, she'); assert.equal(p.b.doc.activeElement, box); p.close();
});

test('deal page, Underwriting: typing stays, a field someone else changed is not sent back, and an untouched form is updated', async () => {
  const db = database(), p = await page(db, 'underwriting'), box = () => p.find('input[name="revenue"]'), other = () => p.find('input[name="adb"]');
  mate(db, 'deals', 'D-1001', { avg_daily_balance: 60 }); await p.comeBack(); assert.equal(other().value, '60', 'nobody is typing: updated');
  const one = box(); p.type(one, '650'); mate(db, 'deals', 'D-1001', { avg_daily_balance: 70, monthly_revenue: 800, city: 'Newtown' }); await p.comeBack();
  assert.match(p.text(), /Newtown/); assert.equal(box(), one); assert.equal(one.value, '650'); assert.equal(p.b.doc.activeElement, one);
  one.blur(); await sleep(20); assert.equal(box().value, '650', 'also after leaving the box');
  p.b.fire(p.find('form'), 'submit'); await p.settle(); await sleep(20);
  const r = row(db, 'deals', 'D-1001'); assert.deepEqual([r.monthly_revenue, r.avg_daily_balance], [650, 70]); assert.deepEqual([box().value, other().value], ['650', '70'], 'after saving the form shows everything');
  box().focus(); mate(db, 'deals', 'D-1001', { fico: 777 }); await p.comeBack(); const held = box(); assert.equal(p.b.doc.activeElement, held, 'the cursor is in it, nothing typed: it stays'); held.blur(); await sleep(20); assert.equal(p.find('input[name="fico"]').value, '777', 'updated after leaving the form'); p.close();
});

test('deal page: a list that is open stays open, and shows the newest value once it is closed', async () => {
  const db = database(), p = await page(db, 'overview'), stage = p.find('select[data-act="stage"]'); stage.focus(); p.b.fire(stage, 'pointerdown');
  mate(db, 'deals', 'D-1001', { stage: 'SUB' }); await p.comeBack(); assert.equal(p.find('select[data-act="stage"]'), stage, 'the same list'); assert.equal(p.b.doc.activeElement, stage); assert.equal(stage.value, 'NEW'); stage.blur(); await sleep(10); assert.equal(stage.value, 'SUB');
  stage.focus(); p.b.fire(stage, 'pointerdown'); stage.value = 'CON'; p.b.fire(stage, 'change'); await p.settle(); assert.equal(row(db, 'deals', 'D-1001').stage, 'CON'); assert.equal(stage.value, 'CON');
  p.b.fire(stage, 'pointerdown'); mate(db, 'deals', 'D-1001', { stage: 'SUB' }); await p.comeBack(); assert.equal(stage.value, 'CON'); stage.value = 'NEW'; p.b.fire(stage, 'change'); await p.settle(); assert.equal(row(db, 'deals', 'D-1001').stage, 'NEW', 'the choice made in the open list counts'); assert.equal(stage.value, 'NEW');
  mate(db, 'deals', 'D-1001', { stage: 'DEC' }); await p.comeBack(); assert.equal(p.find('select[data-act="stage"]').value, 'DEC', 'chosen and done: it follows again'); p.close();
});
