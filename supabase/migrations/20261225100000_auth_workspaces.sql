-- M2 — Authentication and workspace creation.
--
-- Tables: users, user_profiles, workspaces, workspace_members,
--         workspace_invitations, audit_logs (all with RLS enabled).
-- Helpers: private.* (SECURITY DEFINER, empty search_path). Policy helpers avoid
--          RLS recursion; mutating helpers are the ONLY write path for
--          workspaces, memberships, invitations and audit logs.
--
-- Access model
--   * Clients never write these tables directly. Reads go through RLS; writes go
--     through private.* functions that check auth.uid() and the caller's role.
--   * auth.uid() comes from the request JWT claims (Supabase), or from the
--     `request.jwt.claims` GUC the server sets inside a transaction together with
--     `set local role authenticated` (see packages/db/src/context.ts).
--   * Invitation tokens are never stored: only sha256(token) (32 bytes). The
--     token_hash column is not selectable by API roles.
--
-- Emails are citext columns, but functions run with an empty search_path where the
-- citext operators (schema `extensions`) are not visible, so every comparison in a
-- function is written explicitly as lower(a::text) = lower(b::text).
--
-- Error contract for private.* functions (mapped by packages/workspaces/src/errors.ts):
--   ZA401 not_authenticated | ZA403 forbidden / email_not_confirmed / invitation_email_mismatch
--   ZA404 *_not_found       | ZA409 already_member / invitation_used / invitation_revoked
--   ZA410 invitation_expired | ZA422 invalid_* input

-- ---------------------------------------------------------------------------
-- Types
-- ---------------------------------------------------------------------------

create type public.workspace_role as enum ('owner', 'admin', 'member');

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

-- Application-side mirror of auth.users (Supabase Auth owns credentials).
create table public.users (
  id uuid primary key references auth.users (id) on delete cascade,
  email extensions.citext,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
comment on table public.users is 'One row per Supabase Auth user. Maintained by triggers on auth.users.';

create table public.user_profiles (
  user_id uuid primary key references public.users (id) on delete cascade,
  display_name text check (display_name is null or char_length(display_name) between 1 and 80),
  onboarding_cv_status text not null default 'pending'
    check (onboarding_cv_status in ('pending', 'skipped', 'uploaded')),
  onboarding_completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 80 and name = btrim(name)),
  slug extensions.citext not null unique
    check (slug::text ~ '^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$'),
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index workspaces_created_by_idx on public.workspaces (created_by);

create table public.workspace_members (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  user_id uuid not null references public.users (id) on delete cascade,
  role public.workspace_role not null default 'member',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
create index workspace_members_user_id_idx on public.workspace_members (user_id);

create table public.workspace_invitations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  email extensions.citext not null
    check (char_length(email::text) between 3 and 320 and email::text like '%_@_%'),
  role public.workspace_role not null default 'member' check (role <> 'owner'),
  token_hash bytea not null unique check (octet_length(token_hash) = 32),
  invited_by uuid references public.users (id) on delete set null,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  accepted_by uuid references public.users (id) on delete set null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint workspace_invitations_single_outcome check (accepted_at is null or revoked_at is null),
  constraint workspace_invitations_expiry_after_creation check (expires_at > created_at)
);
-- At most one open invitation per (workspace, email); re-inviting revokes the old one.
create unique index workspace_invitations_one_open_idx
  on public.workspace_invitations (workspace_id, email)
  where accepted_at is null and revoked_at is null;
create index workspace_invitations_open_email_idx
  on public.workspace_invitations (lower(email::text))
  where accepted_at is null and revoked_at is null;

-- Append-only from the application's point of view (no API role can write it).
create table public.audit_logs (
  id bigint generated always as identity primary key,
  workspace_id uuid references public.workspaces (id) on delete set null,
  actor_user_id uuid references public.users (id) on delete set null,
  action text not null check (action ~ '^[a-z_]+(\.[a-z_]+)+$'),
  target_type text,
  target_id text,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now()
);
create index audit_logs_workspace_created_idx on public.audit_logs (workspace_id, created_at desc);
create index audit_logs_actor_created_idx on public.audit_logs (actor_user_id, created_at desc);

-- updated_at maintenance
create trigger users_set_updated_at before update on public.users
  for each row execute function private.set_updated_at();
create trigger user_profiles_set_updated_at before update on public.user_profiles
  for each row execute function private.set_updated_at();
create trigger workspaces_set_updated_at before update on public.workspaces
  for each row execute function private.set_updated_at();
create trigger workspace_members_set_updated_at before update on public.workspace_members
  for each row execute function private.set_updated_at();
create trigger workspace_invitations_set_updated_at before update on public.workspace_invitations
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- Sync auth.users -> public.users / public.user_profiles
-- ---------------------------------------------------------------------------

create or replace function private.handle_auth_user_created()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_display_name text;
begin
  insert into public.users (id, email) values (new.id, new.email)
  on conflict (id) do update set email = excluded.email;

  v_display_name := nullif(btrim(coalesce(new.raw_user_meta_data ->> 'display_name', '')), '');
  if v_display_name is not null and char_length(v_display_name) > 80 then
    v_display_name := left(v_display_name, 80);
  end if;

  insert into public.user_profiles (user_id, display_name) values (new.id, v_display_name)
  on conflict (user_id) do nothing;
  return new;
end;
$$;

create or replace function private.handle_auth_user_email_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.users set email = new.email where id = new.id;
  return new;
end;
$$;

create trigger zuilt_on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_auth_user_created();

create trigger zuilt_on_auth_user_email_changed
  after update of email on auth.users
  for each row when (old.email is distinct from new.email)
  execute function private.handle_auth_user_email_changed();

-- Backfill users that existed before this migration (none on a fresh project).
insert into public.users (id, email)
select u.id, u.email from auth.users u
on conflict (id) do nothing;
insert into public.user_profiles (user_id)
select u.id from public.users u
on conflict (user_id) do nothing;

-- ---------------------------------------------------------------------------
-- Policy helpers (SECURITY DEFINER so policies do not recurse through RLS)
-- ---------------------------------------------------------------------------

create or replace function private.is_workspace_member(p_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.workspace_members m
    where m.workspace_id = p_workspace_id and m.user_id = (select auth.uid())
  );
$$;

create or replace function private.has_workspace_role(
  p_workspace_id uuid,
  p_roles public.workspace_role[]
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.workspace_members m
    where m.workspace_id = p_workspace_id
      and m.user_id = (select auth.uid())
      and m.role = any (p_roles)
  );
$$;

create or replace function private.shares_workspace_with(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.workspace_members mine
    join public.workspace_members theirs on theirs.workspace_id = mine.workspace_id
    where mine.user_id = (select auth.uid()) and theirs.user_id = p_user_id
  );
$$;

-- The caller's email, only once Supabase Auth has confirmed it.
create or replace function private.current_confirmed_email()
returns extensions.citext
language sql
stable
security definer
set search_path = ''
as $$
  select u.email::extensions.citext
  from auth.users u
  where u.id = (select auth.uid()) and u.email_confirmed_at is not null;
$$;

-- Internal: never granted to API roles.
create or replace function private.write_audit_log(
  p_workspace_id uuid,
  p_action text,
  p_target_type text,
  p_target_id text,
  p_metadata jsonb default '{}'::jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.audit_logs (workspace_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_workspace_id, (select auth.uid()), p_action, p_target_type, p_target_id, coalesce(p_metadata, '{}'::jsonb));
$$;

-- Internal: raise ZA401 when there is no authenticated user with an app row.
create or replace function private.require_user()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or not exists (select 1 from public.users where id = v_uid) then
    raise exception 'not_authenticated' using errcode = 'ZA401';
  end if;
  return v_uid;
end;
$$;

-- ---------------------------------------------------------------------------
-- Workspace creation
-- ---------------------------------------------------------------------------

create or replace function private.create_workspace(p_name text)
returns table (id uuid, name text, slug text, role public.workspace_role, created_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_name text := btrim(coalesce(p_name, ''));
  v_base text;
  v_slug text;
  v_id uuid;
  v_created timestamptz;
  v_attempt int := 0;
begin
  if char_length(v_name) < 1 or char_length(v_name) > 80 or v_name ~ '[[:cntrl:]]' then
    raise exception 'invalid_workspace_name' using errcode = 'ZA422';
  end if;

  v_base := btrim(left(btrim(lower(regexp_replace(v_name, '[^a-zA-Z0-9]+', '-', 'g')), '-'), 40), '-');
  if v_base = '' then
    v_base := 'workspace';
  end if;

  loop
    v_attempt := v_attempt + 1;
    v_slug := v_base || '-' || encode(extensions.gen_random_bytes(3), 'hex');
    begin
      insert into public.workspaces (name, slug, created_by)
      values (v_name, v_slug, v_uid)
      returning workspaces.id, workspaces.created_at into v_id, v_created;
      exit;
    exception when unique_violation then
      if v_attempt >= 5 then
        raise;
      end if;
    end;
  end loop;

  insert into public.workspace_members (workspace_id, user_id, role) values (v_id, v_uid, 'owner');

  perform private.write_audit_log(v_id, 'workspace.created', 'workspace', v_id::text,
    jsonb_build_object('name', v_name));
  perform private.write_audit_log(v_id, 'workspace.member_added', 'user', v_uid::text,
    jsonb_build_object('role', 'owner', 'via', 'creation'));

  return query select v_id, v_name, v_slug, 'owner'::public.workspace_role, v_created;
end;
$$;

-- ---------------------------------------------------------------------------
-- Invitations
-- ---------------------------------------------------------------------------

create or replace function private.create_workspace_invitation(
  p_workspace_id uuid,
  p_email text,
  p_role public.workspace_role,
  p_token_hash bytea,
  p_expires_at timestamptz
)
returns table (
  id uuid,
  workspace_id uuid,
  email text,
  role public.workspace_role,
  expires_at timestamptz,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_email extensions.citext := lower(btrim(coalesce(p_email, '')))::extensions.citext;
  v_id uuid;
  v_created timestamptz;
begin
  if not private.has_workspace_role(p_workspace_id, array['owner', 'admin']::public.workspace_role[]) then
    -- Same answer for "no such workspace" and "not a member": do not leak existence.
    if private.is_workspace_member(p_workspace_id) then
      raise exception 'forbidden' using errcode = 'ZA403';
    end if;
    raise exception 'workspace_not_found' using errcode = 'ZA404';
  end if;
  if p_role is null or p_role = 'owner' then
    raise exception 'invalid_invitation_role' using errcode = 'ZA422';
  end if;
  if v_email::text !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' or char_length(v_email::text) > 320 then
    raise exception 'invalid_invitation_email' using errcode = 'ZA422';
  end if;
  if p_token_hash is null or octet_length(p_token_hash) <> 32 then
    raise exception 'invalid_invitation_token' using errcode = 'ZA422';
  end if;
  if p_expires_at is null
     or p_expires_at < now() + interval '1 hour'
     or p_expires_at > now() + interval '30 days' then
    raise exception 'invalid_invitation_expiry' using errcode = 'ZA422';
  end if;
  if exists (
    select 1 from public.workspace_members m join public.users u on u.id = m.user_id
    where m.workspace_id = p_workspace_id and lower(u.email::text) = lower(v_email::text)
  ) then
    raise exception 'already_member' using errcode = 'ZA409';
  end if;

  -- Re-inviting the same address rotates the token: revoke the open one.
  update public.workspace_invitations i
     set revoked_at = now()
   where i.workspace_id = p_workspace_id and lower(i.email::text) = lower(v_email::text)
     and i.accepted_at is null and i.revoked_at is null;

  insert into public.workspace_invitations (workspace_id, email, role, token_hash, invited_by, expires_at)
  values (p_workspace_id, v_email, p_role, p_token_hash, v_uid, p_expires_at)
  returning workspace_invitations.id, workspace_invitations.created_at into v_id, v_created;

  perform private.write_audit_log(p_workspace_id, 'workspace.invitation_created', 'invitation', v_id::text,
    jsonb_build_object('email', v_email::text, 'role', p_role));

  return query select v_id, p_workspace_id, v_email::text, p_role, p_expires_at, v_created;
end;
$$;

create or replace function private.revoke_workspace_invitation(p_invitation_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_inv public.workspace_invitations;
begin
  select * into v_inv from public.workspace_invitations i where i.id = p_invitation_id for update;
  if not found or not private.has_workspace_role(v_inv.workspace_id, array['owner', 'admin']::public.workspace_role[]) then
    raise exception 'invitation_not_found' using errcode = 'ZA404';
  end if;
  if v_inv.accepted_at is not null then
    raise exception 'invitation_used' using errcode = 'ZA409';
  end if;
  if v_inv.revoked_at is null then
    update public.workspace_invitations set revoked_at = now() where id = v_inv.id;
    perform private.write_audit_log(v_inv.workspace_id, 'workspace.invitation_revoked', 'invitation',
      v_inv.id::text, jsonb_build_object('email', v_inv.email::text, 'by', v_uid));
  end if;
end;
$$;

-- What a token holder may see before signing in. Zero rows for an unknown token.
create or replace function private.get_invitation_preview(p_token_hash bytea)
returns table (
  workspace_name text,
  email text,
  role public.workspace_role,
  status text,
  expires_at timestamptz,
  invited_by_name text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    w.name,
    i.email::text,
    i.role,
    case
      when i.revoked_at is not null then 'revoked'
      when i.accepted_at is not null then 'accepted'
      when i.expires_at <= now() then 'expired'
      else 'pending'
    end,
    i.expires_at,
    p.display_name
  from public.workspace_invitations i
  join public.workspaces w on w.id = i.workspace_id
  left join public.user_profiles p on p.user_id = i.invited_by
  where p_token_hash is not null and octet_length(p_token_hash) = 32 and i.token_hash = p_token_hash;
$$;

-- Internal: accept an invitation row that the caller located (by token or by id).
create or replace function private.accept_invitation_locked(
  p_inv public.workspace_invitations,
  p_hide_mismatch boolean
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_email extensions.citext := private.current_confirmed_email();
begin
  if v_email is null then
    raise exception 'email_not_confirmed' using errcode = 'ZA403';
  end if;
  if lower(v_email::text) <> lower(p_inv.email::text) then
    if p_hide_mismatch then
      raise exception 'invitation_not_found' using errcode = 'ZA404';
    end if;
    raise exception 'invitation_email_mismatch' using errcode = 'ZA403';
  end if;
  if p_inv.revoked_at is not null then
    raise exception 'invitation_revoked' using errcode = 'ZA409';
  end if;
  if p_inv.accepted_at is not null then
    if p_inv.accepted_by = v_uid then
      return p_inv.workspace_id; -- idempotent for the same user (double submit)
    end if;
    raise exception 'invitation_used' using errcode = 'ZA409';
  end if;
  if p_inv.expires_at <= now() then
    raise exception 'invitation_expired' using errcode = 'ZA410';
  end if;

  insert into public.workspace_members (workspace_id, user_id, role)
  values (p_inv.workspace_id, v_uid, p_inv.role)
  on conflict (workspace_id, user_id) do nothing; -- an existing membership keeps its role

  update public.workspace_invitations
     set accepted_at = now(), accepted_by = v_uid
   where id = p_inv.id;

  perform private.write_audit_log(p_inv.workspace_id, 'workspace.invitation_accepted', 'invitation',
    p_inv.id::text, jsonb_build_object('role', p_inv.role));
  perform private.write_audit_log(p_inv.workspace_id, 'workspace.member_added', 'user', v_uid::text,
    jsonb_build_object('role', p_inv.role, 'via', 'invitation'));

  return p_inv.workspace_id;
end;
$$;

create or replace function private.accept_workspace_invitation(p_token_hash bytea)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inv public.workspace_invitations;
begin
  perform private.require_user();
  if p_token_hash is null or octet_length(p_token_hash) <> 32 then
    raise exception 'invitation_not_found' using errcode = 'ZA404';
  end if;
  select * into v_inv from public.workspace_invitations i where i.token_hash = p_token_hash for update;
  if not found then
    raise exception 'invitation_not_found' using errcode = 'ZA404';
  end if;
  return private.accept_invitation_locked(v_inv, false);
end;
$$;

-- Accept an invitation addressed to the caller's confirmed email (onboarding list).
create or replace function private.accept_workspace_invitation_by_id(p_invitation_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inv public.workspace_invitations;
begin
  perform private.require_user();
  select * into v_inv from public.workspace_invitations i where i.id = p_invitation_id for update;
  if not found then
    raise exception 'invitation_not_found' using errcode = 'ZA404';
  end if;
  return private.accept_invitation_locked(v_inv, true);
end;
$$;

-- Open invitations addressed to the caller's confirmed email.
create or replace function private.list_my_invitations()
returns table (
  id uuid,
  workspace_id uuid,
  workspace_name text,
  role public.workspace_role,
  expires_at timestamptz,
  invited_by_name text
)
language sql
stable
security definer
set search_path = ''
as $$
  select i.id, i.workspace_id, w.name, i.role, i.expires_at, p.display_name
  from public.workspace_invitations i
  join public.workspaces w on w.id = i.workspace_id
  left join public.user_profiles p on p.user_id = i.invited_by
  where lower(i.email::text) = lower(private.current_confirmed_email()::text)
    and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
    and not private.is_workspace_member(i.workspace_id)
  order by i.created_at desc;
$$;

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------

alter table public.users enable row level security;
alter table public.user_profiles enable row level security;
alter table public.workspaces enable row level security;
alter table public.workspace_members enable row level security;
alter table public.workspace_invitations enable row level security;
alter table public.audit_logs enable row level security;

create policy users_select_self_or_comember on public.users
  for select to authenticated
  using (id = (select auth.uid()) or private.shares_workspace_with(id));

create policy user_profiles_select_self_or_comember on public.user_profiles
  for select to authenticated
  using (user_id = (select auth.uid()) or private.shares_workspace_with(user_id));

create policy user_profiles_update_self on public.user_profiles
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create policy workspaces_select_member on public.workspaces
  for select to authenticated
  using (private.is_workspace_member(id));

create policy workspace_members_select_member on public.workspace_members
  for select to authenticated
  using (private.is_workspace_member(workspace_id));

create policy workspace_invitations_select_admin on public.workspace_invitations
  for select to authenticated
  using (private.has_workspace_role(workspace_id, array['owner', 'admin']::public.workspace_role[]));

create policy audit_logs_select_admin on public.audit_logs
  for select to authenticated
  using (
    workspace_id is not null
    and private.has_workspace_role(workspace_id, array['owner', 'admin']::public.workspace_role[])
  );

-- ---------------------------------------------------------------------------
-- Privileges (explicit; Supabase's default grants to anon/authenticated are removed)
-- ---------------------------------------------------------------------------

do $$
declare
  t text;
begin
  foreach t in array array['users', 'user_profiles', 'workspaces', 'workspace_members',
                           'workspace_invitations', 'audit_logs']
  loop
    execute format('revoke all on table public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on table public.%I from anon', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('revoke all on table public.%I from authenticated', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant all on table public.%I to service_role', t);
    end if;
  end loop;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant select on public.users, public.user_profiles, public.workspaces,
                    public.workspace_members, public.audit_logs to authenticated;
    grant update (display_name, onboarding_cv_status, onboarding_completed_at)
      on public.user_profiles to authenticated;
    -- token_hash is deliberately not selectable.
    grant select (id, workspace_id, email, role, invited_by, expires_at, accepted_at, accepted_by,
                  revoked_at, created_at, updated_at)
      on public.workspace_invitations to authenticated;
  end if;
end
$$;

-- Functions in `private`: nothing is executable unless granted below.
revoke execute on all functions in schema private from public;
alter default privileges in schema private revoke execute on functions from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant usage on schema private to authenticated;
    grant execute on function
      private.is_workspace_member(uuid),
      private.has_workspace_role(uuid, public.workspace_role[]),
      private.shares_workspace_with(uuid),
      private.create_workspace(text),
      private.create_workspace_invitation(uuid, text, public.workspace_role, bytea, timestamptz),
      private.revoke_workspace_invitation(uuid),
      private.get_invitation_preview(bytea),
      private.accept_workspace_invitation(bytea),
      private.accept_workspace_invitation_by_id(uuid),
      private.list_my_invitations()
    to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    grant usage on schema private to anon;
    grant execute on function private.get_invitation_preview(bytea) to anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;
