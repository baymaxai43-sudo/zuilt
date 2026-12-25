-- CI / local-dev shim for VANILLA Postgres only.
--
-- Supabase projects already provide these roles, the `auth` schema and
-- `auth.uid()` / `auth.role()` / `auth.jwt()`. Plain Postgres (the CI service
-- container) does not, so migrations that reference them (RLS policies from M2)
-- would fail. This file recreates the minimum surface, idempotently.
--
-- NEVER apply this to a real Supabase project. The migrate CLI refuses
-- `--ci-shim` when APP_ENV is staging or production.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end
$$;

create schema if not exists auth;

create table if not exists auth.users (
  id uuid primary key,
  email text,
  created_at timestamptz not null default now()
);
-- Columns of Supabase's auth.users that ZUILT migrations read (M2).
alter table auth.users add column if not exists email_confirmed_at timestamptz;
alter table auth.users add column if not exists raw_user_meta_data jsonb not null default '{}'::jsonb;
alter table auth.users add column if not exists updated_at timestamptz not null default now();

-- Same contract as Supabase: claims come from the `request.jwt.claims` GUC.
create or replace function auth.jwt() returns jsonb
language sql stable
as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;

create or replace function auth.uid() returns uuid
language sql stable
as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid
$$;

create or replace function auth.role() returns text
language sql stable
as $$
  select nullif(auth.jwt() ->> 'role', '')
$$;

grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.jwt(), auth.uid(), auth.role() to anon, authenticated, service_role;
