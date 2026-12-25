-- M3 — Workspace management.
--
-- Adds the write paths for workspace settings and member management, plus a
-- database-level "every workspace keeps an owner" invariant. No new tables: M2's
-- tables (workspaces, workspace_members, audit_logs) already have RLS, and API
-- roles still get no direct write grants on them. Every change goes through a
-- private.* SECURITY DEFINER function that checks auth.uid() and the caller's
-- role, locks the workspace row (serialising concurrent membership changes), and
-- writes an audit log entry.
--
-- Permission matrix (enforced here; the service layer mirrors it for early 403s):
--
--   action                                   owner   admin            member
--   rename workspace                         yes     yes              no
--   change role of a member/admin            yes     yes (not owners) no
--   grant owner / change an owner's role     yes     no               no
--   remove a member/admin                    yes     yes              no
--   remove another owner                     yes     no               no
--   leave                                    yes*    yes              yes
--   transfer ownership                       yes     no               no
--   delete workspace                         yes     no               no
--   (* not while they are the last owner)
--
-- Non-members always get ZA404 workspace_not_found (existence is not revealed);
-- members without the role get ZA403 forbidden. New reasons:
--   ZA404 member_not_found | ZA409 last_owner / cannot_remove_self / already_owner /
--   cannot_transfer_to_self | ZA422 invalid_member_role / workspace_name_mismatch

-- ---------------------------------------------------------------------------
-- Internal helpers (never granted to API roles)
-- ---------------------------------------------------------------------------

-- Lock the workspace row and return the caller's role in it.
-- Raises ZA404 for non-members (and unknown ids), ZA403 when the role is not allowed.
create or replace function private.lock_workspace_for_change(
  p_workspace_id uuid,
  p_allowed public.workspace_role[]
)
returns public.workspace_role
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_role public.workspace_role;
begin
  -- Row lock on the workspace: every membership change in this workspace queues
  -- behind it, so "is there another owner?" checks cannot race each other.
  perform 1 from public.workspaces w where w.id = p_workspace_id for update;
  if not found then
    raise exception 'workspace_not_found' using errcode = 'ZA404';
  end if;
  select m.role into v_role
  from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = v_uid;
  if v_role is null then
    raise exception 'workspace_not_found' using errcode = 'ZA404';
  end if;
  if not (v_role = any (p_allowed)) then
    raise exception 'forbidden' using errcode = 'ZA403';
  end if;
  return v_role;
end;
$$;

create or replace function private.count_workspace_owners(p_workspace_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.role = 'owner';
$$;

-- ---------------------------------------------------------------------------
-- Invariant: a workspace always has at least one owner
-- ---------------------------------------------------------------------------
-- Deferred constraint trigger, so a transfer (promote target, then demote caller)
-- is checked once at commit. It is skipped when the workspace itself is being
-- deleted, and when the membership disappears because the user account was
-- deleted (account deletion must not be blocked; reassigning ownership on account
-- deletion is handled by the account-deletion flow, see docs/deferred.md).

create or replace function private.enforce_workspace_has_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.role <> 'owner' then
    return null;
  end if;
  if tg_op = 'UPDATE' and new.role = 'owner' then
    return null;
  end if;
  if not exists (select 1 from public.workspaces w where w.id = old.workspace_id) then
    return null; -- workspace deleted (cascade)
  end if;
  if tg_op = 'DELETE' and not exists (select 1 from public.users u where u.id = old.user_id) then
    return null; -- user account deleted (cascade)
  end if;
  if not exists (
    select 1 from public.workspace_members m
    where m.workspace_id = old.workspace_id and m.role = 'owner'
  ) then
    raise exception 'last_owner' using errcode = 'ZA409';
  end if;
  return null;
end;
$$;

create constraint trigger workspace_members_keep_owner
  after update or delete on public.workspace_members
  deferrable initially deferred
  for each row execute function private.enforce_workspace_has_owner();

-- ---------------------------------------------------------------------------
-- Workspace settings
-- ---------------------------------------------------------------------------

create or replace function private.rename_workspace(p_workspace_id uuid, p_name text)
returns table (id uuid, name text, slug text, updated_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := btrim(coalesce(p_name, ''));
  v_old text;
begin
  perform private.lock_workspace_for_change(p_workspace_id, array['owner', 'admin']::public.workspace_role[]);
  if char_length(v_name) < 1 or char_length(v_name) > 80 or v_name ~ '[[:cntrl:]]' then
    raise exception 'invalid_workspace_name' using errcode = 'ZA422';
  end if;
  select w.name into v_old from public.workspaces w where w.id = p_workspace_id;
  if v_old is distinct from v_name then
    -- The slug is a stable identifier and deliberately does not change on rename.
    update public.workspaces w set name = v_name where w.id = p_workspace_id;
    perform private.write_audit_log(p_workspace_id, 'workspace.renamed', 'workspace',
      p_workspace_id::text, jsonb_build_object('from', v_old, 'to', v_name));
  end if;
  return query
    select w.id, w.name, w.slug::text, w.updated_at from public.workspaces w where w.id = p_workspace_id;
end;
$$;

-- Owners only. The caller types the current workspace name to confirm.
create or replace function private.delete_workspace(p_workspace_id uuid, p_confirm_name text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text;
  v_members integer;
begin
  perform private.lock_workspace_for_change(p_workspace_id, array['owner']::public.workspace_role[]);
  select w.name into v_name from public.workspaces w where w.id = p_workspace_id;
  if p_confirm_name is null or btrim(p_confirm_name) <> v_name then
    raise exception 'workspace_name_mismatch' using errcode = 'ZA422';
  end if;
  select count(*)::integer into v_members from public.workspace_members m where m.workspace_id = p_workspace_id;
  -- Written before the delete; audit_logs.workspace_id becomes NULL by the FK
  -- (on delete set null), so the workspace id is also kept in target_id.
  perform private.write_audit_log(p_workspace_id, 'workspace.deleted', 'workspace',
    p_workspace_id::text, jsonb_build_object('name', v_name, 'member_count', v_members));
  delete from public.workspaces w where w.id = p_workspace_id; -- cascades members, invitations
end;
$$;

-- ---------------------------------------------------------------------------
-- Members
-- ---------------------------------------------------------------------------

create or replace function private.change_workspace_member_role(
  p_workspace_id uuid,
  p_user_id uuid,
  p_role public.workspace_role
)
returns public.workspace_role
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_caller public.workspace_role;
  v_target public.workspace_role;
begin
  v_caller := private.lock_workspace_for_change(p_workspace_id, array['owner', 'admin']::public.workspace_role[]);
  if p_role is null then
    raise exception 'invalid_member_role' using errcode = 'ZA422';
  end if;
  select m.role into v_target from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = p_user_id for update;
  if v_target is null then
    raise exception 'member_not_found' using errcode = 'ZA404';
  end if;
  -- Only owners may touch an owner's role or grant ownership.
  if v_caller <> 'owner' and (v_target = 'owner' or p_role = 'owner') then
    raise exception 'forbidden' using errcode = 'ZA403';
  end if;
  if v_target = p_role then
    return p_role; -- no change, no audit entry
  end if;
  if v_target = 'owner' and private.count_workspace_owners(p_workspace_id) <= 1 then
    raise exception 'last_owner' using errcode = 'ZA409';
  end if;

  update public.workspace_members m set role = p_role
  where m.workspace_id = p_workspace_id and m.user_id = p_user_id;
  perform private.write_audit_log(p_workspace_id, 'workspace.member_role_changed', 'user',
    p_user_id::text, jsonb_build_object('from', v_target, 'to', p_role, 'self', p_user_id = v_uid));
  return p_role;
end;
$$;

create or replace function private.remove_workspace_member(p_workspace_id uuid, p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_caller public.workspace_role;
  v_target public.workspace_role;
begin
  v_caller := private.lock_workspace_for_change(p_workspace_id, array['owner', 'admin']::public.workspace_role[]);
  if p_user_id = v_uid then
    raise exception 'cannot_remove_self' using errcode = 'ZA409'; -- use leave_workspace
  end if;
  select m.role into v_target from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = p_user_id for update;
  if v_target is null then
    raise exception 'member_not_found' using errcode = 'ZA404';
  end if;
  if v_target = 'owner' and v_caller <> 'owner' then
    raise exception 'forbidden' using errcode = 'ZA403';
  end if;
  -- A removed owner can never be the last one (the caller is an owner), but keep the
  -- check explicit so the rule does not depend on that reasoning.
  if v_target = 'owner' and private.count_workspace_owners(p_workspace_id) <= 1 then
    raise exception 'last_owner' using errcode = 'ZA409';
  end if;

  delete from public.workspace_members m where m.workspace_id = p_workspace_id and m.user_id = p_user_id;
  perform private.write_audit_log(p_workspace_id, 'workspace.member_removed', 'user',
    p_user_id::text, jsonb_build_object('role', v_target));
end;
$$;

create or replace function private.leave_workspace(p_workspace_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_caller public.workspace_role;
begin
  v_caller := private.lock_workspace_for_change(p_workspace_id,
    array['owner', 'admin', 'member']::public.workspace_role[]);
  if v_caller = 'owner' and private.count_workspace_owners(p_workspace_id) <= 1 then
    raise exception 'last_owner' using errcode = 'ZA409';
  end if;
  delete from public.workspace_members m where m.workspace_id = p_workspace_id and m.user_id = v_uid;
  perform private.write_audit_log(p_workspace_id, 'workspace.member_left', 'user', v_uid::text,
    jsonb_build_object('role', v_caller));
end;
$$;

-- The caller (an owner) makes another member an owner and steps down to admin,
-- in one transaction.
create or replace function private.transfer_workspace_ownership(p_workspace_id uuid, p_new_owner_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_target public.workspace_role;
begin
  perform private.lock_workspace_for_change(p_workspace_id, array['owner']::public.workspace_role[]);
  if p_new_owner_id = v_uid then
    raise exception 'cannot_transfer_to_self' using errcode = 'ZA409';
  end if;
  select m.role into v_target from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = p_new_owner_id for update;
  if v_target is null then
    raise exception 'member_not_found' using errcode = 'ZA404';
  end if;
  if v_target = 'owner' then
    raise exception 'already_owner' using errcode = 'ZA409';
  end if;

  update public.workspace_members m set role = 'owner'
  where m.workspace_id = p_workspace_id and m.user_id = p_new_owner_id;
  update public.workspace_members m set role = 'admin'
  where m.workspace_id = p_workspace_id and m.user_id = v_uid;

  perform private.write_audit_log(p_workspace_id, 'workspace.ownership_transferred', 'user',
    p_new_owner_id::text, jsonb_build_object('from_user', v_uid, 'previous_role', v_target));
  perform private.write_audit_log(p_workspace_id, 'workspace.member_role_changed', 'user',
    p_new_owner_id::text, jsonb_build_object('from', v_target, 'to', 'owner', 'self', false, 'via', 'transfer'));
  perform private.write_audit_log(p_workspace_id, 'workspace.member_role_changed', 'user',
    v_uid::text, jsonb_build_object('from', 'owner', 'to', 'admin', 'self', true, 'via', 'transfer'));
end;
$$;

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------

revoke execute on all functions in schema private from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function
      private.rename_workspace(uuid, text),
      private.delete_workspace(uuid, text),
      private.change_workspace_member_role(uuid, uuid, public.workspace_role),
      private.remove_workspace_member(uuid, uuid),
      private.leave_workspace(uuid),
      private.transfer_workspace_ownership(uuid, uuid)
    to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;
