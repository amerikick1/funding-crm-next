-- Read-only: one page of deals, newest activity first, for the fast Deals list. Changes no data and no access rules.
-- Until this file is run, the Deals page simply works as before.
--   public.deals_page   runs as the person who is logged in: every deal, lender line, offer, funding and document it
--                       returns is read through the normal access rules.
--   private.deals_order the helper that sorts and counts. It starts from private.readable_deals(), the list of deals this
--                       person may see (…045), so those rules run once instead of once per deal. It lives in the private
--                       schema, which the API does not offer.
-- Check after running: supabase/READ_ONLY_check_deals_page.sql
-- Undo: drop function public.deals_page(uuid, text, text[], text, text, date, date, timestamptz, int, int); drop function private.deals_order(uuid);
begin;
-- Helper: the deals this person may see (private.readable_deals), with only what is needed to sort, filter and count.
create or replace function private.deals_order(ws uuid)
returns table(id uuid, stage text, owner_id uuid, owner_text text, product text, words text, created_at timestamptz, last_at timestamptz, pos float8)
language sql stable security definer set search_path = '' rows 2000 as $$
  with mine as materialized (select r.id from private.readable_deals() as r(id)),
  touched as (
    select x.deal_id, max(x.t) as t from (
      select a.deal_id, a.occurred_at as t from public.activities a where a.workspace_id = ws and a.deal_id in (select m.id from mine m)
      union all select s.deal_id, s.updated_at from public.submissions s where s.workspace_id = ws and s.deal_id in (select m.id from mine m)
      union all select o.deal_id, o.updated_at from public.offers o where o.workspace_id = ws and o.deal_id in (select m.id from mine m)) x group by x.deal_id)
  select d.id, d.stage, d.owner_id, case when d.owner_id is null then d.extra->>'owner' end, d.product,
    lower(concat_ws(' ', d.business, d.code, d.contact_name, d.industry, d.city)), d.created_at,
    date_trunc('milliseconds', greatest(d.created_at, d.updated_at, t.t)),
    coalesce(case when jsonb_typeof(d.extra->'pos') = 'number' then (d.extra->>'pos')::float8 end, 0)
  from public.deals d left join touched t on t.deal_id = d.id
  where d.workspace_id = ws and d.id in (select m.id from mine m)
$$;
revoke all on function private.deals_order(uuid) from public, anon;
grant execute on function private.deals_order(uuid) to authenticated;

create or replace function public.deals_page(ws uuid, p_owner text default '', p_stages text[] default null, p_product text default '',
  p_search text default '', p_from date default null, p_to date default null, p_since timestamptz default null, p_skip int default 0, p_take int default 20)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with visible as materialized (select v.* from private.deals_order(ws) v),
  found as materialized (
    select v.* from visible v
    where (case when p_stages is null then v.stage <> 'ARC' else v.stage = any(p_stages) end)
      and (p_owner = '' or v.owner_text = p_owner
        or v.owner_id in (select m.id from public.members m where p_owner in (m.id::text, m.legacy_key)))
      and (p_product = '' or v.product = p_product)
      and (p_search = '' or strpos(v.words, lower(p_search)) > 0)
      and (p_from is null or (v.created_at at time zone 'America/New_York')::date >= p_from)
      and (p_to is null or (v.created_at at time zone 'America/New_York')::date <= p_to)
      and (p_since is null or v.created_at >= p_since)
  ), near as materialized (   -- the deals of this page; equal dates in the same order as on the page today
    select r.id, r.last_at, r.row_no from (select f.id, f.last_at,
      row_number() over (order by f.last_at desc, f.pos, date_trunc('milliseconds', f.created_at), f.id) as row_no from found f) r
    where r.row_no > greatest(p_skip, 0) and r.row_no <= greatest(p_skip, 0)::bigint + least(greatest(p_take, 1), 100)
  ), page as (                -- read through the normal access rules on deals
    select d.*, n.last_at, n.row_no from public.deals d join near n on n.id = d.id
    where d.id = any(array(select x.id from near x))
  )
  select jsonb_build_object('total', (select count(*) from found), 'all', (select count(*) from visible), 'rows', coalesce((
    select jsonb_agg(jsonb_build_object(
      'last', p.last_at,
      'deal', (to_jsonb(p) - array['last_at','row_no']) || jsonb_build_object('extra', p.extra - array['ai','aiHistory','sheetNotes','matches','docCheck','sheetFields']),
      'submissions', (select jsonb_agg((to_jsonb(s) - 'note') || jsonb_build_object('extra', jsonb_build_object('pos', s.extra->'pos'))) from public.submissions s where s.deal_id = p.id),
      'offers', (select jsonb_agg(to_jsonb(o)) from public.offers o where o.deal_id = p.id),
      'fundings', case when private.can_money(ws) then (select jsonb_agg(to_jsonb(f)) from public.fundings f where f.deal_id = p.id)
        else (select jsonb_agg(to_jsonb(f)) from public.fundings_team f where f.deal_id = p.id) end,
      'documents', (select jsonb_agg(to_jsonb(c) - 'extracted') from public.documents c where c.deal_id = p.id)
    ) order by p.row_no) from page p), '[]'::jsonb))
$$;
revoke all on function public.deals_page(uuid, text, text[], text, text, date, date, timestamptz, int, int) from public, anon;
grant execute on function public.deals_page(uuid, text, text[], text, text, date, date, timestamptz, int, int) to authenticated;
commit;
notify pgrst, 'reload schema';
