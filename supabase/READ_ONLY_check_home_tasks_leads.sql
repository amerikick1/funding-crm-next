-- READ ONLY. Changes nothing. Run in the Supabase SQL editor after 20270102000055_home_tasks_leads.sql and copy the whole result table.
-- For every active person with a login it compares the fast Home, Tasks and Leads with the normal access rules, as if that person were logged in:
--   deals_wrong, tasks_wrong, leads_wrong   records the fast pages leave out or show too many. Must be 0
--   numbers_wrong                           which numbers of Home differ when counted through the normal rules. Must be empty
--   may_see_commission                      what the role allows; commission_sent must be false when this is false
--   home_s, tasks_s, leads_s                seconds in the database
-- The last line checks that people who are not logged in cannot use the functions. result must be OK on every line.
begin transaction read only;
do $$
declare p record; out jsonb := '[]'; ws uuid; money boolean; h jsonb; k jsonb; l jsonb; want jsonb; have jsonb; sent boolean; odd boolean; d_wrong int; t_wrong int; l_wrong int; diff text; t0 timestamptz; s1 numeric; s2 numeric; s3 numeric;
  day date := (now() at time zone 'America/New_York')::date; today timestamptz; month timestamptz;
  docs jsonb := '{"":["app","bs1","bs2","bs3","bs4","dl","vc","stips"]}';
begin
  today := day::timestamp at time zone 'America/New_York'; month := date_trunc('month', day::timestamp) at time zone 'America/New_York';
  for p in select m.name, m.access, m.user_id, m.workspace_id from public.members m where m.active and m.user_id is not null order by m.access, m.name loop
    ws := p.workspace_id;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', p.user_id, 'role', 'authenticated')::text, true), set_config('request.jwt.claim.sub', p.user_id::text, true);
    set local role authenticated;
    money := private.can_money(ws);
    t0 := clock_timestamp(); h := public.home_page(ws, day, today, month, docs); s1 := round(extract(epoch from clock_timestamp() - t0)::numeric, 2);
    t0 := clock_timestamp(); k := public.tasks_page(ws, day, 'open', 0, 100); s2 := round(extract(epoch from clock_timestamp() - t0)::numeric, 2);
    t0 := clock_timestamp(); l := public.leads_page(ws); s3 := round(extract(epoch from clock_timestamp() - t0)::numeric, 2);
    select count(*) into d_wrong from (select d.id from public.deals d where d.workspace_id = ws) a full join (select x.id from private.home_deals(ws) x) b on b.id = a.id where a.id is null or b.id is null;
    select abs(count(*) - (k->'counts'->>'open')::int - (k->'counts'->>'done')::int) into t_wrong from public.tasks t where t.workspace_id = ws;
    select abs(count(*) - (l->>'all')::int) into l_wrong from public.leads x where x.workspace_id = ws;
    select jsonb_build_object(
      'open', (select count(*) from public.deals d left join public.pipeline_stages s on s.workspace_id = ws and s.key = d.stage where d.workspace_id = ws and coalesce(s.kind, 'open') = 'open'),
      'new', (select count(*) from public.deals d where d.workspace_id = ws and d.created_at >= today),
      'offers', (select count(*) from public.deals d where d.workspace_id = ws and d.stage = 'OFR'),
      'ready', (select count(*) from public.deals d where d.workspace_id = ws and d.stage = 'RDY'),
      'month', (select count(*) from public.deals d where d.workspace_id = ws and (d.external_ref like 'GS-%' or d.created_at >= month)),
      'renewals', (select count(distinct f.deal_id) from public.fundings_team f where f.workspace_id = ws and f.renewal_date is not null),
      'funded', case when money then (select round(coalesce(sum(f.amount), 0), 2) from public.fundings f where f.workspace_id = ws and f.funded_at >= month) end,
      'commission', case when money then (select round(coalesce(sum(f.commission), 0), 2) from public.fundings f where f.workspace_id = ws and f.funded_at >= month) end,
      'overdue', (select count(*) from public.tasks t where t.workspace_id = ws and not t.done and coalesce(t.due_date, date '1900-01-01') < day)) into want;
    have := jsonb_build_object('open', h->'open', 'new', h->'new', 'offers', h->'offers'->'n', 'ready', jsonb_array_length(h->'ready'), 'month', (select coalesce(sum((m.value->>'n')::int), 0) from jsonb_each(h->'month') m),
      'renewals', jsonb_array_length(h->'renewals'), 'funded', round((h->'funded'->>'amount')::numeric, 2), 'commission', round((h->'funded'->>'commission')::numeric, 2), 'overdue', k->'counts'->'overdue');
    -- a deal in Funded without a funding: the old system makes one up and so does Home, so these two sums are then not compared
    odd := exists (select 1 from public.deals d where d.workspace_id = ws and d.stage = 'FND' and not exists (select 1 from public.fundings_team f where f.deal_id = d.id));
    select string_agg(w.key || ': ' || (w.value #>> '{}') || ' / ' || coalesce(have->>w.key, '-'), ', ') into diff from jsonb_each(want) w where not (odd and w.key in ('funded', 'commission')) and (w.value #>> '{}') is distinct from (have->>w.key) and ((w.value #>> '{}')::numeric is distinct from (have->>w.key)::numeric);
    sent := coalesce(h->>'weighted', h->>'funded', h->'offers'->>'commission') is not null or h::text like '%"points"%';
    reset role;
    out := out || jsonb_build_object('person', p.name, 'role', p.access, 'deals_wrong', d_wrong, 'tasks_wrong', t_wrong, 'leads_wrong', l_wrong, 'numbers_wrong', coalesce(diff, ''), 'may_see_commission', money, 'commission_sent', sent,
      'home_s', s1, 'tasks_s', s2, 'leads_s', s3, 'result', case when d_wrong + t_wrong + l_wrong = 0 and diff is null and (money or not sent) then 'OK' else 'WRONG' end);
  end loop;
  out := out || jsonb_build_object('person', '(not logged in)', 'role', 'anon', 'result', case when has_function_privilege('anon', 'private.home_deals(uuid)', 'execute') or has_function_privilege('anon', 'public.home_page(uuid,date,timestamptz,timestamptz,jsonb,boolean)', 'execute')
    or has_function_privilege('anon', 'public.tasks_page(uuid,date,text,int,int)', 'execute') or has_function_privilege('anon', 'public.leads_page(uuid,text,int,int)', 'execute') then 'WRONG' else 'OK' end);
  perform set_config('crm.home_check', out::text, false);   -- only keeps the result for the next line
end $$;
commit;
select * from jsonb_to_recordset(current_setting('crm.home_check')::jsonb) as r(person text, role text, deals_wrong int, tasks_wrong int, leads_wrong int, numbers_wrong text, may_see_commission boolean, commission_sent boolean,
  home_s numeric, tasks_s numeric, leads_s numeric, result text);
