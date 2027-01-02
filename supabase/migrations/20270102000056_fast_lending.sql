-- Read-only: what the fast Submissions, Offers, Lenders and Lender fit pages show first. Changes no data and no access rules.
-- Until this file is run, these pages simply work as before.
--   public.submissions_page, offers_page, fit_page, lender_totals
--                         run as the person who is logged in: lender lines, offers, documents and fundings are read through
--                         the normal access rules. Commission is only added up for roles that may see it.
--   private.lending_deals the helper. It starts from private.readable_deals(), the list of deals this person may see (…045), so
--                         those rules run once instead of once per deal. It lives in the private schema, which the API does not offer.
-- The order and the sums are those of the old system (lib/crm/sync.ts and the pages): equal dates stay in the order of the deals.
-- Check after running: supabase/READ_ONLY_check_fast_lending.sql
-- Undo: drop function public.submissions_page(uuid, text[], text[], date, date, int, int), public.offers_page(uuid, text, int, int), public.fit_page(uuid, int, int), public.lender_totals(uuid), private.lending_deals(uuid);
begin;
-- Helper: the deals this person may see, with their place in the list. subs / offers: lines whose lender is not in the lender
-- list (they are kept inside the deal). funded: the dates of its fundings, null if it has none.
create or replace function private.lending_deals(ws uuid)
returns table(id uuid, code text, business text, amount numeric, stage text, pos float8, created_at timestamptz, subs jsonb, offers jsonb, stage_dates jsonb, funded timestamptz[])
language sql stable security definer set search_path = '' rows 2000 as $$
  select d.id, d.code, d.business, d.amount, d.stage, case when jsonb_typeof(d.extra->'pos') = 'number' then (d.extra->>'pos')::float8 else 0 end, date_trunc('milliseconds', d.created_at),
    case when jsonb_typeof(d.extra->'subsUnlinked') = 'array' then d.extra->'subsUnlinked' end, case when jsonb_typeof(d.extra->'offersUnlinked') = 'array' then d.extra->'offersUnlinked' end,
    case when jsonb_typeof(d.extra->'stageDates') = 'object' then d.extra->'stageDates' end,
    (select array_agg(f.funded_at) from public.fundings f where f.deal_id = d.id)
  from public.deals d where d.workspace_id = ws and d.id in (select r.id from private.readable_deals() as r(id))
$$;
revoke all on function private.lending_deals(uuid) from public, anon;
grant execute on function private.lending_deals(uuid) to authenticated;

-- One page of lender lines, newest sent first, with the numbers on the Stage and Status buttons.
create or replace function public.submissions_page(ws uuid, p_stages text[] default null, p_statuses text[] default null, p_from date default null, p_to date default null, p_skip int default 0, p_take int default 20)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with deals as materialized (select v.* from private.lending_deals(ws) v),
  lines as materialized (
    select d.id as deal_id, d.stage, d.pos, d.created_at, s.id, s.status, date_trunc('milliseconds', s.submitted_at) as sent, null::jsonb as loose, 0 as loose_no,
      case when jsonb_typeof(s.extra->'pos') = 'number' then (s.extra->>'pos')::float8 else 0 end as line_pos, date_trunc('milliseconds', s.created_at) as line_at
    from public.submissions s join deals d on d.id = s.deal_id where s.workspace_id = ws
    union all
    select d.id, d.stage, d.pos, d.created_at, null, x.v->>'status', case when jsonb_typeof(x.v->'date') = 'number' then timestamptz 'epoch' + (x.v->>'date')::float8 * interval '1 millisecond' end, x.v, x.n::int,
      case when jsonb_typeof(x.v->'pos') = 'number' then (x.v->>'pos')::float8 else 0 end, null
    from deals d cross join lateral jsonb_array_elements(d.subs) with ordinality as x(v, n)
  ), marked as materialized (
    select l.*, (p_from is null or coalesce((l.sent at time zone 'America/New_York')::date >= p_from, false)) and (p_to is null or coalesce((l.sent at time zone 'America/New_York')::date <= p_to, false)) as in_dates,
      (p_stages is null or l.stage = any(p_stages)) as in_stage, (p_statuses is null or coalesce(l.status = any(p_statuses), false)) as in_status from lines l
  ), near as materialized (
    select r.* from (select m.*, row_number() over (order by m.sent desc nulls last, m.pos, m.created_at, m.deal_id, m.line_pos, m.loose_no, m.line_at, m.id) as row_no from marked m where m.in_dates and m.in_stage and m.in_status) r
    where r.row_no > greatest(p_skip, 0) and r.row_no <= greatest(p_skip, 0)::bigint + least(greatest(p_take, 1), 100)
  )
  select jsonb_build_object('all', (select count(*) from marked), 'total', (select count(*) from marked m where m.in_dates and m.in_stage and m.in_status),
    'stages', coalesce((select jsonb_object_agg(g.stage, g.n) from (select m.stage, count(*) filter (where m.in_dates and m.in_status) as n from marked m group by m.stage) g), '{}'),
    'statuses', coalesce((select jsonb_object_agg(g.status, g.n) from (select m.status, count(*) filter (where m.in_dates and m.in_stage) as n from marked m where m.status is not null group by m.status) g), '{}'),
    'rows', coalesce((select jsonb_agg(jsonb_build_object('line', to_jsonb(s), 'deal', jsonb_build_object('code', d.code, 'business', d.business, 'amount', d.amount, 'stage', d.stage,
        'extra', case when n.loose is null then '{}' else jsonb_build_object('subsUnlinked', jsonb_build_array(n.loose)) end)) order by n.row_no)
      from near n join deals d on d.id = n.deal_id left join public.submissions s on s.id = n.id), '[]'))
$$;

-- One page of offers: waiting ones first, revised ones last, then newest first. Also the offers that wait on a decision, and the months of the Month list.
create or replace function public.offers_page(ws uuid, p_month text default '', p_skip int default 0, p_take int default 20)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with deals as materialized (select v.* from private.lending_deals(ws) v),
  lines as materialized (
    select d.id as deal_id, d.stage, d.pos, d.created_at, d.funded, o.id, o.status, o.amount::float8 as amount, o.points::float8 as points, date_trunc('milliseconds', o.offered_at) as at, null::jsonb as loose, 0 as loose_no,
      case when jsonb_typeof(o.extra->'pos') = 'number' then (o.extra->>'pos')::float8 else 0 end as line_pos, date_trunc('milliseconds', o.created_at) as line_at
    from public.offers o join deals d on d.id = o.deal_id where o.workspace_id = ws
    union all
    select d.id, d.stage, d.pos, d.created_at, d.funded, null, x.v->>'status', case when jsonb_typeof(x.v->'amount') = 'number' then (x.v->>'amount')::float8 end, case when jsonb_typeof(x.v->'points') = 'number' then (x.v->>'points')::float8 end,
      case when jsonb_typeof(x.v->'date') = 'number' then timestamptz 'epoch' + (x.v->>'date')::float8 * interval '1 millisecond' end, x.v, x.n::int, case when jsonb_typeof(x.v->'pos') = 'number' then (x.v->>'pos')::float8 else 0 end, null
    from deals d cross join lateral jsonb_array_elements(d.offers) with ordinality as x(v, n)
  ), found as materialized (
    select l.*, row_number() over (order by case l.status when 'Pending' then 0 when 'Revised' then 2 else 1 end, l.at desc nulls last, l.pos, l.created_at, l.deal_id, l.line_pos, l.loose_no, l.line_at, l.id) as row_no
    from lines l where l.stage <> 'ARC' and (p_month = '' or to_char(l.at at time zone 'America/New_York', 'YYYY-MM') = p_month)
  ), waiting as (   -- on an open deal without a funding
    select f.* from found f left join public.pipeline_stages s on s.workspace_id = ws and s.key = f.stage where f.status = 'Pending' and f.funded is null and coalesce(s.kind, 'open') = 'open'
  ), near as materialized (select f.* from found f where f.row_no > greatest(p_skip, 0) and f.row_no <= greatest(p_skip, 0)::bigint + least(greatest(p_take, 1), 100)),
  said as materialized (select distinct e.value as v from deals d cross join lateral jsonb_each_text(d.stage_dates) e where e.value is not null),
  worked as (   -- every day a deal was worked, as on the Deals page: a funded deal without a funding counts as funded today
    select l.at from lines l union all select s.submitted_at from public.submissions s join deals d on d.id = s.deal_id where s.workspace_id = ws
    union all select case when jsonb_typeof(x.v->'date') = 'number' then timestamptz 'epoch' + (x.v->>'date')::float8 * interval '1 millisecond' end from deals d cross join lateral jsonb_array_elements(d.subs) x(v)
    union all select d.created_at from deals d where not exists (select 1 from public.submissions s where s.deal_id = d.id) and coalesce(not d.subs @? '$[*].date ? (@ > 0)', true)
    union all select unnest(d.funded) from deals d union all select now() from deals d where d.stage = 'FND' and d.funded is null
    union all select s.v::timestamptz from said s where s.v ~ '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$')
  select jsonb_build_object('total', (select count(*) from found), 'waiting', (select count(*) from waiting),
    'worth', case when private.can_money(ws) then (select coalesce(sum(w.amount * w.points / 100 order by w.row_no), 0) from waiting w) end,
    'months', coalesce((select jsonb_agg(distinct to_char(w.at at time zone 'America/New_York', 'YYYY-MM')) from worked w where w.at > timestamptz 'epoch'), '[]'),
    'dates', coalesce((select jsonb_agg(s.v) from said s where s.v !~ '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$'), '[]'),   -- written another way: the page reads these itself
    'rows', coalesce((select jsonb_agg(jsonb_build_object('line', to_jsonb(o), 'funded', n.funded is not null or n.stage = 'FND', 'deal', jsonb_build_object('code', d.code, 'business', d.business, 'stage', d.stage,
        'extra', case when n.loose is null then '{}' else jsonb_build_object('offersUnlinked', jsonb_build_array(n.loose)) end)) order by n.row_no)
      from near n join deals d on d.id = n.deal_id left join public.offers o on o.id = n.id), '[]'))
$$;

-- One page of open deals, furthest stage first, with only what the match with the lenders needs.
create or replace function public.fit_page(ws uuid, p_skip int default 0, p_take int default 20)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with found as materialized (
    select d.id, row_number() over (order by s.position desc, d.pos, d.created_at, d.id) as row_no from private.lending_deals(ws) d join public.pipeline_stages s on s.workspace_id = ws and s.key = d.stage where s.kind = 'open'
  ), near as materialized (select f.* from found f where f.row_no > greatest(p_skip, 0) and f.row_no <= greatest(p_skip, 0)::bigint + least(greatest(p_take, 1), 100))
  select jsonb_build_object('total', (select count(*) from found), 'rows', coalesce((select jsonb_agg(jsonb_build_object(
      'deal', jsonb_build_object('code', d.code, 'business', d.business, 'industry', d.industry, 'state', d.state, 'stage', d.stage, 'product', d.product, 'amount', d.amount, 'monthly_revenue', d.monthly_revenue, 'avg_daily_balance', d.avg_daily_balance,
        'monthly_deposits', d.monthly_deposits, 'nsf_count', d.nsf_count, 'fico', d.fico, 'tib_months', d.tib_months, 'positions', d.positions, 'extra', jsonb_strip_nulls(jsonb_build_object('docsRest', d.extra->'docsRest', 'subsUnlinked', d.extra->'subsUnlinked'))),
      'documents', (select jsonb_agg(jsonb_build_object('doc_key', c.doc_key, 'received', c.received, 'file_name', null)) from public.documents c where c.deal_id = d.id and c.received),
      'subs', (select count(*) from public.submissions s where s.deal_id = d.id)) order by n.row_no)
    from near n join public.deals d on d.id = n.id where d.id = any(array(select x.id from near x))), '[]'))
$$;

-- For every lender: its lines by status, and its fundings. By the lender's own code (LN1); "c", the commission, only for roles that may see it.
create or replace function public.lender_totals(ws uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with deals as materialized (select v.* from private.lending_deals(ws) v), money as materialized (select private.can_money(ws) as yes),
  lines as (
    select l.code, s.status from public.submissions s join deals d on d.id = s.deal_id join public.lenders l on l.id = s.lender_id where s.workspace_id = ws
    union all select x.v->>'lender', x.v->>'status' from deals d cross join lateral jsonb_array_elements(d.subs) x(v)
  ), paid as (
    select f.deal_id, f.lender_id, f.extra, f.amount, f.commission, f.funded_at from public.fundings f where (select m.yes from money m) and f.workspace_id = ws
    union all select f.deal_id, f.lender_id, f.extra, f.amount, null, f.funded_at from public.fundings_team f where not (select m.yes from money m) and f.workspace_id = ws
  ), offered as (   -- of a funded deal without a funding, the old system counts the accepted offer, else the first one, else the deal itself
    select distinct on (o.deal_id) o.* from (
      select d.id as deal_id, l.code, x.status, x.amount::float8 as amount, x.points::float8 as points, case when jsonb_typeof(x.extra->'pos') = 'number' then (x.extra->>'pos')::float8 else 0 end as line_pos, 0 as loose_no, date_trunc('milliseconds', x.created_at) as line_at, x.id
      from deals d join public.offers x on x.deal_id = d.id join public.lenders l on l.id = x.lender_id where d.stage = 'FND' and d.funded is null
      union all select d.id, x.v->>'lender', x.v->>'status', case when jsonb_typeof(x.v->'amount') = 'number' then (x.v->>'amount')::float8 end, case when jsonb_typeof(x.v->'points') = 'number' then (x.v->>'points')::float8 end,
        case when jsonb_typeof(x.v->'pos') = 'number' then (x.v->>'pos')::float8 else 0 end, x.n::int, null, null from deals d cross join lateral jsonb_array_elements(d.offers) with ordinality x(v, n) where d.stage = 'FND' and d.funded is null) o
    order by o.deal_id, (o.status = 'Accepted') desc nulls last, o.line_pos, o.loose_no, o.line_at, o.id
  ), funds as (
    select coalesce(p.extra->>'lender', l.code) as code, p.amount::float8 as amount, p.commission::float8 as commission, d.pos, d.created_at, d.id, date_trunc('milliseconds', p.funded_at) as at
    from paid p join deals d on d.id = p.deal_id left join public.lenders l on l.id = p.lender_id
    union all select o.code, o.amount, case when (select m.yes from money m) then floor(o.amount * o.points / 100 + 0.5) end, d.pos, d.created_at, d.id, now() from offered o join deals d on d.id = o.deal_id
  ), a as (select l.code, count(*) as n, count(*) filter (where l.status = 'Approved') as ap, count(*) filter (where l.status = 'Declined') as dec, count(*) filter (where l.status in ('Submitted', 'In review')) as wait from lines l group by l.code),
  b as (select f.code, count(*) as f, sum(f.amount order by f.pos, f.created_at, f.id, f.at) as v, sum(f.commission order by f.pos, f.created_at, f.id, f.at) as c from funds f group by f.code)
  select coalesce(jsonb_object_agg(l.code, jsonb_strip_nulls(jsonb_build_object('n', coalesce(a.n, 0), 'ap', coalesce(a.ap, 0), 'dec', coalesce(a.dec, 0), 'wait', coalesce(a.wait, 0), 'f', coalesce(b.f, 0), 'v', coalesce(b.v, 0), 'c', b.c))), '{}')
  from public.lenders l left join a on a.code = l.code left join b on b.code = l.code where l.workspace_id = ws and l.code is not null and (a.code is not null or b.code is not null)
$$;

revoke all on function public.submissions_page(uuid, text[], text[], date, date, int, int), public.offers_page(uuid, text, int, int), public.fit_page(uuid, int, int), public.lender_totals(uuid) from public, anon;
grant execute on function public.submissions_page(uuid, text[], text[], date, date, int, int), public.offers_page(uuid, text, int, int), public.fit_page(uuid, int, int), public.lender_totals(uuid) to authenticated;
commit;
notify pgrst, 'reload schema';
