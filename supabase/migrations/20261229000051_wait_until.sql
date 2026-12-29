-- Add wait_until column: a time-of-day to wait until (e.g. '10:00' = 10 AM EST).
-- When set, wait_minutes is ignored and due_at is the next occurrence of that time in America/New_York.
alter table public.email_workflow_steps add column if not exists wait_until text default null;

-- Helper: compute the due_at for a wait step, respecting wait_until when set.
create or replace function public._wf_due(p_wait_minutes integer, p_wait_until text, p_workdays boolean default false)
returns timestamptz language plpgsql stable as $$
declare
  tz constant text := 'America/New_York';
  t time;
  d timestamptz;
begin
  if p_wait_until is not null and p_wait_until <> '' then
    t := p_wait_until::time;
    d := date_trunc('day', now() at time zone tz) + t;
    d := d at time zone tz;
    if d <= now() then d := d + interval '1 day'; end if;
    if p_workdays then
      while extract(dow from d at time zone tz) in (0, 6) loop
        d := d + interval '1 day';
      end loop;
    end if;
    return d;
  end if;
  return now() + make_interval(mins => p_wait_minutes);
end;
$$;

-- Override email_workflow_enter to use _wf_due
create or replace function public.email_workflow_enter(p_person uuid, p_step uuid) returns void
language plpgsql set search_path = '' as $$
declare s public.email_workflow_steps; p public.email_workflow_people;
begin
  select * into p from public.email_workflow_people where id = p_person;
  if p_step is null then
    update public.email_workflow_people set status = 'finished', step_id = null, tries = 0, updated_at = now() where id = p_person;
    insert into public.email_workflow_history(workspace_id, workflow_id, person_id, kind) values (p.workspace_id, p.workflow_id, p.id, 'finished');
    return;
  end if;
  select * into s from public.email_workflow_steps where id = p_step;
  update public.email_workflow_people set step_id = s.id, step_since = now(), tries = 0, updated_at = now(),
    due_at = case when s.kind = 'wait' then public._wf_due(s.wait_minutes, s.wait_until, s.workdays) else now() end where id = p_person;
end $$;

-- Override email_workflow_save to handle wait_until in steps JSON and use _wf_due for recalculation
create or replace function public.email_workflow_save(p_ws uuid, p_workflow uuid, p_version integer, p_name text, p_steps jsonb, p_preview boolean default false)
returns jsonb language plpgsql set search_path = '' as $$
declare
  w public.email_workflows; p record; x jsonb; i integer := 0; ids uuid[] := '{}'; old_ids uuid[]; target uuid; k integer; pos integer; s public.email_workflow_steps;
  n_moved integer := 0; n_due integer := 0; n_finished integer := 0; n_people integer := 0; r jsonb;
begin
  select * into w from public.email_workflows where id = p_workflow and workspace_id = p_ws and status <> 'deleted' for update;
  if not found then raise exception 'This workflow does not exist any more.'; end if;
  if w.version <> p_version then raise exception 'Someone else changed this workflow. Reload the page, then make your change again.'; end if;
  if jsonb_typeof(p_steps) <> 'array' or jsonb_array_length(p_steps) > 100 then raise exception 'A workflow can have up to 100 steps.'; end if;

  perform 1 from public.email_workflow_people where workflow_id = w.id and status = 'active' order by id for update;
  select coalesce(array_agg(id order by position), '{}') into old_ids from public.email_workflow_steps where workflow_id = w.id and removed_at is null;

  for x in select value from jsonb_array_elements(p_steps) loop
    i := i + 1;
    if (x->>'id')::uuid = any(ids) then raise exception 'The same step is in the list twice.'; end if;
    ids := ids || (x->>'id')::uuid;
    if w.status = 'active' and x->>'kind' = 'email' and (trim(coalesce(x->>'subject','')) = '' or trim(coalesce(x->>'body','')) = '') then
      raise exception 'Step %: write the subject and the text of the email first.', i; end if;
    if w.status = 'active' and x->>'kind' = 'wait' and coalesce((x->>'wait_minutes')::integer, 0) < 1 and nullif(x->>'wait_until','') is null then
      raise exception 'Step %: choose how long to wait.', i; end if;
    select * into s from public.email_workflow_steps where id = (x->>'id')::uuid;
    if found then
      if s.workflow_id <> w.id or s.kind <> x->>'kind' then raise exception 'Step % does not belong to this workflow.', i; end if;
      update public.email_workflow_steps set position = i, subject = coalesce(x->>'subject',''), body = coalesce(x->>'body',''),
        wait_minutes = coalesce((x->>'wait_minutes')::integer, 0), wait_until = nullif(x->>'wait_until',''),
        removed_at = null, updated_at = now() where id = s.id;
    else
      insert into public.email_workflow_steps(id, workspace_id, workflow_id, position, kind, subject, body, wait_minutes, wait_until)
      values ((x->>'id')::uuid, p_ws, w.id, i, x->>'kind', coalesce(x->>'subject',''), coalesce(x->>'body',''), coalesce((x->>'wait_minutes')::integer, 0), nullif(x->>'wait_until',''));
    end if;
  end loop;
  if w.status = 'active' and i = 0 then raise exception 'An active workflow needs at least one step. Pause it first.'; end if;
  update public.email_workflow_steps set removed_at = now(), updated_at = now() where workflow_id = w.id and removed_at is null and not (id = any(ids));

  for p in select * from public.email_workflow_people where workflow_id = w.id and status = 'active' loop
    n_people := n_people + 1;
    if p.step_id = any(ids) then
      select * into s from public.email_workflow_steps where id = p.step_id;
      if s.kind = 'wait' then
        update public.email_workflow_people set due_at = public._wf_due(s.wait_minutes, s.wait_until, s.workdays) where id = p.id;
        if p.due_at > now() and public._wf_due(s.wait_minutes, s.wait_until, s.workdays) <= now() then n_due := n_due + 1; end if;
      end if;
      continue;
    end if;
    pos := null;
    if p.step_id is null then pos := 0;
    else
      k := array_position(old_ids, p.step_id);
      select st.position into pos from public.email_workflow_steps st where st.id = any(old_ids[k + 1:]) and st.id = any(ids)
        order by array_position(old_ids, st.id) limit 1;
      if pos is not null then
        while pos > 1 and not (ids[pos - 1] = any(old_ids)) loop pos := pos - 1; end loop;
        pos := pos - 1;
      else
        select st.position into pos from public.email_workflow_steps st where st.id = any(old_ids[1:k - 1]) and st.id = any(ids)
          order by array_position(old_ids, st.id) desc limit 1;
        pos := coalesce(pos, 0);
      end if;
    end if;
    target := public.email_workflow_next(p.id, w.id, pos);
    if p.step_id is null and target is null then continue; end if;
    if p.step_id is not null then
      n_moved := n_moved + 1;
      insert into public.email_workflow_history(workspace_id, workflow_id, person_id, step_id, kind, detail)
      values (p_ws, w.id, p.id, target, 'moved', 'Their step was removed from the workflow: moved to the next step');
    end if;
    perform public.email_workflow_enter(p.id, target);
    if target is null then n_finished := n_finished + 1;
    elsif p.step_id is not null and p.due_at > now() and exists (select 1 from public.email_workflow_people where id = p.id and due_at <= now()) then n_due := n_due + 1; end if;
  end loop;

  update public.email_workflows set name = trim(p_name), version = version + 1, updated_at = now() where id = w.id;
  r := jsonb_build_object('version', w.version + 1, 'people', n_people, 'moved', n_moved, 'dueNow', n_due, 'finished', n_finished);
  if p_preview then raise exception '%', r::text using errcode = 'WFPRV'; end if;
  return r;
end $$;

-- Override email_workflow_status to use _wf_due for first activation
create or replace function public.email_workflow_status(p_ws uuid, p_workflow uuid, p_status text, p_actor uuid) returns void
language plpgsql set search_path = '' as $$
declare w public.email_workflows; s record; n integer := 0;
begin
  select * into w from public.email_workflows where id = p_workflow and workspace_id = p_ws and status <> 'deleted' for update;
  if not found then raise exception 'This workflow does not exist any more.'; end if;
  if p_status not in ('active','paused','deleted') then raise exception 'Unknown status.'; end if;
  if p_status = 'active' then
    for s in select * from public.email_workflow_steps where workflow_id = w.id and removed_at is null order by position loop
      n := n + 1;
      if s.kind = 'email' and (trim(s.subject) = '' or trim(s.body) = '') then raise exception 'Step %: write the subject and the text of the email first.', n; end if;
      if s.kind = 'wait' and s.wait_minutes < 1 and nullif(s.wait_until, '') is null then raise exception 'Step %: choose how long to wait.', n; end if;
    end loop;
    if n = 0 then raise exception 'Add at least one step first.'; end if;
    if w.activated_at is null then
      update public.email_workflow_people p set step_since = now(),
        due_at = case when st.kind = 'wait' then public._wf_due(st.wait_minutes, st.wait_until, st.workdays) else now() end
      from public.email_workflow_steps st where p.workflow_id = w.id and p.status = 'active' and st.id = p.step_id;
    end if;
  end if;
  if p_status = 'deleted' then
    insert into public.email_workflow_history(workspace_id, workflow_id, person_id, step_id, kind, detail, actor_id)
      select p_ws, w.id, id, step_id, 'stopped', 'The workflow was deleted', p_actor from public.email_workflow_people where workflow_id = w.id and status = 'active';
    update public.email_workflow_people set status = 'stopped', note = 'The workflow was deleted', updated_at = now() where workflow_id = w.id and status = 'active';
  end if;
  update public.email_workflows set status = p_status, activated_at = case when p_status = 'active' then coalesce(activated_at, now()) else activated_at end, updated_at = now() where id = w.id;
end $$;
