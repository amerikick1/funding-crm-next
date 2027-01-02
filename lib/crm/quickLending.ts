'use client';
/* eslint-disable @typescript-eslint/no-explicit-any */
// The fast first screen of Submissions, Offers, Lenders and Lender fit, the same way as lib/crm/quick.ts: one page of rows straight from
// the database, which also filters, counts and adds (supabase/migrations/20270102000056_fast_lending.sql). It only reads.
// Once the old system is here the same page goes on with its data. If a read fails, the page waits for the old system, as before.
import { useEffect, useMemo, useState } from 'react';
import { useSession } from '@/components/auth/SessionProvider';
import type { Pg } from '@/components/crm/Pager';
import * as C from '@/lib/crm/calc';
import { crmOf, firstRowsShown, readBasics, type Basics } from '@/lib/crm/quick';
import { useCrm } from '@/lib/crm/store';
import type { SyncCtx } from '@/lib/crm/sync';
import { createClient } from '@/lib/supabase/client';

type Obj = Record<string, any>;
type Page = { skip: number; take: number };
export const PER_PAGE = 20, GLOG_COLS = 'lender_id,changed_by,changes,created_at,extra';
const LIMIT = 8000;   // milliseconds

const ok = async (what: string, q: PromiseLike<{ data: any; error: any; count?: number | null }>) => { const r = await q; if (r.error) throw new Error(`${what}: ${r.error.message}`); return r; };
const ask = async (c: SyncCtx, name: string, args: Obj) => (await ok(name, c.sb.rpc(name, { ws: c.ws, ...args }))).data;
const paged = (q: Page) => ({ p_skip: q.skip, p_take: q.take });

// ---------- the reads ----------
export type SubsQuery = Page & { stages: string[]; statuses: string[]; from: string; to: string };
export const readSubmissions = (c: SyncCtx, q: SubsQuery): Promise<{ all: number; total: number; stages: Record<string, number>; statuses: Record<string, number>; rows: Obj[] }> =>
  ask(c, 'submissions_page', { ...paged(q), ...(q.stages.length ? { p_stages: q.stages } : {}), ...(q.statuses.length ? { p_statuses: q.statuses } : {}), ...(q.from ? { p_from: q.from } : {}), ...(q.to ? { p_to: q.to } : {}) });
/** The lines of such a page as the old system has them: the deal `d` with only this line `s`. */
export const subLines = (b: Basics, rows: Obj[]) => rows.map((r) => { const d = b.rec.toDeal(r.deal, [], r.line ? [r.line] : []); return { d, s: d.subs[0] }; });

export type OffersQuery = Page & { month: string };
export const readOffers = (c: SyncCtx, q: OffersQuery): Promise<{ total: number; waiting: number; worth: number | null; months: string[]; dates: string[]; rows: Obj[] }> => ask(c, 'offers_page', { ...paged(q), p_month: q.month });
/** `funding` only says if there is one. */
export const offerLines = (b: Basics, rows: Obj[]) => rows.map((r) => { const d = b.rec.toDeal(r.deal, [], [], r.line ? [r.line] : []); return { d: { ...d, funding: r.funded ? {} : null }, o: d.offers[0] }; });
/** Newest first. `dates`: dates not written the usual way, which only the browser reads as the old system does. */
export const monthList = (a: { months: string[]; dates: string[] }) => [...new Set([...a.months, ...a.dates.map((v) => { const t = Date.parse(v); return t > 0 ? C.monthKey(t) : ''; })])].filter(Boolean).sort().reverse();

/** A lender's lines and fundings; `c`, the commission, only for roles that may see it. */
export type Totals = { n: number; ap: number; dec: number; wait: number; f: number; v: number; c?: number };
/** The totals of every lender, and one page of guideline changes, newest first. */
export async function readLenders(c: SyncCtx, q: Page): Promise<{ totals: Record<string, Totals>; changes: Obj[]; count: number }> {
  const [totals, log] = await Promise.all([ask(c, 'lender_totals', {}), ok('lender_guideline_changes', c.sb.from('lender_guideline_changes').select(GLOG_COLS, { count: 'exact' }).eq('workspace_id', c.ws)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).range(q.skip, q.skip + q.take - 1))]);
  return { totals, changes: log.data, count: log.count ?? log.data.length };
}
export const changeLines = ({ rec }: Basics, rows: Obj[]) => rows.map((g) => ({ t: Date.parse(g.created_at), lender: rec.lc(g.lender_id), by: g.extra?.by ?? rec.mk(g.changed_by), changes: g.changes }));

export type FitQuery = Page & { deal: string };
/** One page of open deals or, with `deal`, only that deal. As before, the list shows if that deal is not there for this person. */
export async function readFit(c: SyncCtx, q: FitQuery): Promise<{ one: Obj | null; total: number; rows: Obj[] }> {
  if (q.deal) {
    const of = async (table: string, cols: string, col: string, v: string) => (await ok(table, c.sb.from(table).select(cols).eq('workspace_id', c.ws).eq(col, v))).data as Obj[];
    const [deal] = await of('deals', '*', 'code', q.deal);
    if (deal) {
      const [subs, documents] = await Promise.all([of('submissions', 'id,code,lender_id,created_at,extra', 'deal_id', deal.id), of('documents', 'doc_key,received,file_name,storage_path', 'deal_id', deal.id)]);
      return { one: { deal, documents, subs }, total: 0, rows: [] };
    }
  }
  return { one: null, ...await ask(c, 'fit_page', paged(q)) };
}
/** `subs`: the lines, or only how many there are. */
export const fitDeals = ({ rec }: Basics, rows: Obj[]) => rows.map((r) => rec.toDeal(r.deal, r.documents ?? [], typeof r.subs === 'number' ? Array.from({ length: r.subs }, () => ({})) : r.subs));

// ---------- the page ----------
const inTime = <T,>(p: Promise<T>) => new Promise<T>((yes, no) => { const t = setTimeout(() => no(new Error('too slow')), LIMIT); p.then(yes, no).finally(() => clearTimeout(t)); });

/** One fast page. `read` answers the question `q` (null: this choice needs the old system). `lenders`: also what each lender wants.
 *  Gives `old`, the old system once it is here. Until then `crm` has people, stages and lenders, and `data` the answer, if it is here;
 *  `fresh`: it answers this question, not the one before. `keep(n)` keeps the page number at the switch; n: how many rows the list has. */
export function useQuickLending<Q extends Page, A>(pg: Pg, q: Q | null, read: (c: SyncCtx, q: Q) => Promise<A>, lenders = false) {
  const old = useCrm(), session = useSession();
  const ctx = useMemo<SyncCtx | null>(() => (session && session.memberId !== 'dev-no-auth' ? { sb: createClient(), ws: session.workspaceId, myMemberId: session.memberId, role: session.role, access: session.access } : null), [session]);
  const [base, setBase] = useState<Basics | null>(null), [got, setGot] = useState<{ a: A; key: string } | null>(null), [failed, setFailed] = useState(!ctx);
  const on = !old && !failed && !!q, key = on ? JSON.stringify(q) : '';
  useEffect(() => {
    if (!ctx || !on || base) return;
    let live = true;
    // a workspace without lenders may be brand new: that one is left to the old system
    inTime(readBasics(ctx, lenders)).then((b) => { if (live) { if (b.S.lenders.length) setBase(b); else setFailed(true); } }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [ctx, on, base, lenders]);
  useEffect(() => {
    if (!ctx || !key) return;
    let live = true;   // an answer to an older question is ignored
    inTime(read(ctx, JSON.parse(key))).then((a) => { if (live) setGot({ a, key }); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [ctx, key, read]);
  const isFast = on && !!base && !!got, leave = failed || !q;
  useEffect(() => { if (isFast || leave) firstRowsShown(); }, [isFast, leave]);

  // while the database does the filtering, another filter starts on page 1 (a deal opened in Lender fit is no filter: back in the list, the page is the same)
  const { skip: _s, take: _t, deal: _d, ...filters } = (q ?? {}) as Obj, now = q ? JSON.stringify(filters) : '';
  const [seen, setSeen] = useState(now), [wasFast, setWasFast] = useState(false);
  if (now && seen !== now) { setSeen(now); if (!old && pg.st.p) pg.set({ ...pg.st, p: 0 }); }
  const fresh = isFast && got.key === key;
  const keep = (n: number) => {
    if (wasFast !== isFast) { setWasFast(isFast); if (old && pg.st.p && pg.st.n !== n) pg.set({ ...pg.st, n }); }
    const last = Math.max(0, Math.ceil(n / (pg.st.size || 1)) - 1);
    if (fresh && pg.st.p > last) pg.set({ ...pg.st, p: last });   // the page asked for is gone
  };
  const quick = useMemo(() => (base ? crmOf(base.S) : null), [base]);
  return { old, crm: old ?? (failed ? null : quick), base, data: isFast ? got.a : null, fresh, keep };
}
/** The page the pager asks for, or null for "All", which needs the old system. */
export const pageOf = (pg: Pg): Page | null => (pg.st.size ? { skip: pg.st.p * pg.st.size, take: pg.st.size } : null);
/** A table whose rows belong to the question before. */
export const stale = (fast: { data: unknown; fresh: boolean }) => (fast.data && !fast.fresh ? { 'aria-busy': true, style: { opacity: 0.5 } } : {});
