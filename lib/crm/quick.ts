'use client';
/* eslint-disable @typescript-eslint/no-explicit-any */
// The fast first screen: reads only what one page needs, straight from the database, without the old system (crm-engine.js).
// It only reads. The records have the same shape as the old system's (records() and basics() in sync.ts, rules in calc.ts),
// so the same components draw them. Any page can use it: readBasics() for the lists, crmOf() for the helpers, readDeals() for deals.
import { useEffect, useMemo, useRef, useState } from 'react';
import * as C from '@/lib/crm/calc';
import { basics, knowPeople, newMaps, records, type SyncCtx } from '@/lib/crm/sync';
import type { Crm } from '@/lib/crm/store';

type Obj = Record<string, any>;
export type DealsQuery = { owner: string; stages: string[] | null; product: string; search: string; from: string; to: string; since: string; skip: number; take: number };
export type Basics = { S: Obj; toDeals: (rows: Obj[]) => Obj[] };
type Answer = { total: number; all: number; rows: Obj[] };

const read = async (what: string, q: PromiseLike<{ data: any; error: any }>) => { const { data, error } = await q; if (error) throw new Error(`${what}: ${error.message}`); return data; };

/** Team, stages, lenders (names only) and settings: 4 small reads at once. */
export async function readBasics({ sb, ws, myMemberId }: SyncCtx): Promise<Basics> {
  const list = (table: string, cols: string) => read(table, sb.from(table).select(cols).eq('workspace_id', ws)) as Promise<Obj[]>;
  const [w, stages, members, lenders] = await Promise.all([
    read('workspace', sb.from('workspaces').select('name,default_points,partner_split,clawback_days,pdocs:legacy_state->pdocs,extraProducts:legacy_state->extraProducts').eq('id', ws).single()),
    list('pipeline_stages', 'key,name,kind,probability,position,extra'),
    list('members', 'id,legacy_key,user_id,name,color,active,created_at,extra'),
    list('lenders', 'id,code,name'),
  ]);
  if (lenders.length >= 1000) throw new Error('lenders: more than one answer can hold');
  const maps = newMaps(); knowPeople(maps, members, lenders);
  const rec = records(maps);
  const S: Obj = { ...basics(rec, w, members, stages, lenders, myMemberId), deals: [], extraProducts: w.extraProducts ?? [], ...(w.pdocs ? { pdocs: w.pdocs } : {}) };
  // `last` is the newest date on the deal, timeline included, worked out by the database
  const toDeals = (rows: Obj[]) => rows.map((r) => ({ ...rec.toDeal(r.deal, r.documents ?? [], r.submissions ?? [], r.offers ?? [], r.fundings ?? []), touched: Date.parse(r.last) }));
  return { S, toDeals };
}

/** One page of deals, newest activity first, with the totals (supabase/migrations/20270102000054_deals_page.sql). */
export async function readDeals({ sb, ws }: SyncCtx, q: DealsQuery): Promise<Answer> {
  return await read('deals_page', sb.rpc('deals_page', { ws, p_owner: q.owner, p_product: q.product, p_search: q.search, p_skip: q.skip, p_take: q.take,
    ...(q.stages ? { p_stages: q.stages } : {}), ...(q.from ? { p_from: q.from } : {}), ...(q.to ? { p_to: q.to } : {}), ...(q.since ? { p_since: q.since } : {}) }));
}

/** The helpers the shared components use (crm.h, crm.c), written exactly as in crm-engine.js. */
export function crmOf(S: Obj): Crm {
  const s = S as any, user = (id: string) => s.team.find((u: Obj) => u.id === id) || { name: 'Unassigned', color: '#888' };
  const ago = (t: number) => { const n = (Date.now() - t) / 1e3; if (n < 60) return 'just now'; if (n < 3600) return Math.floor(n / 60) + 'm ago'; if (n < 86400) return Math.floor(n / 3600) + 'h ago'; const d = Math.floor(n / 86400); return d < 30 ? d + 'd ago' : C.fdate(t); };
  const h = {
    money: (n: number) => '$' + Math.round(+n || 0).toLocaleString('en-US'), ago, fdate: C.fdate, startDay: C.startDay, user,
    initials: (n: string) => String(n).split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2).toUpperCase(), first: (n: string) => String(n || '').split(' ')[0],
    stage: (id: string) => C.stage(s, id), sIdx: (id: string) => C.sIdx(s, id), open: (d: any) => C.isOpen(s, d), need: (d: any) => C.need(s, d), missing: (d: any) => C.missing(s, d), paper: C.paper, last: C.lastTouch, stalled: (d: any) => C.stalled(s, d),
    estComm: (d: any) => (d.funding ? d.funding.commission : C.estComm(s, d)),   // the list shows the newest funding's commission
  };
  return { S, v: 0, h, c: { DAY: C.DAY, PRODUCTS: [...C.PRODUCTS, ...s.extraProducts.filter((p: string) => !C.PRODUCTS.includes(p))] } } as unknown as Crm;
}

const inTime = <T,>(p: Promise<T>, ms: number) => new Promise<T>((ok, no) => { const t = setTimeout(() => no(new Error('too slow')), ms); p.then(ok, no).finally(() => clearTimeout(t)); });

/** The fast Deals list. `make` gives the question (null: nothing to ask now), `me` is this person's id in the app.
 *  `failed`: not possible here, so the page works with the old system's data, as before. */
export function useQuickDeals(ctx: SyncCtx | null, make: ((me: string) => DealsQuery) | null) {
  const [base, setBase] = useState<Basics | null>(null);
  const [got, setGot] = useState<(Answer & { key: string }) | null>(null);
  const [failed, setFailed] = useState(!ctx);
  const q = make && !failed ? make(base?.S.settings.user ?? ctx!.myMemberId) : null, key = q ? JSON.stringify(q) : '', search = q?.search ?? '';
  const asked = useRef(search), on = !!key;

  useEffect(() => {
    if (!ctx || !on || base) return;
    let live = true;
    inTime(readBasics(ctx), 8000).then((b) => { if (live) setBase(b); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [ctx, on, base]);
  useEffect(() => {
    if (!ctx || !key) return;
    let live = true;   // an answer to an older question is ignored
    const t = setTimeout(() => { asked.current = search; inTime(readDeals(ctx, JSON.parse(key)), 8000).then((a) => { if (live) setGot({ ...a, key }); }, () => { if (live) setFailed(true); }); }, asked.current === search ? 0 : 250);
    return () => { live = false; clearTimeout(t); };
  }, [ctx, key, search]);

  const crm = useMemo(() => (base ? crmOf(base.S) : null), [base]);
  const deals = useMemo(() => (base && got ? base.toDeals(got.rows) : null), [base, got]);
  // a brand-new workspace, or a funded deal without a funding (the old system makes one up): leave it to the old system
  const odd = !!got && (!got.all || !!deals?.some((d) => d.stage === 'FND' && !d.funding));
  return { crm, deals: odd ? null : deals, total: got?.total ?? 0, all: got?.all ?? 0, fresh: !!got && got.key === key, failed: failed || odd };
}

// ---------- the old system starts after the first rows ----------
let open: () => void = () => {};
const shown = new Promise<void>((r) => { open = r; });
/** The fast list is on screen, or will not come. */
export const firstRowsShown = () => open();
/** Waits for that, `ms` at most. */
export const firstRows = (ms: number) => Promise.race([shown, new Promise<void>((r) => setTimeout(r, ms))]);
