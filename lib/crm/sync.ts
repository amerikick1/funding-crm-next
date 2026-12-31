'use client';
/* eslint-disable @typescript-eslint/no-explicit-any */
// Database sync for the CRM.
//
// The CRM's screens work on one in-memory object `S` (the original app's state). This module:
//   load()    reads the workspace from Supabase and builds `S` in exactly the shape the app expects;
//   persist() runs after every save(): it maps `S` to table rows, compares them with what the
//             database already has, and writes only the rows that changed (insert/update/delete).
// Row Level Security still applies, so an agent only loads and writes their own leads and deals.
//
// Each synced table has `code` (the app's own id, e.g. D-1001) and `extra` (every field of the app
// record that has no column of its own), so a load → save round trip loses nothing.

import { canMoney, canWrite, isGlobal, type Access } from '@/lib/crm/access';
import type { SupabaseClient } from '@supabase/supabase-js';

type Sb = SupabaseClient<any, any, any>;
type Obj = Record<string, any>;
export type SyncStatus = { state: 'idle' | 'saving' | 'saved' | 'error'; message?: string; at?: number };

// How many tables are read at the same time while the CRM opens (26 at once spiked the free database's memory).
export const READS_AT_ONCE = 4;

const DOC_KEYS = ['app', 'bs1', 'bs2', 'bs3', 'dl', 'vc', 'eq', 'tax', 'pl', 'ds', 'ar', 'stips'];
const isBsKey = (k: string) => /^bs[0-9]+$/.test(k);
const KNOWN_TOP = ['v', 'settings', 'team', 'stages', 'lenders', 'deals', 'leads', 'tasks', 'intake', 'convos', 'calls',
  'voicemails', 'campaigns', 'ads', 'workflows', 'runs', 'rules', 'integrations', 'webhooks', 'audit', 'contacts', 'glog',
  'dnc', 'dialSet', 'numbers', 'setupFlags', 'notifRead', 'extraProducts', 'prodSet', 'imported', 'pdocs'];
const THEME_KEY = 'fundingcrm.theme';

// ---------- small helpers ----------
const iso = (ms: any) => (ms === null || ms === undefined || ms === '' || !isFinite(+ms) ? null : new Date(+ms).toISOString());
const ms = (v: any) => (v ? Date.parse(v) : 0);
const num = (v: any) => (v === null || v === undefined || v === '' || !isFinite(+v) ? null : +v);
const int = (v: any) => { const n = num(v); return n === null ? null : Math.round(n); };
const str = (v: any) => (v === null || v === undefined ? '' : String(v));
const arr = (v: any) => (Array.isArray(v) ? v.map(String) : []);
function rest(o: Obj, used: string[]): Obj { const r: Obj = {}; for (const k in o) if (!used.includes(k)) r[k] = o[k]; return r; }
function fnv(s: string) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36); }
// stable codes for app records that have no id (activity entries, audit lines, calls, ...)
function codes<T>(list: T[], base: (x: T) => string, prefix = ''): string[] {
  const seen = new Map<string, number>();
  return list.map((x) => { const b = prefix + fnv(base(x)); const n = (seen.get(b) || 0) + 1; seen.set(b, n); return n > 1 ? `${b}~${n}` : b; });
}

export const activityCodes = (d: Obj) => codes(d.act || [], (a: Obj) => `${a.t}|${a.type}|${a.by}|${a.text}`, d.id + ':');

async function all(sb: Sb, table: string, ws: string, cols = '*') {
  const out: Obj[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from(table).select(cols).eq('workspace_id', ws).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...(data as Obj[]));
    if (!data || data.length < 1000) return out;
  }
}

// The history grows forever, so the CRM opens with its newest entries only (the engine keeps the same number in memory).
export const AUDIT_LOADED = 800;
async function newestAudit(sb: Sb, ws: string) {
  const { data, error } = await sb.from('audit_log').select('*').eq('workspace_id', ws)
    .order('occurred_at', { ascending: false }).order('id', { ascending: false }).limit(AUDIT_LOADED);
  if (error) throw new Error('audit_log: ' + error.message);
  return data as Obj[];
}

// The two biggest tables (activities, documents) are read in four parts, split by id. Each part continues after the last
// id it got, so the database never walks past rows it already sent, and a row saved meanwhile cannot push another one out.
const CUTS = [null, '40000000-0000-0000-0000-000000000000', '80000000-0000-0000-0000-000000000000', 'c0000000-0000-0000-0000-000000000000', null];
const quarters = (sb: Sb, table: string, ws: string) => [0, 1, 2, 3].map((n) => async () => {
  const from = CUTS[n], to = CUTS[n + 1], out: Obj[] = [];
  for (let last = ''; ;) {
    let q = sb.from(table).select('*').eq('workspace_id', ws);
    if (last) q = q.gt('id', last); else if (from) q = q.gte('id', from);
    if (to) q = q.lt('id', to);
    const { data, error } = await q.order('id').limit(1000);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...(data as Obj[]));
    if (!data || data.length < 1000) return out;
    last = (data as Obj[])[data.length - 1].id;
  }
});
const joined = (parts: Obj[][]) => parts.flat().sort((a, b) => ms(a.created_at) - ms(b.created_at));

// Starts the reads in the given order, at most READS_AT_ONCE at a time; one promise per read, so nobody has to wait for all of them
function queue<T>(jobs: (() => Promise<T>)[]): Promise<T>[] {
  const waiting: (() => Promise<void>)[] = [];
  const out = jobs.map((job) => new Promise<T>((ok, no) => { waiting.push(() => job().then(ok, no)); }));
  const lane = async () => { for (let next = waiting.shift(); next; next = waiting.shift()) await next(); };
  for (let i = 0; i < READS_AT_ONCE; i++) lane();
  return out;
}

// ---------- deal timelines (read last, after the CRM can already open) ----------
const timelineReads = (ctx: SyncCtx) => quarters(ctx.sb, canMoney(ctx) ? 'activities' : 'activities_team', ctx.ws);
// answers only when every part has finished, so a retry never adds reads on top of ones still running
async function wholeTimeline(parts: Promise<Obj[]>[]): Promise<Obj[]> {
  const done = await Promise.allSettled(parts);
  for (const p of done) if (p.status === 'rejected') throw p.reason;
  return joined(done.map((p) => (p as PromiseFulfilledResult<Obj[]>).value));
}
export const readTimeline = (ctx: SyncCtx) => wholeTimeline(queue(timelineReads(ctx)));

/** Adds the timeline rows to the deals. An entry made on this page meanwhile may already be among the rows (same database id
 *  or same code): it stays the same object and is not added again. Safe to run twice. */
export function addTimeline(S: Obj, maps: Maps, rows: Obj[]) {
  const byDeal = new Map<string, Obj[]>();
  for (const r of rows) if (r.deal_id) { const l = byDeal.get(r.deal_id); if (l) l.push(r); else byDeal.set(r.deal_id, [r]); }
  const byPos = (a: Obj, b: Obj) => (a.extra?.pos ?? 0) - (b.extra?.pos ?? 0);
  for (const d of S.deals as Obj[]) {
    const own: Obj[] = d.act || [], cs = activityCodes(d);
    const byId = new Map(own.filter((a) => a.dbId).map((a) => [a.dbId, a])), byCode = new Map(own.map((a, i) => [cs[i], a] as const).filter(([, a]) => !a.dbId));
    const add: Obj[] = [];
    for (const r of timeline(byDeal.get(maps.deal.get(d.id) || '') || [], byPos)) {
      if (byId.has(r.id)) continue;
      const mine = r.code ? byCode.get(r.code) : undefined;
      if (mine) { mine.dbId = r.id; continue; }
      const { pos: _p, by, ...e } = r.extra || {};
      add.push({ ...e, dbId: r.id, t: ms(r.occurred_at), type: r.kind, by: by ?? (r.actor_id ? maps.memberKey.get(r.actor_id) ?? '' : ''), text: r.body });
    }
    if (add.length) d.act = [...own, ...add].sort((a, b) => (b.t || 0) - (a.t || 0));
  }
}

// ---------- id maps (app id <-> database uuid) ----------
type Maps = { member: Map<string, string>; memberKey: Map<string, string>; lender: Map<string, string>; lenderCode: Map<string, string>;
  deal: Map<string, string>; dealCode: Map<string, string>; lead: Map<string, string>; withAccount: Set<string> };
const newMaps = (): Maps => ({ member: new Map(), memberKey: new Map(), lender: new Map(), lenderCode: new Map(), deal: new Map(), dealCode: new Map(), lead: new Map(), withAccount: new Set() });

export type SyncCtx = { sb: Sb; ws: string; myMemberId: string; role: 'owner' | 'agent'; access: Access };

// Deal timeline: entries made in the CRM keep their saved order; emails read from Gmail (which have
// no place in that order) are slotted in by date, newest first like the rest of the timeline.
function timeline(rows: Obj[], byPos: (a: Obj, b: Obj) => number) {
  // newest first, so items written by the server (Gmail, sheet sync, Jotform) land on top too;
  // same-time items keep the order the app saved them in
  return [...rows].sort((a, b) => ms(b.occurred_at) - ms(a.occurred_at) || byPos(a, b));
}

// =====================================================================================
// LOAD: database -> S
// =====================================================================================
// `S` comes back with empty timelines; `timeline` brings their rows later, for addTimeline().
export async function load(ctx: SyncCtx): Promise<{ S: Obj | null; initialized: boolean; maps: Maps; timeline: Promise<Obj[]> }> {
  const { sb, ws } = ctx, money = canMoney(ctx);
  const maps = newMaps();
  const { data: w, error: we } = await sb.from('workspaces').select('*').eq('id', ws).single();
  if (we) throw new Error('workspace: ' + we.message);

  const reads = queue([
    ...quarters(sb, 'documents', ws),   // the biggest table first
    () => all(sb, 'members', ws),
    () => all(sb, 'pipeline_stages', ws),
    () => all(sb, 'workflows', ws),
    () => all(sb, 'eligibility_rules', ws),
    () => all(sb, 'integrations', ws),
    () => all(sb, 'webhooks', ws).catch(() => []),
    () => all(sb, 'phone_numbers', ws),
    () => all(sb, 'lenders', ws),
    () => all(sb, 'lender_guideline_changes', ws),
    () => all(sb, 'leads', ws),
    () => all(sb, 'deals', ws),
    () => all(sb, 'submissions', ws),
    () => all(sb, 'offers', ws),
    () => all(sb, money ? 'fundings' : 'fundings_team', ws),   // without commission and PSF unless the role may see them
    () => all(sb, 'tasks', ws),
    () => all(sb, 'contacts', ws),
    () => all(sb, 'intake_items', ws),
    () => all(sb, 'calls', ws),
    () => all(sb, 'conversations', ws),
    () => all(sb, 'campaigns', ws),
    () => all(sb, 'ads', ws),
    () => all(sb, 'automation_runs', ws).catch(() => []),
    () => newestAudit(sb, ws).catch(() => []),
    () => all(sb, 'do_not_call', ws),
    ...timelineReads(ctx)]);   // last: opening does not wait for these
  const timeline = wholeTimeline(reads.slice(-4));
  timeline.catch(() => { /* reported by whoever waits for it */ });
  const parts = await Promise.all(reads.slice(0, -4)), documents = joined(parts.slice(0, 4));
  const [members, stages, workflows, rules, integrations, webhooks, numbers, lenders, glog, leads, deals, subs, offers, fundings,
    tasks, contacts, intake, calls, convos, campaigns, ads, runs, audit, dnc] = parts.slice(4);

  for (const m of members) { const key = m.legacy_key || m.id; maps.member.set(key, m.id); maps.memberKey.set(m.id, key); if (m.user_id) maps.withAccount.add(key); }
  for (const l of lenders) { maps.lender.set(l.code, l.id); maps.lenderCode.set(l.id, l.code); }
  for (const d of deals) { maps.deal.set(d.code, d.id); maps.dealCode.set(d.id, d.code); }
  for (const l of leads) maps.lead.set(l.code, l.id);

  // a workspace that already holds any data counts as set up, so whoever logs in sees everything
  const initialized = !!w.initialized_at || deals.length > 0 || lenders.length > 0 || leads.length > 0 || members.length > 1;
  if (!initialized) return { S: null, initialized, maps, timeline };

  const mk = (id: string | null) => (id ? maps.memberKey.get(id) ?? '' : '');
  const lc = (id: string | null) => (id ? maps.lenderCode.get(id) ?? '' : '');
  const ex = (r: Obj) => { const { pos: _p, ...e } = r.extra || {}; return e; };
  const toFunding = (f: Obj) => ({ ...ex(f), id: f.code, lender: f.extra?.lender ?? lc(f.lender_id), amount: num(f.amount), date: ms(f.funded_at), points: num(f.points), commission: num(f.commission), paid: f.commission_paid,
    termCount: f.term_count ?? null, termUnit: f.term_unit ?? null, freq: f.payment_freq ?? null, type: f.funding_type ?? null, renewalDate: f.renewal_date ?? null,
    markedBy: f.marked_by ? mk(f.marked_by) : null, markedAt: ms(f.marked_at), rep: f.rep_id ? mk(f.rep_id) : '', repName: f.rep_name || '', psf: num(f.psf), source: f.source || 'manual' });
  const byPos = (a: Obj, b: Obj) => (a.extra?.pos ?? 0) - (b.extra?.pos ?? 0);
  const newest = (col: string) => (a: Obj, b: Obj) => ms(b[col]) - ms(a[col]);
  const group = (rows: Obj[], key: string) => { const g = new Map<string, Obj[]>(); for (const r of rows) { const k = r[key]; if (!g.has(k)) g.set(k, []); g.get(k)!.push(r); } return g; };
  const subsBy = group(subs, 'deal_id'), offersBy = group(offers, 'deal_id'), docsBy = group(documents, 'deal_id');
  // several fundings per deal, oldest first; d.funding stays the newest one (same object) for older code
  const fundBy = new Map<string, Obj[]>();
  for (const f of [...fundings].sort((a, b) => (ms(a.funded_at) || 0) - (ms(b.funded_at) || 0))) { const l = fundBy.get(f.deal_id) || []; l.push(f); fundBy.set(f.deal_id, l); }
  const ls = w.legacy_state || {};
  const me = members.find((m) => m.id === ctx.myMemberId);
  let theme: string | undefined; try { theme = localStorage.getItem(THEME_KEY) || undefined; } catch { /* private mode */ }

  const S: Obj = {
    ...(ls.other || {}),
    v: ls.v ?? 1,
    settings: { ...(ls.settingsRest || {}), company: w.name, user: me ? (me.legacy_key || me.id) : 'u1',
      defPoints: +w.default_points, partnerSplit: +w.partner_split, clawDays: w.clawback_days, ...(theme ? { theme } : {}) },
    team: members.filter((m) => m.active).sort(byPos).map((m) => ({ ...ex(m), id: m.legacy_key || m.id, name: m.name, color: m.color })),
    stages: stages.sort((a, b) => a.position - b.position).map((s) => ({ ...ex(s), id: s.key, name: s.name, type: s.kind, prob: +s.probability })),
    lenders: lenders.sort(byPos).map((l) => ({ ...ex(l), id: l.code, name: l.name, contact: l.contact, email: l.email, phone: l.phone,
      products: l.products, minAmt: num(l.min_amount), maxAmt: num(l.max_amount), minRev: num(l.min_revenue), minFico: l.min_fico,
      minTib: l.min_tib, maxPos: l.max_positions, noInd: l.excluded_industries, noStates: l.excluded_states, points: num(l.points),
      days: l.funding_days, active: l.active, notes: l.notes, sheetName: l.sheet_name, stage: l.stage, inactiveWhy: l.inactive_reason,
      portal: l.portal, maxNsf: l.max_nsf, minPos: l.min_positions, minAdb: num(l.min_adb), minDeposits: l.min_deposits,
      restricted: l.restricted, ...(l.tiers?.length ? { tiers: l.tiers } : {}) })),
    deals: deals.sort(byPos).map((d) => {
      const docs: Obj = { ...(d.extra?.docsRest || {}) }, files: Obj = { ...(d.extra?.filesRest || {}) }, blobs: Obj = { ...(d.extra?.blobsRest || {}) };
      for (const r of docsBy.get(d.id) || []) {
        docs[r.doc_key] = r.received; if (r.file_name !== null) files[r.doc_key] = r.file_name;
        if (r.storage_path) blobs[r.doc_key] = { id: r.storage_path, name: r.file_name || '', type: r.mime_type || '', size: r.size_bytes ?? 0, t: Date.parse(r.updated_at),
          ...(r.extracted ? { ai: { type: r.extracted.type || '', signed: r.extracted.signed ?? null } } : {}) }; // ai: Claude has read this file
      }
      const fl = (fundBy.get(d.id) || []).map(toFunding), f = fl.length ? fl[fl.length - 1] : null;
      const { docsRest: _a, filesRest: _b, blobsRest: _c, contactRest, finRest, subsUnlinked, offersUnlinked, pos: _p, ...x } = d.extra || {};
      return {
        ...x, id: d.code, business: d.business, industry: d.industry, product: d.product, amount: num(d.amount), use: d.use_of_funds,
        city: d.city, state: d.state, source: d.source, owner: d.owner_id ? mk(d.owner_id) : (x.owner ?? ''), stage: d.stage, created: ms(d.created_at),
        // last time anything on the deal changed (deal, lender lines, offers), for "last activity" and stalled alerts
        touched: Math.max(ms(d.updated_at) || 0, ...(subsBy.get(d.id) || []).map((s) => ms(s.updated_at) || 0), ...(offersBy.get(d.id) || []).map((o) => ms(o.updated_at) || 0)),
        contact: { ...(contactRest || {}), name: d.contact_name, title: d.contact_title, phone: d.contact_phone, email: d.contact_email },
        fin: { ...(finRest || {}), revenue: num(d.monthly_revenue), adb: num(d.avg_daily_balance), deposits: d.monthly_deposits, nsf: d.nsf_count,
          fico: d.fico, tib: d.tib_months, positions: d.positions, confirmed: d.financials_confirmed },
        docs, files, ...(Object.keys(blobs).length ? { blobs } : {}),
        subs: [...(subsBy.get(d.id) || []).map((s) => ({ ...ex(s), pos: s.extra?.pos ?? 0, id: s.code, lender: lc(s.lender_id), date: ms(s.submitted_at), status: s.status, note: s.note, sheetRow: s.sheet_row })), ...(subsUnlinked || [])].sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0)).map(({ pos: _p, ...s }) => s),
        offers: [...(offersBy.get(d.id) || []).map((o) => ({ ...ex(o), pos: o.extra?.pos ?? 0, id: o.code, lender: lc(o.lender_id), amount: num(o.amount), factor: num(o.factor), term: o.term, freq: o.frequency, points: num(o.points), status: o.status, date: ms(o.offered_at) })), ...(offersUnlinked || [])].sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0)).map(({ pos: _p, ...o }) => o),
        funding: f, fundings: fl,
        act: [],   // filled by addTimeline()
        ref: d.external_ref, sourceRaw: d.source_raw, agent: x.agent ?? (d.agent_name || null),
      };
    }),
    leads: leads.sort(byPos).map((l) => ({ ...ex(l), id: l.code, name: l.name, business: l.business, phone: l.phone, email: l.email, city: l.city, state: l.state,
      source: l.source, amount: num(l.amount), status: l.status, owner: l.extra?.owner ?? mk(l.owner_id), created: ms(l.created_at), notes: l.notes,
      ...(l.product !== null ? { product: l.product } : {}), ...(l.industry ? { industry: l.industry } : {}), ...(l.use_of_funds ? { use: l.use_of_funds } : {}) })),
    tasks: tasks.sort(byPos).map((t) => ({ ...ex(t), ...(t.deal_id && !t.extra?.deal ? { deal: maps.dealCode.get(t.deal_id) } : {}), id: t.code, title: t.title, due: t.due_date ?? (t.extra?.due ?? ''), owner: t.extra?.owner ?? mk(t.owner_id), done: t.done, created: ms(t.created_at), ...(t.created_by_workflow ? { auto: t.created_by_workflow } : {}) })),
    intake: intake.sort(byPos).map((i) => ({ ...ex(i), id: i.code, from: i.from_name, email: i.from_email, subject: i.subject, kind: i.kind, files: i.file_names, docKey: i.doc_key ?? '', status: i.status, received: ms(i.received_at), body: i.body })),
    convos: convos.sort(byPos).map((c) => ({ ...ex(c), id: c.code, name: c.name, phone: c.phone })),
    calls: calls.sort(newest('called_at')).map((c) => ({ ...ex(c), t: ms(c.called_at), name: c.name, phone: c.phone, outcome: c.outcome, dur: c.duration_sec, by: c.extra?.by ?? mk(c.by_member), notes: c.notes })),
    campaigns: campaigns.sort(byPos).map((c) => ({ ...ex(c), id: c.code, name: c.name })),
    ads: ads.sort(byPos).map((a) => ({ ...ex(a), id: a.code, platform: a.platform, name: a.name, source: a.source, spend: num(a.spend), active: a.active })),
    workflows: workflows.sort(byPos).map((x) => ({ ...ex(x), id: x.key, active: x.active, runs: x.run_count, last: ms(x.last_run_at) })),
    runs: runs.sort(newest('ran_at')).map((r) => ({ ...ex(r), id: r.code, wf: r.workflow_key, t: ms(r.ran_at), target: r.target, status: r.status, detail: r.detail, ...(Object.keys(r.context || {}).length ? { ctx: r.context } : {}) })),
    rules: rules.sort(byPos).map((r) => ({ ...ex(r), id: r.code, on: r.enabled, name: r.name, product: r.product, field: r.field, op: r.op, value: r.value, then: r.outcome })),
    integrations: Object.fromEntries(integrations.map((i) => [i.key, i.connected])),
    webhooks: webhooks.sort(byPos).map((h) => ({ ...ex(h), id: h.code, url: h.url, events: h.events, active: h.active })),
    audit: audit.sort(newest('occurred_at')).map((a) => ({ ...ex(a), t: ms(a.occurred_at), by: a.extra?.by ?? mk(a.actor_id), text: a.action })),
    contacts: contacts.sort(byPos).map((c) => ({ ...ex(c), id: c.code, type: c.kind, name: c.name, co: c.company, phone: c.phone, email: c.email, created: ms(c.created_at), notes: c.notes })),
    glog: glog.sort(newest('created_at')).map((g) => ({ ...ex(g), t: ms(g.created_at), lender: lc(g.lender_id), by: g.extra?.by ?? mk(g.changed_by), changes: g.changes })),
    dnc: dnc.sort((a, b) => ms(a.created_at) - ms(b.created_at)).map((x) => x.phone),
    dialSet: w.dial_settings, numbers: numbers.sort(byPos).map((n) => ({ ...ex(n), id: n.code, num: n.number, label: n.label, def: n.is_default })),
    setupFlags: w.setup_flags || {},
    notifRead: ls.notifRead ?? [], extraProducts: ls.extraProducts ?? [], prodSet: ls.prodSet ?? {}, imported: ls.imported ?? [],
    voicemails: ls.voicemails ?? [], ...(ls.pdocs ? { pdocs: ls.pdocs } : {}),
  };
  return { S, initialized, maps, timeline };
}

// =====================================================================================
// S -> rows, per table, in write order (parents before children)
// =====================================================================================
type Spec = { table: string; conflict: string; key: string; rows: (S: Obj, m: Maps, c: SyncCtx) => Obj[]; insertOnly?: boolean; plainForAgent?: boolean; ownerOnly?: boolean; softDelete?: boolean; keepRemoved?: boolean; returning?: (rows: Obj[], m: Maps) => void };

const SPECS: Spec[] = [
  { table: 'members', conflict: 'workspace_id,legacy_key', key: 'legacy_key', ownerOnly: true, softDelete: true,
    rows: (S, m, c) => (S.team || []).map((u: Obj, pos: number) => ({ workspace_id: c.ws, legacy_key: u.id, name: str(u.name) || 'Team member', color: u.color || '#2f6bff', active: true, extra: { ...rest(u, ['id', 'name', 'color']), pos } }))
      .filter((r: Obj) => !m.withAccount.has(r.legacy_key)),   // people with an account keep their own name and colour
    returning: (rows, m) => rows.forEach((r) => { m.member.set(r.legacy_key, r.id); m.memberKey.set(r.id, r.legacy_key); }) },
  { table: 'pipeline_stages', conflict: 'workspace_id,key', key: 'key', ownerOnly: true,
    rows: (S, _m, c) => (S.stages || []).map((s: Obj, i: number) => ({ workspace_id: c.ws, key: s.id, name: str(s.name), kind: s.type, probability: +s.prob || 0, position: i + 1, extra: rest(s, ['id', 'name', 'type', 'prob']) })) },
  { table: 'workflows', conflict: 'workspace_id,key', key: 'key', ownerOnly: true,
    rows: (S, _m, c) => (S.workflows || []).map((w: Obj, pos: number) => ({ workspace_id: c.ws, key: w.id, active: !!w.active, run_count: int(w.runs) || 0, last_run_at: w.last ? iso(w.last) : null, extra: { ...rest(w, ['id', 'active', 'runs', 'last']), pos } })) },
  { table: 'eligibility_rules', conflict: 'workspace_id,code', key: 'code', ownerOnly: true,
    rows: (S, _m, c) => (S.rules || []).map((r: Obj, pos: number) => ({ workspace_id: c.ws, code: r.id, enabled: !!r.on, name: str(r.name), product: str(r.product) || 'All products', field: str(r.field), op: str(r.op), value: str(r.value), outcome: str(r.then), extra: { ...rest(r, ['id', 'on', 'name', 'product', 'field', 'op', 'value', 'then']), pos } })) },
  { table: 'integrations', conflict: 'workspace_id,key', key: 'key', ownerOnly: true,
    rows: (S, _m, c) => Object.entries(S.integrations || {}).map(([k, v]) => ({ workspace_id: c.ws, key: k, connected: !!v })) },
  { table: 'webhooks', conflict: 'workspace_id,code', key: 'code', ownerOnly: true,
    rows: (S, _m, c) => (S.webhooks || []).map((h: Obj, pos: number) => ({ workspace_id: c.ws, code: h.id, url: str(h.url), events: arr(h.events), active: h.active !== false, extra: { ...rest(h, ['id', 'url', 'events', 'active']), pos } })) },
  { table: 'phone_numbers', conflict: 'workspace_id,code', key: 'code', ownerOnly: true,
    rows: (S, _m, c) => (S.numbers || []).map((n: Obj, pos: number) => ({ workspace_id: c.ws, code: n.id, number: str(n.num), label: str(n.label), is_default: !!n.def, extra: { ...rest(n, ['id', 'num', 'label', 'def']), pos } })) },
  { table: 'lenders', conflict: 'workspace_id,code', key: 'code', ownerOnly: true,
    rows: (S, _m, c) => (S.lenders || []).map((l: Obj, pos: number) => ({ workspace_id: c.ws, code: l.id, name: str(l.name) || 'Lender', contact: str(l.contact), email: str(l.email), phone: str(l.phone), portal: str(l.portal),
      products: arr(l.products), min_amount: num(l.minAmt), max_amount: num(l.maxAmt), min_revenue: num(l.minRev), min_fico: int(l.minFico), min_tib: int(l.minTib), min_positions: int(l.minPos), max_positions: int(l.maxPos),
      max_nsf: int(l.maxNsf), min_adb: num(l.minAdb), min_deposits: int(l.minDeposits), excluded_industries: arr(l.noInd), excluded_states: arr(l.noStates), restricted: str(l.restricted), tiers: arr(l.tiers),
      points: num(l.points), funding_days: int(l.days), stage: int(l.stage), active: l.active !== false, inactive_reason: str(l.inactiveWhy), notes: str(l.notes), sheet_name: str(l.sheetName),
      extra: { ...rest(l, ['id', 'name', 'contact', 'email', 'phone', 'portal', 'products', 'minAmt', 'maxAmt', 'minRev', 'minFico', 'minTib', 'minPos', 'maxPos', 'maxNsf', 'minAdb', 'minDeposits', 'noInd', 'noStates', 'restricted', 'tiers', 'points', 'days', 'stage', 'active', 'inactiveWhy', 'notes', 'sheetName']), pos } })),
    returning: (rows, m) => rows.forEach((r) => { m.lender.set(r.code, r.id); m.lenderCode.set(r.id, r.code); }) },
  { table: 'contacts', conflict: 'workspace_id,code', key: 'code',
    rows: (S, _m, c) => (S.contacts || []).map((x: Obj, pos: number) => ({ workspace_id: c.ws, code: x.id, kind: str(x.type) || 'Other', name: str(x.name) || 'Contact', company: str(x.co), phone: str(x.phone), email: str(x.email), notes: str(x.notes), created_at: iso(x.created) ?? undefined, extra: { ...rest(x, ['id', 'type', 'name', 'co', 'phone', 'email', 'notes', 'created']), pos } })) },
  { table: 'do_not_call', conflict: 'workspace_id,phone', key: 'phone', insertOnly: true,
    rows: (S, _m, c) => [...new Set((S.dnc || []).map(String))].map((p) => ({ workspace_id: c.ws, phone: p })) },
  { table: 'campaigns', conflict: 'workspace_id,code', key: 'code', ownerOnly: true,
    rows: (S, _m, c) => (S.campaigns || []).map((x: Obj, i: number, all: Obj[]) => ({ workspace_id: c.ws, code: x.id, name: str(x.name) || 'Campaign', extra: { ...rest(x, ['id', 'name']), pos: i - all.length } })) },
  { table: 'ads', conflict: 'workspace_id,code', key: 'code', ownerOnly: true,
    rows: (S, _m, c) => (S.ads || []).map((x: Obj, pos: number) => ({ workspace_id: c.ws, code: x.id, platform: str(x.platform), name: str(x.name), source: str(x.source), spend: num(x.spend) ?? 0, active: x.active !== false, extra: { ...rest(x, ['id', 'platform', 'name', 'source', 'spend', 'active']), pos } })) },
  { table: 'leads', conflict: 'workspace_id,code', key: 'code',
    rows: (S, m, c) => (S.leads || []).map((l: Obj, i: number, all: Obj[]) => ({ workspace_id: c.ws, code: l.id, name: str(l.name), business: str(l.business || l.name) || 'Lead', phone: str(l.phone), email: str(l.email), city: str(l.city), state: str(l.state),
      industry: str(l.industry), product: l.product ?? null, amount: num(l.amount) ?? 0, use_of_funds: str(l.use), source: str(l.source), status: l.status || 'New', owner_id: m.member.get(l.owner) ?? null, notes: str(l.notes), created_at: iso(l.created) ?? undefined,
      extra: { ...rest(l, ['id', 'name', 'business', 'phone', 'email', 'city', 'state', 'industry', 'product', 'amount', 'use', 'source', 'status', 'notes', 'created']), pos: i - all.length } })),
    returning: (rows, m) => rows.forEach((r) => m.lead.set(r.code, r.id)) },
  { table: 'deals', conflict: 'workspace_id,code', key: 'code',
    rows: (S, m, c) => (S.deals || []).map((d: Obj, pos: number) => {
      const ct = d.contact || {}, fn = d.fin || {};
      const docAllKeys = [...DOC_KEYS, ...Object.keys(d.docs || {}).filter(isBsKey), ...Object.keys(d.files || {}).filter(isBsKey), ...Object.keys(d.blobs || {}).filter(isBsKey)];
      const docsRest = rest(d.docs || {}, docAllKeys), filesRest = rest(d.files || {}, docAllKeys), blobsRest = rest(d.blobs || {}, docAllKeys);
      const subsUnlinked = (d.subs || []).map((s: Obj, i: number) => ({ ...s, pos: i })).filter((s: Obj) => !m.lender.has(s.lender));
      const offersUnlinked = (d.offers || []).map((o: Obj, i: number) => ({ ...o, pos: i })).filter((o: Obj) => !m.lender.has(o.lender));
      return { workspace_id: c.ws, code: d.id, business: str(d.business) || 'Deal', industry: str(d.industry), product: str(d.product) || 'MCA', amount: num(d.amount) ?? 0, use_of_funds: str(d.use),
        city: str(d.city), state: str(d.state), source: str(d.source), source_raw: str(d.sourceRaw), external_ref: str(d.ref), stage: d.stage || 'NEW', owner_id: m.member.get(d.owner) ?? null, agent_name: str(d.agent),
        contact_name: str(ct.name), contact_title: str(ct.title), contact_phone: str(ct.phone), contact_email: str(ct.email),
        monthly_revenue: num(fn.revenue), avg_daily_balance: num(fn.adb), monthly_deposits: int(fn.deposits), nsf_count: int(fn.nsf), fico: int(fn.fico), tib_months: int(fn.tib), positions: int(fn.positions), financials_confirmed: !!fn.confirmed,
        created_at: iso(d.created) ?? undefined,
        extra: { ...rest(d, ['id', 'business', 'industry', 'product', 'amount', 'use', 'city', 'state', 'source', 'sourceRaw', 'ref', 'stage', 'created', 'contact', 'fin', 'docs', 'files', 'blobs', 'subs', 'offers', 'funding', 'fundings', 'act', 'owner', 'touched']), pos,
          contactRest: rest(ct, ['name', 'title', 'phone', 'email']), finRest: rest(fn, ['revenue', 'adb', 'deposits', 'nsf', 'fico', 'tib', 'positions', 'confirmed']),
          ...(Object.keys(docsRest).length ? { docsRest } : {}), ...(Object.keys(filesRest).length ? { filesRest } : {}), ...(Object.keys(blobsRest).length ? { blobsRest } : {}),
          ...(subsUnlinked.length ? { subsUnlinked } : {}), ...(offersUnlinked.length ? { offersUnlinked } : {}) } };
    }),
    returning: (rows, m) => rows.forEach((r) => { m.deal.set(r.code, r.id); m.dealCode.set(r.id, r.code); }) },
  { table: 'submissions', conflict: 'workspace_id,code', key: 'code',
    rows: (S, m, c) => (S.deals || []).flatMap((d: Obj) => (d.subs || []).map((s: Obj, pos: number) => [d, s, pos] as const)).filter(([d, s]: any) => m.deal.has(d.id) && m.lender.has(s.lender))
      .map(([d, s, pos]: any) => ({ workspace_id: c.ws, code: s.id || `${d.id}:s${pos}`, deal_id: m.deal.get(d.id), lender_id: m.lender.get(s.lender), status: s.status || 'Submitted', note: str(s.note), sheet_row: int(s.sheetRow), submitted_at: iso(s.date) ?? undefined, extra: { ...rest(s, ['id', 'lender', 'status', 'note', 'sheetRow', 'date']), pos } })) },
  { table: 'offers', conflict: 'workspace_id,code', key: 'code',
    rows: (S, m, c) => (S.deals || []).flatMap((d: Obj) => (d.offers || []).map((o: Obj, pos: number) => [d, o, pos] as const)).filter(([d, o]: any) => m.deal.has(d.id) && m.lender.has(o.lender))
      .map(([d, o, pos]: any) => ({ workspace_id: c.ws, code: o.id || `${d.id}:o${pos}`, deal_id: m.deal.get(d.id), lender_id: m.lender.get(o.lender), amount: num(o.amount) ?? 0, factor: num(o.factor), term: num(o.term), frequency: o.freq ?? null, points: num(o.points) ?? 0, status: o.status || 'Pending', offered_at: iso(o.date) ?? undefined, extra: { ...rest(o, ['id', 'lender', 'amount', 'factor', 'term', 'freq', 'points', 'status', 'date']), pos } })) },
  // one row per funding (a deal can have several). Columns written only by the server (term, rep, source, match key...) are left alone.
  { table: 'fundings', conflict: 'workspace_id,code', key: 'code',
    rows: (S, m, c) => (S.deals || []).filter((d: Obj) => m.deal.has(d.id)).flatMap((d: Obj) => (d.fundings?.length ? d.fundings : d.funding ? [d.funding] : []).map((f: Obj) => ({
      workspace_id: c.ws, code: f.id || d.id, deal_id: m.deal.get(d.id), lender_id: m.lender.get(f.lender) ?? null, amount: num(f.amount) ?? 0, points: num(f.points) ?? 0, funded_at: iso(f.date) ?? undefined, commission_paid: !!f.paid,
      extra: { ...rest(f, ['id', 'amount', 'points', 'date', 'paid', 'commission', 'termCount', 'termUnit', 'freq', 'type', 'renewalDate', 'markedBy', 'markedAt', 'rep', 'repName', 'psf', 'source']), ...(m.lender.has(f.lender) ? {} : { lender: f.lender ?? null }) } }))) },
  { table: 'documents', conflict: 'deal_id,doc_key', key: 'code',
    rows: (S, m, c) => (S.deals || []).filter((d: Obj) => m.deal.has(d.id)).flatMap((d: Obj) => {
      const keys = [...new Set([...Object.keys(d.docs || {}), ...Object.keys(d.files || {})])].filter((k) => DOC_KEYS.includes(k) || isBsKey(k));
      return keys.map((k) => ({ workspace_id: c.ws, code: `${d.id}:${k}`, deal_id: m.deal.get(d.id), doc_key: k, received: !!(d.docs || {})[k], file_name: (d.files || {})[k] != null ? String(d.files[k]) : null,
        storage_path: (d.blobs || {})[k]?.id ?? null, mime_type: (d.blobs || {})[k]?.type || null, size_bytes: int((d.blobs || {})[k]?.size) ?? null }));
    }) },
  { table: 'activities', conflict: 'workspace_id,code', key: 'code', insertOnly: true, keepRemoved: true,
    rows: (S, m, c) => (S.deals || []).filter((d: Obj) => m.deal.has(d.id)).flatMap((d: Obj) => {
      const list = d.act || []; const cs = activityCodes(d);
      // position counted from the oldest entry, so new entries (added at the front) do not change older rows
      return list.map((a: Obj, i: number) => ({ workspace_id: c.ws, code: cs[i], deal_id: m.deal.get(d.id), kind: str(a.type) || 'Note', body: str(a.text), actor_id: m.member.get(a.by) ?? null, occurred_at: iso(a.t) ?? undefined, extra: { ...rest(a, ['t', 'type', 'text']), pos: i - list.length } }))
        .filter((_r: Obj, i: number) => !list[i].gmail && !list[i].dbId);   // rows already in the database are changed only by /api/deals/activity; saving them here would add copies
    }) },
  { table: 'tasks', conflict: 'workspace_id,code', key: 'code',
    rows: (S, m, c) => (S.tasks || []).map((t: Obj, pos: number) => ({ workspace_id: c.ws, code: t.id, title: str(t.title) || 'Task', deal_id: m.deal.get(t.deal) ?? null, lead_id: m.lead.get(t.deal) ?? null,
      due_date: /^\d{4}-\d{2}-\d{2}$/.test(t.due || '') ? t.due : null, owner_id: m.member.get(t.owner) ?? null, done: !!t.done, created_by_workflow: t.auto ?? null, created_at: iso(t.created) ?? undefined,
      extra: { ...rest(t, ['id', 'title', 'done', 'auto', 'created', ...(/^\d{4}-\d{2}-\d{2}$/.test(t.due || '') ? ['due'] : [])]), pos } })) },
  { table: 'intake_items', conflict: 'workspace_id,code', key: 'code',
    rows: (S, m, c) => (S.intake || []).map((i: Obj, n: number, all: Obj[]) => ({ workspace_id: c.ws, code: i.id, from_name: str(i.from), from_email: str(i.email), subject: str(i.subject), kind: str(i.kind) || 'Documents', body: str(i.body), file_names: arr(i.files),
      deal_id: m.deal.get(i.deal) ?? null, doc_key: i.docKey || null, status: str(i.status) || 'Needs association', received_at: iso(i.received) ?? undefined, extra: { ...rest(i, ['id', 'from', 'email', 'subject', 'kind', 'body', 'files', 'docKey', 'status', 'received']), pos: n - all.length } })) },
  { table: 'conversations', conflict: 'workspace_id,code', key: 'code',
    rows: (S, m, c) => (S.convos || []).map((x: Obj, i: number, all: Obj[]) => ({ workspace_id: c.ws, code: x.id, name: str(x.name), phone: str(x.phone), deal_id: m.deal.get(x.deal) ?? null, lead_id: m.lead.get(x.deal) ?? null, extra: { ...rest(x, ['id', 'name', 'phone']), pos: i - all.length } })) },
  { table: 'calls', conflict: 'workspace_id,code', key: 'code', insertOnly: true,
    rows: (S, m, c) => { const list = S.calls || []; const cs = codes(list, (x: Obj) => `${x.t}|${x.id}|${x.phone}|${x.outcome}`, 'k');
      return list.map((x: Obj, pos: number) => ({ workspace_id: c.ws, code: cs[pos], name: str(x.name), business: str(x.biz), phone: str(x.phone), outcome: str(x.outcome), disposition: str(x.disp), duration_sec: int(x.dur) ?? 0, notes: str(x.notes), caller_id: str(x.cid),
        by_member: m.member.get(x.by) ?? null, called_at: iso(x.t) ?? undefined, lead_id: x.kind === 'lead' ? m.lead.get(x.id) ?? null : null, deal_id: x.kind === 'deal' ? m.deal.get(x.id) ?? null : null,
        extra: rest(x, ['t', 'name', 'phone', 'outcome', 'dur', 'notes']) })); } },
  { table: 'automation_runs', conflict: 'workspace_id,code', key: 'code', ownerOnly: true,
    rows: (S, _m, c) => (S.runs || []).map((r: Obj, pos: number) => ({ workspace_id: c.ws, code: r.id, workflow_key: str(r.wf), target: str(r.target), status: str(r.status) || 'Success', detail: str(r.detail), context: r.ctx || {}, ran_at: iso(r.t) ?? undefined, extra: rest(r, ['id', 'wf', 'target', 'status', 'detail', 'ctx', 't']) })) },
  // agents may add history lines but not read them, and an upsert needs read access: they use a plain insert
  // keepRemoved: only the newest entries are in memory, so one that is missing there must stay in the database
  { table: 'audit_log', conflict: 'workspace_id,code', key: 'code', insertOnly: true, plainForAgent: true, keepRemoved: true,
    rows: (S, m, c) => { const list = S.audit || []; const cs = codes(list, (a: Obj) => `${a.t}|${a.by}|${a.text}`, 'a');
      return list.map((a: Obj, pos: number) => ({ workspace_id: c.ws, code: cs[pos], actor_id: m.member.get(a.by) ?? (c.role === 'owner' ? null : c.myMemberId), action: str(a.text), occurred_at: iso(a.t) ?? undefined, extra: rest(a, ['t', 'text']) })); } },
  { table: 'lender_guideline_changes', conflict: 'workspace_id,code', key: 'code', ownerOnly: true, insertOnly: true,
    rows: (S, m, c) => { const list = (S.glog || []).filter((g: Obj) => m.lender.has(g.lender)); const cs = codes(list, (g: Obj) => `${g.t}|${g.lender}|${JSON.stringify(g.changes)}`, 'g');
      return list.map((g: Obj, pos: number) => ({ workspace_id: c.ws, code: cs[pos], lender_id: m.lender.get(g.lender), changed_by: m.member.get(g.by) ?? null, changes: g.changes ?? [], created_at: iso(g.t) ?? undefined, extra: rest(g, ['t', 'lender', 'changes']) })); } },
];

function workspaceRow(S: Obj) {
  const st = S.settings || {};
  const other: Obj = {}; for (const k in S) if (!KNOWN_TOP.includes(k)) other[k] = S[k];
  return {
    name: str(st.company) || 'Allstate Fund Pros CRM', default_points: num(st.defPoints) ?? 5, partner_split: num(st.partnerSplit) ?? 30, clawback_days: int(st.clawDays) ?? 90,
    dial_settings: S.dialSet || {}, setup_flags: S.setupFlags || {},
    legacy_state: { v: S.v ?? 1, settingsRest: rest(st, ['company', 'user', 'defPoints', 'partnerSplit', 'clawDays', 'theme']), notifRead: S.notifRead ?? [],
      extraProducts: S.extraProducts ?? [], prodSet: S.prodSet ?? {}, imported: S.imported ?? [], voicemails: S.voicemails ?? [], ...(S.pdocs ? { pdocs: S.pdocs } : {}), other },
  };
}

// =====================================================================================
// PERSIST: write only what changed
// =====================================================================================
// Every place, apart from the deal or lead itself, that holds a deal or lead number. `f` answers with the number to use there.
function eachLink(S: Obj, f: (code: string) => string) {
  const at = (o: Obj | undefined, k: string) => { if (typeof o?.[k] === 'string' && o[k]) { const n = f(o[k]); if (n !== o[k]) o[k] = n; } };
  for (const list of [S.tasks, S.intake, S.convos, S.voicemails, S.leads]) for (const o of list || []) at(o, 'deal');
  for (const c of S.calls || []) at(c, 'id');
  for (const r of S.runs || []) { at(r.ctx, 'd'); at(r.ctx, 'l'); }
  for (const f1 of S.listFiles || []) for (const r of f1.recs || []) at(r, 'lead');
}
export type Moved = { from: string; to: string };
const TRIES = 20;

export function createSync(ctx: SyncCtx, maps: Maps, onStatus: (s: SyncStatus) => void, onMoved: (list: Moved[]) => void = () => {}) {
  const snap = new Map<string, Map<string, string>>();   // table -> key -> row JSON last written
  let wsSnap = '';
  let pending: Obj | null = null, running = false, timer: ReturnType<typeof setTimeout> | null = null;

  const rowKey = (spec: Spec, r: Obj) => String(r[spec.key]);
  // A row with no key (e.g. a record made by the server without a code) can never be matched to its database row:
  // saving it would insert a new copy every time (this turned 6 tasks into 216,000). Such rows are never saved from here.
  const keyed = (spec: Spec, r: Obj) => r[spec.key] !== null && r[spec.key] !== undefined && r[spec.key] !== '';

  // Remember what the database already holds, so the first save only writes real changes.
  function prime(S: Obj) {
    for (const spec of SPECS) {
      const m = new Map<string, string>();
      for (const r of spec.rows(S, maps, ctx)) if (keyed(spec, r)) m.set(rowKey(spec, r), JSON.stringify(r));
      snap.set(spec.table, m);
    }
    wsSnap = JSON.stringify(workspaceRow(S));
  }

  // ---------- numbers of new deals and leads ----------
  // The browser picks a number (D-1002) from what it knew when it opened, so someone else may have taken it since.
  // `renamed` leads from every number that turned out to be taken to the one the record has now.
  const rowIds = new WeakMap<Obj, string>(), picked = new WeakMap<Obj, string>(), renamed = new Map<string, string>();
  const now = (code: string) => renamed.get(code) ?? code;
  const isSaved = (code: string) => maps.deal.has(code) || maps.lead.has(code);
  /** The final number of a deal or lead. A new one has it after its first save; until then this waits. */
  async function saved(code: string, wait = 30_000): Promise<string> {
    for (const end = Date.now() + wait; !isSaved(now(code)); await new Promise((r) => setTimeout(r, 100))) if (Date.now() >= end) throw new Error('This record is not saved yet. Try again in a moment.');
    return now(code);
  }
  /** Numbers on this page that are not in the database yet: they may belong to someone else's record. */
  const waiting = (S: Obj) => new Set<string>([...(S.deals || []).filter((d: Obj) => !maps.deal.has(d.id)), ...(S.leads || []).filter((l: Obj) => !maps.lead.has(l.id))].map((x: Obj) => x.id).filter(Boolean));

  function rename(S: Obj, x: Obj, to: string) {
    const from: string = x.id, swap = (text: any) => str(text).replace(/\b[DL]-\d+\b/g, (c) => (c === from ? to : c));
    if (!picked.has(x)) picked.set(x, from);
    x.id = to;
    for (const [k, v] of renamed) if (v === from) renamed.set(k, to);
    renamed.set(from, to);
    eachLink(S, now);
    // history written since the record was made; none of it is in the database yet (see `held`)
    for (const a of S.audit || []) if (a.t >= x.created) a.text = swap(a.text);
    for (const d of S.deals || []) if ((d.act || []).some((a: Obj) => str(a.text).includes(from))) {
      const cs = activityCodes(d), old = snap.get('activities');
      d.act.forEach((a: Obj, i: number) => { if (a.t >= x.created && !a.dbId && !old?.has(cs[i])) a.text = swap(a.text); });
    }
  }

  // Puts new deals or leads in the database. They are only ever added: if a number is taken the database skips the row
  // (also when it belongs to a deal this person may not see), and the record tries again with the next free number.
  async function addNew(S: Obj, table: 'deals' | 'leads'): Promise<number> {
    const { sb, ws } = ctx, spec = SPECS.find((x) => x.table === table)!, prefix = table === 'deals' ? 'D-' : 'L-', known = table === 'deals' ? maps.deal : maps.lead;
    const moved: Moved[] = [];
    let writes = 0;
    try {
      for (let tries = 1; ; tries++) {
        const list: Obj[] = S[table] || [];
        if (list.every((x) => !x.id || known.has(x.id))) return writes;
        const open = waiting(S), rows = spec.rows(S, maps, ctx);
        const todo = list.map((x, i) => ({ x, row: rows[i] })).filter(({ x, row }) => x.id && !known.has(x.id) && !open.has(row.extra?.deal));   // a lead waits for its deal
        const taken: Obj[] = [];
        for (let i = 0; i < todo.length; i += 100) {
          const part = todo.slice(i, i + 100);
          for (const { x } of part) if (!rowIds.has(x)) rowIds.set(x, crypto.randomUUID());
          const { data, error } = await sb.from(table).upsert(part.map(({ x, row }) => ({ ...row, id: rowIds.get(x) })), { onConflict: spec.conflict, ignoreDuplicates: true }).select('id,code');
          if (error) throw new Error(error.message);
          const added = new Set((data as Obj[]).map((r) => r.id)), left = part.filter(({ x }) => !added.has(rowIds.get(x)));
          writes += part.length - left.length;
          // skipped: either the number is someone else's, or this very record was saved before and the answer got lost
          const own = new Set<string>();
          if (left.length) {
            const { data: found, error: fe } = await sb.from(table).select('id,code').eq('workspace_id', ws).in('id', left.map(({ x }) => rowIds.get(x)!));
            if (fe) throw new Error(fe.message);
            for (const r of found as Obj[]) own.add(r.id);
          }
          if (!snap.has(table)) snap.set(table, new Map());
          for (const { x, row } of part) {
            const id = rowIds.get(x)!;
            if (added.has(id)) snap.get(table)!.set(x.id, JSON.stringify(row)); else if (!own.has(id)) { taken.push(x); continue; }
            spec.returning!([{ id, code: x.id }], maps);
            if (picked.has(x)) moved.push({ from: picked.get(x)!, to: x.id });
          }
        }
        if (!taken.length) return writes;
        if (tries >= TRIES) throw new Error(`no free number found after ${TRIES} tries`);
        // the highest number in the workspace, records this person may not see included
        const { data: top, error } = await sb.rpc('crm_code_floor', { ws });
        if (error) throw new Error('the next free number could not be checked: ' + error.message);
        if (!Number.isFinite(top?.[prefix])) throw new Error('the next free number could not be checked');
        let n = Math.max(top[prefix], ...(S[table] as Obj[]).map((x) => +str(x.id).slice(2) || 0));
        for (const x of taken) rename(S, x, prefix + ++n);
      }
    } finally { if (moved.length) onMoved(moved); }
  }

  async function flush(S: Obj, initial = false) {
    const errors: string[] = [];
    let writes = 0;
    const { sb, ws } = ctx;
    if (!canWrite(ctx)) return { errors, writes };   // read-only roles never save
    const owner = ctx.role === 'owner', global = isGlobal(ctx);

    if (renamed.size) eachLink(S, now);   // a form that was open while a number changed may have saved the old one
    const deletes: [Spec, string[]][] = [];
    for (const spec of SPECS) {
      if (spec.table === 'leads') {   // people and lenders are saved; everything after this can point to a deal or lead
        for (const table of ['deals', 'leads'] as const) try { writes += await addNew(S, table); } catch (e: any) { errors.push(`${table}: ${e?.message || e}`); }
        let early = false; const open = waiting(S);   // calling lists and voicemails are in the workspace row
        eachLink({ voicemails: S.voicemails, listFiles: S.listFiles }, (code) => { early ||= open.has(code); return code; });
        const w = workspaceRow(S), j = JSON.stringify(w);
        if (owner && !early && j !== wsSnap) {
          const { error } = await sb.from('workspaces').update(w).eq('id', ws);
          if (error) errors.push('workspace: ' + error.message); else { wsSnap = j; writes++; }
        }
      }
      if (spec.ownerOnly && !owner) continue;
      if ((spec.table === 'members' || spec.table === 'fundings') && !global) continue;   // people and commissions: Global Admin only
      // rows of, or pointing to, a deal or lead that is not in the database yet wait until it is
      const open = waiting(S), held = (r: Obj) => open.size > 0 && ((spec.table === 'deals' || spec.table === 'leads') && open.has(r.code)
        || [r.extra?.deal, r.extra?.id, r.context?.d, r.context?.l].some((c) => open.has(c)) || !!str(r.action ?? (spec.table === 'activities' ? r.body : '')).match(/\b[DL]-\d+\b/g)?.some((c: string) => open.has(c)));
      const desired = spec.rows(S, maps, ctx).filter((r) => keyed(spec, r));
      const prev = snap.get(spec.table) || new Map<string, string>();
      const next = new Map<string, string>();
      const changed: Obj[] = [];
      for (const r of desired) { const k = rowKey(spec, r); if (held(r)) { if (prev.has(k)) next.set(k, prev.get(k)!); continue; } const j = JSON.stringify(r); next.set(k, j); if (prev.get(k) !== j) changed.push(r); }
      const gone = [...prev.keys()].filter((k) => !next.has(k));
      let ok = true;
      for (let i = 0; i < changed.length; i += 500) {
        const chunk = changed.slice(i, i + 500);
        const q = spec.plainForAgent && !owner ? sb.from(spec.table).insert(chunk)
          : sb.from(spec.table).upsert(chunk, { onConflict: spec.conflict, ignoreDuplicates: !!spec.insertOnly });
        const { data, error } = spec.returning ? await q.select('id,' + spec.key) : await q;
        if (error) { ok = false; errors.push(`${spec.table}: ${error.message}`); break; }
        writes += chunk.length;
        if (spec.returning && data) spec.returning(data as Obj[], maps);
      }
      if (ok) { snap.set(spec.table, next); if (gone.length && !spec.keepRemoved && global) deletes.push([spec, gone]); }
    }
    // deletes run children-first
    for (const [spec, gone] of deletes.reverse()) {
      for (let i = 0; i < gone.length; i += 200) {
        const part = gone.slice(i, i + 200);
        const q = spec.softDelete ? sb.from(spec.table).update({ active: false }) : sb.from(spec.table).delete();
        const { error } = await q.eq('workspace_id', ws).in(spec.key, part);
        if (error) errors.push(`${spec.table} (remove): ${error.message}`); else writes += part.length;
      }
    }
    if (initial && owner && !errors.length) {
      const { error } = await sb.from('workspaces').update({ initialized_at: new Date().toISOString() }).eq('id', ws);
      if (error) errors.push('workspace: ' + error.message);
    }
    return { errors, writes };
  }

  async function run() {
    timer = null; // the 400 ms wait is over (left set, busy() stayed true forever and every page exit warned "Changes may not be saved")
    if (running || !pending) return;
    running = true;
    const S = pending; pending = null;
    onStatus({ state: 'saving' });
    try {
      const { errors } = await flush(S);
      onStatus(errors.length ? { state: 'error', message: errors.join(' · '), at: Date.now() } : { state: 'saved', at: Date.now() });
      if (errors.length) console.error('[crm sync]', errors);
    } catch (e: any) {
      onStatus({ state: 'error', message: e?.message || String(e), at: Date.now() });
    } finally {
      running = false;
      if (pending) run();
    }
  }

  return {
    prime, now, saved,
    // called on every save(); batches quick bursts of changes
    persist(S: Obj) {
      try { if (S?.settings?.theme) localStorage.setItem(THEME_KEY, S.settings.theme); } catch { /* ignore */ }
      pending = S;
      if (timer) clearTimeout(timer);
      timer = setTimeout(run, 400);
    },
    // first save of a brand-new workspace: write everything, then mark it initialized
    async importAll(S: Obj, report: (s: SyncStatus) => void) {
      snap.clear(); wsSnap = '';
      report({ state: 'saving', message: 'Importing the CRM data into the database…' });
      // a failed earlier attempt may have left rows behind: start clean so a retry never duplicates
      const { error: ce } = await ctx.sb.rpc('crm_clear_uninitialized', { ws: ctx.ws });
      if (ce) return { errors: ['clear: ' + ce.message], writes: 0 };
      for (const k of ['lender', 'lenderCode', 'deal', 'dealCode', 'lead'] as const) maps[k].clear();
      for (const [key, id] of [...maps.member]) if (!maps.withAccount.has(key)) { maps.member.delete(key); maps.memberKey.delete(id); }
      const r = await flush(S, true);
      report(r.errors.length ? { state: 'error', message: r.errors.join(' · '), at: Date.now() } : { state: 'saved', message: `Imported ${r.writes} records`, at: Date.now() });
      return r;
    },
    busy: () => running || !!pending || !!timer,
  };
}
