-- M1 — Database foundation.
--
-- Intentionally contains NO product tables. Users, workspaces, CVs, campaigns,
-- executions, credits etc. are created by the milestones that own them (M2+),
-- each in its own migration with RLS enabled in the same migration.
--
-- This migration only sets up conventions every later migration relies on:
--   * required extensions (in the `extensions` schema, as on Supabase)
--   * a `private` schema for helpers that must never be exposed through the
--     Supabase Data API (PostgREST only exposes `public` by default)
--   * a shared `updated_at` trigger function
--   * locked-down default privileges so new objects are not world-executable

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;  -- gen_random_bytes, digest
create extension if not exists citext with schema extensions;    -- case-insensitive emails/slugs

create schema if not exists private;
revoke all on schema private from public;

-- Keep `updated_at` columns honest without trusting clients.
create or replace function private.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.set_updated_at() from public;

-- Functions created later in `public` are not executable by everyone by default;
-- each milestone grants exactly what its RLS helpers need.
alter default privileges in schema public revoke execute on functions from public;

-- Grant the Supabase API roles access to `private` helpers only where the role
-- exists (Supabase, or the CI shim). Usage on the schema does not grant access to
-- any object inside it.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant usage on schema private to service_role';
  end if;
end
$$;

comment on schema private is 'ZUILT internal helpers. Not exposed through the Data API.';
comment on function private.set_updated_at() is 'Trigger: set NEW.updated_at = now(). Attach with BEFORE UPDATE.';
