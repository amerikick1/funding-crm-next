-- READ ONLY. Changes nothing. Run in the Supabase SQL editor after 20270102000056_fast_lending.sql and copy the whole result table.
-- For every active person with a login it compares the fast pages with the normal access rules, as if that person were logged in:
--   lines, offers, open_deals   how many the normal rules give / how many the fast pages count. Must be equal
--   wrong_lines, wrong_offers   rows on the first pages (100 lines, 100 offers) that are not among the newest by the normal rules. Must be 0
--   by_lender                   the lender totals added up against the same lines and the same funded amount. Must be ok
--   may_see_commission          what the role allows; commission_shown must be false when this is false
--   seconds                     time in the database for the first page of Submissions, Offers, Lenders and Lender fit together
-- Lines whose lender is not in the lender list are kept inside the deal; they are counted on both sides.
-- The last line checks that people who are not logged in cannot use it. result must be OK on every line.
begin transaction read only;
do $$
declare p record; out jsonb := '[]'; ws uuid; money boolean; s jsonb; o jsonb; l jsonb; f jsonb; t timestamptz; secs numeric; n_lines int; n_offers int; n_open int; bad_lines int; bad_offers int; n_known int; vol numeric; made numeric; totals boolean; shown boolean;
begin
  for p in select m.name, m.access, m.user_id, m.workspace_id from public.members m where m.active and m.user_id is not null order by m.access, m.name loop
    ws := p.workspace_id;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', p.user_id, 'role', 'authenticated')::text, true), set_config('request.jwt.claim.sub', p.user_id::text, true);
    set local role authenticated;
    money := private.can_money(ws);
    t := clock_timestamp();
    s := public.submissions_page(ws); o := public.offers_page(ws); l := public.lender_totals(ws); f := public.fit_page(ws);
    secs := round(extract(epoch from clock_timestamp() - t)::numeric, 2);
    s := public.submissions_page(ws, p_take => 100); o := public.offers_page(ws, p_take => 100);
    -- the same through the normal rules
    select count(*) into n_known from public.submissions x where x.workspace_id = ws and x.deal_id in (select d.id from public.deals d where d.workspace_id = ws);
    select n_known + coalesce(sum(jsonb_array_length(d.extra->'subsUnlinked')), 0) into n_lines from public.deals d where d.workspace_id = ws;
    select (select count(*) from public.offers x join public.deals d on d.id = x.deal_id where x.workspace_id = ws and d.stage <> 'ARC') + coalesce(sum(jsonb_array_length(d.extra->'offersUnlinked')), 0) into n_offers from public.deals d where d.workspace_id = ws and d.stage <> 'ARC';
    select count(*) into n_open from public.deals d join public.pipeline_stages g on g.workspace_id = d.workspace_id and g.key = d.stage where d.workspace_id = ws and g.kind = 'open';
    select count(*) into bad_lines from jsonb_array_elements(s->'rows') q(x) where jsonb_typeof(q.x->'line') = 'object' and (not exists (select 1 from public.submissions y where y.id = (q.x->'line'->>'id')::uuid)
      or (select count(*) from public.submissions y where y.workspace_id = ws and date_trunc('milliseconds', y.submitted_at) > date_trunc('milliseconds', (q.x->'line'->>'submitted_at')::timestamptz)) >= 100);
    select count(*) into bad_offers from jsonb_array_elements(o->'rows') q(x) where jsonb_typeof(q.x->'line') = 'object' and not exists (select 1 from public.offers y join public.deals d on d.id = y.deal_id where y.id = (q.x->'line'->>'id')::uuid and d.stage <> 'ARC');
    if money then select coalesce(sum(y.amount), 0) into vol from public.fundings y where y.workspace_id = ws and (y.lender_id is not null or y.extra->>'lender' in (select z.code from public.lenders z where z.workspace_id = ws));
    else select coalesce(sum(y.amount), 0) into vol from public.fundings_team y where y.workspace_id = ws and (y.lender_id is not null or y.extra->>'lender' in (select z.code from public.lenders z where z.workspace_id = ws)); end if;
    -- a funded deal without a funding also counts (as in the old system), so the fast amount may be higher by those only
    select count(*) into made from public.deals d where d.workspace_id = ws and d.stage = 'FND' and not exists (select 1 from public.fundings_team y where y.deal_id = d.id);
    select coalesce(sum((e.value->>'n')::int), 0) >= n_known and (abs(coalesce(sum((e.value->>'v')::numeric), 0) - vol) < 0.01 or (made > 0 and coalesce(sum((e.value->>'v')::numeric), 0) > vol)), coalesce(bool_or(e.value ? 'c'), false) into totals, shown from jsonb_each(l) e;
    shown := shown or jsonb_typeof(o->'worth') = 'number';
    reset role;
    out := out || jsonb_build_object('person', p.name, 'role', p.access, 'lines', n_lines || ' / ' || (s->>'all'), 'offers', n_offers || ' / ' || (o->>'total'), 'open_deals', n_open || ' / ' || (f->>'total'), 'wrong_lines', bad_lines, 'wrong_offers', bad_offers,
      'by_lender', case when totals then 'ok' else 'WRONG' end, 'may_see_commission', money, 'commission_shown', shown, 'seconds', secs,
      'result', case when n_lines = (s->>'all')::int and n_offers = (o->>'total')::int and n_open = (f->>'total')::int and bad_lines + bad_offers = 0 and totals and (money or not shown) then 'OK' else 'WRONG' end);
  end loop;
  out := out || jsonb_build_object('person', '(not logged in)', 'role', 'anon', 'result', case when has_schema_privilege('anon', 'private', 'usage') or has_function_privilege('anon', 'private.lending_deals(uuid)', 'execute')
    or has_function_privilege('anon', 'public.submissions_page(uuid,text[],text[],date,date,int,int)', 'execute') or has_function_privilege('anon', 'public.offers_page(uuid,text,int,int)', 'execute')
    or has_function_privilege('anon', 'public.fit_page(uuid,int,int)', 'execute') or has_function_privilege('anon', 'public.lender_totals(uuid)', 'execute') then 'WRONG' else 'OK' end);
  perform set_config('crm.fast_lending_check', out::text, false);   -- only keeps the result for the next line
end $$;
commit;
select * from jsonb_to_recordset(current_setting('crm.fast_lending_check')::jsonb) as r(person text, role text, lines text, offers text, open_deals text, wrong_lines int, wrong_offers int, by_lender text, may_see_commission boolean, commission_shown boolean, seconds numeric, result text);
