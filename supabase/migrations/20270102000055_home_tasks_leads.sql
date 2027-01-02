-- Read-only: the numbers of Home and one page of Tasks and of Leads, for the fast pages. Changes no data and no access rules.
-- Needs 20270102000054_deals_page.sql (private.deals_order). Until this file is run, the three pages simply work as before.
--   public.tasks_page, public.leads_page, public.home_page
--                        run as the person who is logged in: tasks, leads, offers, fundings and documents are read through the
--                        normal access rules. Commission is only worked out for roles that may see it.
--   private.home_deals   the helper for Home: the deals of private.deals_order, which starts from private.readable_deals(), the
--                        list of deals this person may see (…045). It lives in the private schema, which the API does not offer.
-- The rules are those of lib/crm/calc.ts, components/pages/HomePage.tsx, TasksPage.tsx and LeadsPage.tsx. Sums are added up in the
-- order and with the kind of number the page uses (float8), so they are equal to the last digit.
-- Check after running: supabase/READ_ONLY_check_home_tasks_leads.sql
-- Undo: drop function public.home_page(uuid, date, timestamptz, timestamptz, jsonb, boolean); drop function public.tasks_page(uuid, date, text, int, int); drop function public.leads_page(uuid, text, int, int); drop function private.home_deals(uuid);
begin;

-- ---------- Tasks: one page of a filter, by due date, and how many every filter has ----------
-- p_day: today where the person is. late: overdue and mine (Home, My view). odd: a due date the page reads in its own way, so it is left to the old system.
create or replace function public.tasks_page(ws uuid, p_day date, p_filter text default 'mine', p_skip int default 0, p_take int default 20)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with me as materialized (select coalesce((select coalesce(nullif(m.legacy_key, ''), m.id::text) from public.members m where m.id = private.my_member_id(ws)), 'u1') as key),
  task as materialized (
    select t.id, t.deal_id, nullif(t.extra->>'deal', '') as link, t.done, coalesce(t.extra->>'owner', nullif(m.legacy_key, ''), m.id::text, '') as owner,
      coalesce(t.due_date::text, t.extra->>'due', '') as due, coalesce(t.due_date, case when coalesce(t.extra->>'due', '') = '' then date '1900-01-01' end) as day,   -- no date counts as 1900, as on the page
      coalesce(case when jsonb_typeof(t.extra->'pos') = 'number' then (t.extra->>'pos')::float8 end, 0) as pos, date_trunc('milliseconds', t.created_at) as made
    from public.tasks t left join public.members m on m.id = t.owner_id where t.workspace_id = ws
  ), deal as materialized (   -- the deals the tasks belong to, through the normal access rules
    select d.id, d.code, d.business, d.stage from public.deals d where d.workspace_id = ws
      and (d.id = any(array(select x.deal_id from task x where x.link is null and x.deal_id is not null)) or d.code = any(array(select x.link from task x where x.link is not null)))
  ), sorted as materialized (
    select x.*, d.id as deal, x.owner = (select key from me) as mine, coalesce(s.kind in ('won','lost'), false) as closed
    from task x left join deal d on case when x.link is null then d.id = x.deal_id else d.code = x.link end
      left join public.pipeline_stages s on s.workspace_id = ws and s.key = d.stage
  ), found as (
    select f.id, f.deal, row_number() over (order by f.due collate "C", f.pos, f.made, f.id) as row_no from sorted f
    where case p_filter when 'mine' then not f.done and f.mine when 'open' then not f.done when 'overdue' then not f.done and f.day < p_day when 'today' then not f.done and f.day = p_day
      when 'upcoming' then not f.done and f.day > p_day when 'done' then f.done when 'closed' then f.closed else false end
  ), page as materialized (
    select f.* from found f where f.row_no > greatest(p_skip, 0) and f.row_no <= greatest(p_skip, 0)::bigint + least(greatest(p_take, 1), 100)
  )
  select jsonb_build_object(
    'counts', (select jsonb_build_object('mine', count(*) filter (where not f.done and f.mine), 'open', count(*) filter (where not f.done), 'overdue', count(*) filter (where not f.done and f.day < p_day),
        'today', count(*) filter (where not f.done and f.day = p_day), 'upcoming', count(*) filter (where not f.done and f.day > p_day), 'done', count(*) filter (where f.done),
        'closed', count(*) filter (where f.closed), 'late', count(*) filter (where not f.done and f.mine and f.day < p_day)) from sorted f),
    'odd', (select coalesce(bool_or(f.day is null), false) from sorted f),
    'rows', coalesce((select jsonb_agg(to_jsonb(t) order by p.row_no) from public.tasks t join page p on p.id = t.id where t.id = any(array(select x.id from page x))), '[]'::jsonb),
    'deals', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'code', d.code, 'business', d.business)) from deal d where d.id in (select p.deal from page p)), '[]'::jsonb))
$$;

-- ---------- Leads: one page of a status ('' = all), newest first, and how many every status has ----------
create or replace function public.leads_page(ws uuid, p_status text default '', p_skip int default 0, p_take int default 50)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with lead as materialized (
    select l.id, l.status, date_trunc('milliseconds', l.created_at) as made, coalesce(case when jsonb_typeof(l.extra->'pos') = 'number' then (l.extra->>'pos')::float8 end, 0) as pos
    from public.leads l where l.workspace_id = ws
  ), page as materialized (
    select f.* from (select x.id, row_number() over (order by x.made desc, x.pos, x.id) as row_no from lead x where p_status = '' or x.status = p_status) f
    where f.row_no > greatest(p_skip, 0) and f.row_no <= greatest(p_skip, 0)::bigint + least(greatest(p_take, 1), 100)
  )
  select jsonb_build_object(
    'all', (select count(*) from lead),
    'counts', coalesce((select jsonb_object_agg(c.status, c.n) from (select x.status, count(*) as n from lead x group by x.status) c), '{}'::jsonb),
    'rows', coalesce((select jsonb_agg(to_jsonb(l) - 'notes' order by p.row_no) from public.leads l join page p on p.id = l.id where l.id = any(array(select x.id from page x))), '[]'::jsonb))
$$;

-- ---------- Home ----------
-- Helper: the deals this person may see, in the order of the page (n), with only what the numbers need.
create or replace function private.home_deals(ws uuid)
returns table(n bigint, id uuid, code text, business text, stage text, owner text, product text, amount float8, ref text, created_at timestamptz, last_at timestamptz, docs jsonb, loose jsonb)
language sql stable security definer set search_path = '' rows 2000 as $$
  select row_number() over (order by o.pos, date_trunc('milliseconds', d.created_at), d.id), d.id, d.code, d.business, d.stage,
    case when d.owner_id is null then coalesce(d.extra->>'owner', '') else coalesce(nullif(m.legacy_key, ''), m.id::text, '') end,
    d.product, d.amount::float8, d.external_ref, d.created_at, o.last_at, d.extra->'docsRest', d.extra->'offersUnlinked'
  from private.deals_order(ws) o join public.deals d on d.id = o.id left join public.members m on m.id = d.owner_id
$$;

-- p_day: today, p_today: when today began, p_month: when this month began, all where the person is. p_docs: the documents each product needs ('' = any other product), from calc.ts.
create or replace function public.home_page(ws uuid, p_day date, p_today timestamptz, p_month timestamptz, p_docs jsonb, p_mine boolean default false)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with who as materialized (
    select private.can_money(ws) as money, w.default_points::float8 as points, w.legacy_state->'pdocs' as pdocs,
      coalesce((select coalesce(nullif(m.legacy_key, ''), m.id::text) from public.members m where m.id = private.my_member_id(ws)), 'u1') as me
    from public.workspaces w where w.id = ws
  ), stage as materialized (select s.key, s.kind, s.probability::float8 as prob, row_number() over (order by s.position) - 1 as i from public.pipeline_stages s where s.workspace_id = ws),
  d as materialized (   -- a stage that is not in the list counts as open, as on the page
    select h.*, coalesce(s.kind, 'open') = 'open' as open, coalesce(s.prob, 0) as prob, coalesce(s.i, -1) as i
    from private.home_deals(ws) h left join stage s on s.key = h.stage where not p_mine or h.owner = (select w.me from who w)
  ), offer as materialized (   -- in the order of the page; "loose" ones have a lender that is not in the lender list and are kept inside the deal
    select o.deal_id, coalesce(o.amount::float8, 0) as amount, coalesce(o.points::float8, 0) as points, o.status,
      array[coalesce(case when jsonb_typeof(o.extra->'pos') = 'number' then (o.extra->>'pos')::float8 end, 0), 0, extract(epoch from date_trunc('milliseconds', o.created_at))::float8] as at, o.id::text as tie
    from public.offers o where o.workspace_id = ws and o.deal_id in (select x.id from d x)
    union all
    select x.id, coalesce(case when jsonb_typeof(l.o->'amount') = 'number' then (l.o->>'amount')::float8 end, 0), coalesce(case when jsonb_typeof(l.o->'points') = 'number' then (l.o->>'points')::float8 end, 0), coalesce(l.o->>'status', ''),
      array[coalesce(case when jsonb_typeof(l.o->'pos') = 'number' then (l.o->>'pos')::float8 end, 0), 1, l.k], ''
    from d x cross join lateral jsonb_array_elements(case when jsonb_typeof(x.loose) = 'array' then x.loose else '[]'::jsonb end) with ordinality l(o, k)
  ), best as materialized (   -- {amount, points} of the accepted offer, the best pending one, the first one; and the highest one still alive
    select o.deal_id, (array_agg(array[o.amount, o.points] order by o.at, o.tie) filter (where o.status = 'Accepted'))[1:1] as accepted,
      (array_agg(array[o.amount, o.points] order by o.amount * o.points desc, o.at, o.tie) filter (where o.status = 'Pending'))[1:1] as pending,
      (array_agg(array[o.amount, o.points] order by o.at, o.tie))[1:1] as first, max(o.amount) filter (where o.status not in ('Declined','Revised')) as top
    from offer o group by o.deal_id
  ), saved as materialized (   -- the view without commission for roles that may not see it
    select f.id, f.code, f.deal_id, f.lender_id, f.amount::float8 as amount, f.commission::float8 as commission, date_trunc('milliseconds', f.funded_at) as at, f.renewal_date, f.extra
    from public.fundings f where (select w.money from who w) and f.workspace_id = ws and f.deal_id in (select x.id from d x)
    union all
    select f.id, f.code, f.deal_id, f.lender_id, f.amount::float8, null, date_trunc('milliseconds', f.funded_at), f.renewal_date, f.extra
    from public.fundings_team f where not (select w.money from who w) and f.workspace_id = ws and f.deal_id in (select x.id from d x)
  ), funding as materialized (   -- a deal in Funded without a funding gets one made up by the old system (crm-engine.js, extend2), dated now
    select f.deal_id, f.amount, f.commission, f.at, f.id::text as tie from saved f
    union all
    select x.id, v.amount, floor(v.amount * v.points / 100 + 0.5), now(), '' from d x left join best b on b.deal_id = x.id cross join who w
      cross join lateral (select coalesce(b.accepted[1][1], b.first[1][1], x.amount) as amount, coalesce(b.accepted[1][2], b.first[1][2], w.points) as points) v
    where w.money and x.stage = 'FND' and not exists (select 1 from saved f where f.deal_id = x.id)
  ), worth as materialized (   -- value: the best live offer, else the amount asked. commission: of the newest funding, else of the best offer, else at the default points
    select x.n, x.stage, x.open, x.prob, case when b.accepted is not null then b.accepted[1][1] when b.top is not null then b.top else x.amount end as value,
      case when not w.money then null when f.deal_id is not null then coalesce(f.commission, 0) else floor(coalesce(b.accepted[1][1] * b.accepted[1][2], b.pending[1][1] * b.pending[1][2], x.amount * coalesce(nullif(w.points, 0), 5)) / 100 + 0.5) end as commission
    from d x cross join who w left join best b on b.deal_id = x.id
      left join (select distinct on (y.deal_id) y.deal_id, y.commission from funding y order by y.deal_id, y.at desc, y.tie desc) f on f.deal_id = x.id
  ), got as materialized (select c.deal_id, c.doc_key from public.documents c where c.workspace_id = ws and c.received and c.deal_id in (select x.id from d x where x.open)),
  gap as materialized (   -- documents still missing: open deals from Application on; ID and voided check only from Offer Accepted on
    select x.id, count(*) as k from d x cross join who w cross join (select coalesce((select s.i from stage s where s.key = 'APP'), -1) as app, (select s.i from stage s where s.key = 'ACC') as acc) p
      cross join lateral jsonb_array_elements_text(case when jsonb_typeof(w.pdocs->x.product) = 'array' then w.pdocs->x.product else coalesce(p_docs->x.product, p_docs->'') end) doc(key)
    where x.open and x.i >= p.app and (doc.key not in ('dl','vc') or x.i >= p.acc) and coalesce(x.docs->doc.key, 'false') in ('false', 'null', '0', '""')
      and not exists (select 1 from got g where g.deal_id = x.id and g.doc_key = doc.key)
    group by x.id
  ), month as (select x.stage, count(*) as n, sum(x.amount order by x.n) as v from d x where x.ref like 'GS-%' or x.created_at >= p_month group by x.stage),
  renewal as (   -- the newest funding that has a renewal date
    select distinct on (f.deal_id) x.n, x.code, x.business, x.owner, f.code as funding, f.lender_id, f.at, f.renewal_date, f.extra from saved f join d x on x.id = f.deal_id where f.renewal_date is not null order by f.deal_id, f.at desc, f.id
  )
  select jsonb_build_object(
    'open', (select count(*) from d x where x.open), 'new', (select count(*) from d x where x.created_at >= p_today), 'stalled', (select count(*) from d x where x.open and x.last_at < now() - interval '72 hours'),
    'pipe', (select jsonb_build_object('n', count(*), 'v', coalesce(sum(x.value order by x.n), 0)) from worth x where x.stage in ('OFR','ACC','ONA')),
    'weighted', (select case when w.money then (select coalesce(sum(x.commission * x.prob order by x.n), 0) from worth x where x.open) end from who w),
    'offers', (select jsonb_build_object('n', count(*), 'first', (array_agg(x.code order by x.n))[1], 'commission', (select case when w.money then (select coalesce(sum(y.commission order by y.n), 0) from worth y where y.open and y.stage = 'OFR') end from who w)) from d x where x.open and x.stage = 'OFR'),
    'ready', coalesce((select jsonb_agg(x.business order by x.n) from d x where x.open and x.stage = 'RDY'), '[]'::jsonb),
    'missing', (select jsonb_build_object('n', count(*), 'items', coalesce(sum(g.k), 0)) from gap g),
    'funded', (select case when w.money then (select jsonb_build_object('n', count(*), 'merchants', count(distinct f.deal_id), 'amount', coalesce(sum(f.amount order by x.n, f.at, f.tie), 0), 'commission', coalesce(sum(f.commission order by x.n, f.at, f.tie), 0))
      from funding f join d x on x.id = f.deal_id where f.at >= p_month) end from who w),
    'month', coalesce((select jsonb_object_agg(m.stage, jsonb_build_object('n', m.n, 'v', m.v)) from month m), '{}'::jsonb),
    'renewals', coalesce((select jsonb_agg(jsonb_build_object('code', r.code, 'business', r.business, 'owner', r.owner, 'funding', jsonb_build_object('code', r.funding, 'lender_id', r.lender_id, 'funded_at', r.at, 'renewal_date', r.renewal_date,
      'extra', jsonb_strip_nulls(jsonb_build_object('lender', r.extra->'lender', 'nextCheckDate', r.extra->'nextCheckDate', 'nextCheckReason', r.extra->'nextCheckReason')))) order by r.n) from renewal r), '[]'::jsonb))
$$;

revoke all on function private.home_deals(uuid) from public, anon;
grant execute on function private.home_deals(uuid) to authenticated;
revoke all on function public.home_page(uuid, date, timestamptz, timestamptz, jsonb, boolean), public.tasks_page(uuid, date, text, int, int), public.leads_page(uuid, text, int, int) from public, anon;
grant execute on function public.home_page(uuid, date, timestamptz, timestamptz, jsonb, boolean), public.tasks_page(uuid, date, text, int, int), public.leads_page(uuid, text, int, int) to authenticated;
commit;
notify pgrst, 'reload schema';
