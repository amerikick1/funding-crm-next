-- READ ONLY. Changes nothing. Run in the Supabase SQL editor after 20270102000054_deals_page.sql and copy the whole result table.
-- For every active person with a login it compares the fast Deals list with the normal access rules, as if that person were logged in:
--   deals_normal / deals_fast   how many deals the normal rules give, and how many the fast list uses. Must be equal
--   missing, extra, wrong_order deals the fast list leaves out, shows too many, or puts in another place. Must be 0
--   first, page_90, last        the page itself against the normal order. Must be ok
--   may_see_commission          what the role allows; commissions_shown must be 0 when this is false
--   seconds                     time in the database for the first 20 deals
-- The last line checks that people who are not logged in cannot use it. result must be OK on every line.
begin transaction read only;
do $$
declare p record; out jsonb := '[]'; normal uuid[]; fast uuid[]; shown uuid[]; pages text[]; r jsonb; ws uuid; money boolean; coms int; skip int; t timestamptz; secs numeric; n_normal int; n_missing int; n_extra int; n_order int;
begin
  for p in select m.name, m.access, m.user_id, m.workspace_id from public.members m where m.active and m.user_id is not null order by m.access, m.name loop
    ws := p.workspace_id; pages := '{}'; coms := 0;
    perform set_config('request.jwt.claims', jsonb_build_object('sub', p.user_id, 'role', 'authenticated')::text, true), set_config('request.jwt.claim.sub', p.user_id::text, true);
    set local role authenticated;
    money := private.can_money(ws);
    -- as the page works today: everything through the normal rules, then sorted
    select coalesce(array_agg(d.id order by date_trunc('milliseconds', greatest(d.created_at, d.updated_at, x.t)) desc,
        coalesce(case when jsonb_typeof(d.extra->'pos') = 'number' then (d.extra->>'pos')::float8 end, 0), date_trunc('milliseconds', d.created_at), d.id), '{}') into normal
      from public.deals d left join (select y.deal_id, max(y.t) as t from (
        select a.deal_id, a.occurred_at as t from public.activities a where money and a.workspace_id = ws
        union all select a.deal_id, a.occurred_at from public.activities_team a where not money and a.workspace_id = ws
        union all select s.deal_id, s.updated_at from public.submissions s where s.workspace_id = ws
        union all select o.deal_id, o.updated_at from public.offers o where o.workspace_id = ws) y group by y.deal_id) x on x.deal_id = d.id
      where d.workspace_id = ws;
    n_normal := cardinality(normal);
    select coalesce(array_agg(f.id order by f.last_at desc, f.pos, date_trunc('milliseconds', f.created_at), f.id), '{}') into fast from private.deals_order(ws) f;
    select count(*) into n_missing from unnest(normal) a where a <> all(fast);
    select count(*) into n_extra from unnest(fast) a where a <> all(normal);
    select count(*) into n_order from unnest(normal, fast) as z(a, b) where z.a is distinct from z.b;
    -- the page leaves archived deals out
    select coalesce(array_agg(z.id order by z.n), '{}') into normal from unnest(normal) with ordinality z(id, n) join public.deals d on d.id = z.id where d.stage <> 'ARC';
    foreach skip in array array[0, 1780, greatest(0, (cardinality(normal) - 1) / 20 * 20)] loop
      t := clock_timestamp();
      r := public.deals_page(ws, p_skip => skip);
      if skip = 0 and cardinality(pages) = 0 then secs := round(extract(epoch from clock_timestamp() - t)::numeric, 2); end if;
      select coalesce(array_agg((q.x->'deal'->>'id')::uuid order by q.n), '{}') into shown from jsonb_array_elements(r->'rows') with ordinality q(x, n);
      pages := pages || case when shown = normal[skip + 1 : skip + 20] and (r->>'total')::int = cardinality(normal) then 'ok' else 'WRONG' end;
      coms := coms + (select count(*) from jsonb_array_elements(r->'rows') q(x), jsonb_array_elements(case when jsonb_typeof(q.x->'fundings') = 'array' then q.x->'fundings' else '[]' end) f(y)
        where f.y->>'commission' is not null or f.y->>'points' is not null or f.y->>'psf' is not null);
    end loop;
    reset role;
    out := out || jsonb_build_object('person', p.name, 'role', p.access, 'deals_normal', n_normal, 'deals_fast', cardinality(fast), 'missing', n_missing, 'extra', n_extra,
      'wrong_order', n_order, 'first', pages[1], 'page_90', pages[2], 'last', pages[3], 'may_see_commission', money, 'commissions_shown', coms, 'seconds', secs,
      'result', case when n_missing + n_extra + n_order = 0 and pages = array['ok','ok','ok'] and (money or coms = 0) then 'OK' else 'WRONG' end);
  end loop;
  out := out || jsonb_build_object('person', '(not logged in)', 'role', 'anon', 'result', case when has_schema_privilege('anon', 'private', 'usage') or has_function_privilege('anon', 'private.deals_order(uuid)', 'execute')
    or has_function_privilege('anon', 'public.deals_page(uuid,text,text[],text,text,date,date,timestamptz,int,int)', 'execute') then 'WRONG' else 'OK' end);
  perform set_config('crm.deals_page_check', out::text, false);   -- only keeps the result for the next line
end $$;
commit;
select * from jsonb_to_recordset(current_setting('crm.deals_page_check')::jsonb) as r(person text, role text, deals_normal int, deals_fast int, missing int, extra int, wrong_order int,
  first text, page_90 text, last text, may_see_commission boolean, commissions_shown int, seconds numeric, result text);
