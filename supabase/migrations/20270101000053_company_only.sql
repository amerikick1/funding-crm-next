-- Two rules (user, 1/1):
--   1. Only @allstatefundpros.com emails can join. Everyone else is refused, even with an invite.
--   2. Everyone new starts as Read-only (access 'viewer'). A Global Admin can give another role later on the Permissions page.
-- Replaces two functions in full, whatever version is there now: private.grant_membership (who joins, and as what) and
-- private.notify_new_member (the "New person joined" alert). No existing person, role, table or access rule is changed.
-- Safe to run twice.

begin;

do $$ begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'members' and column_name = 'access') then
    raise exception 'members.access is missing: run 20261223000044_permissions.sql first. Nothing was changed.';
  end if;
end $$;

-- ---------- 1. who joins, and as what ----------
drop function if exists private.grant_membership(auth.users);
create function private.grant_membership(u auth.users) returns void
language plpgsql security definer set search_path = '' as $$
declare inv record; ws uuid; nm text; first text; hit uuid; hits int;
begin
  if exists (select 1 from public.members where user_id = u.id) then return; end if;
  -- company emails only, matched exactly to the end; an invite does not get around this
  if coalesce(lower(u.email), '') !~ '^[^@\s]+@allstatefundpros\.com$' then return; end if;
  nm := coalesce(nullif(trim(u.raw_user_meta_data->>'full_name'), ''),
                 nullif(trim(u.raw_user_meta_data->>'name'), ''), split_part(u.email, '@', 1));
  perform pg_advisory_xact_lock(hashtext('funding_crm_bootstrap'));

  -- way in 1: an invite. The role written on the invite is not used.
  select * into inv from public.invites
   where lower(email) = lower(u.email) and accepted_at is null
   order by created_at limit 1;
  if found then
    if inv.member_id is not null then
      update public.members set user_id = u.id, email = u.email, access = case when access = 'rep' then 'viewer' else access end
       where id = inv.member_id and user_id is null;
    else
      insert into public.members(workspace_id, user_id, role, access, name, email)
      values (inv.workspace_id, u.id, 'agent', 'viewer', nm, u.email);
    end if;
    update public.invites set accepted_at = now() where id = inv.id;
    return;
  end if;

  -- the very first account of an empty database is still its owner (members_guard makes it Global Admin)
  if not exists (select 1 from public.workspaces) then
    insert into public.workspaces default values returning id into ws;
    insert into public.members(workspace_id, user_id, role, name, email, color, legacy_key)
    values (ws, u.id, 'owner', nm, u.email, '#2f6bff', 'u1');
    return;
  end if;
  select id into ws from public.workspaces order by created_at limit 1;

  -- way in 2: the first name matches exactly one team name without a login. Sales Rep becomes Read-only, any other role stays.
  first := lower(split_part(coalesce(nullif(trim(u.raw_user_meta_data->>'given_name'), ''), nm), ' ', 1));
  if first <> '' then
    select count(*), min(m.id::text)::uuid into hits, hit from public.members m
     where m.workspace_id = ws and m.user_id is null and m.active and m.role <> 'owner'
       and lower(split_part(trim(m.name), ' ', 1)) = first;
    if hits = 1 then
      update public.members set user_id = u.id, email = u.email, access = case when access = 'rep' then 'viewer' else access end
       where id = hit and user_id is null;
      return;
    end if;
  end if;

  -- way in 3: a normal sign-up
  insert into public.members(workspace_id, user_id, role, access, name, email)
  values (ws, u.id, 'agent', 'viewer', nm, u.email);
end $$;

-- ---------- 2. the alert says what the person can really do ----------
create or replace function private.notify_new_member() returns trigger
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if new.user_id is null or new.role = 'owner' then return new; end if;
  if tg_op = 'UPDATE' and old.user_id is not null then return new; end if;
  select count(*) into n from public.deals d where d.owner_id = new.id;
  insert into public.notifications(workspace_id, user_id, title, body, link)
  select new.workspace_id, o.user_id,
         'New person joined: ' || coalesce(nullif(new.name, ''), new.email),
         coalesce(new.email, '') || ' joined as ' ||
           case new.access when 'viewer' then 'Read-only' when 'rep' then 'Sales Rep' when 'manager' then 'Sales Manager'
                when 'processor' then 'Processor' when 'accounting' then 'Accounting' else new.access end ||
           case when tg_op = 'UPDATE' then ' and was linked to the existing team member "' || new.name || '" (' || n || ' deals).'
                else ' with no deals yet.' end ||
           case when new.access = 'viewer' then ' They can''t change anything.' else '' end ||
           ' Remove them in Settings → Team if you do not know them.',
         '/settings'
    from public.members o
   where o.workspace_id = new.workspace_id and o.role = 'owner' and o.active and o.user_id is not null;
  return new;
end $$;

commit;

-- Read only: who can still make changes, and whether both sign-up triggers call the function above.
select 'can make changes' as what, coalesce(name, '') || ' <' || coalesce(email, 'no email') || '>' as who, access as detail,
       case when user_id is null then 'no login yet' else 'has a login' end as login
  from public.members where active and access not in ('viewer', 'accounting')
union all
select 'sign-up trigger', t.tgname::text, case when pg_get_functiondef(t.tgfoid) like '%private.grant_membership(%' then 'ok' else 'CHECK: does not call grant_membership' end, ''
  from pg_trigger t where t.tgrelid = 'auth.users'::regclass and not t.tgisinternal
 order by 1, 3, 2;
