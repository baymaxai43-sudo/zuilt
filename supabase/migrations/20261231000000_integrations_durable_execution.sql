-- M10 — Integrations and durable execution: a send-only Gmail connection per member,
-- execution of approved emails through the durable Postgres queue (at most once), follow-up
-- scheduling, heartbeats, dead letters and restart recovery.
--
-- Owner scope (2026-12-28): Gmail ONLY, send-only (scope gmail.send). No Google sign-in, no
-- inbox reading. Tokens are encrypted by the backend (AES-256-GCM, ENCRYPTION_KEY) before they
-- reach the database; the database only ever stores ciphertext.
--
-- Tables (RLS on all; API roles get SELECT at most; every write goes through private.*):
--   integration_connections    one row per member, workspace and provider ('gmail'):
--                              status connected | reconnect_required | disconnected, granted
--                              scopes, when connected/disconnected/last used, how the revoke
--                              at Google went. Readable only by the member it belongs to.
--   integration_credentials    the encrypted refresh token of a connection. NO API-role access.
--   integration_oauth_states   pending OAuth handshakes: sha256 of the state (never the state),
--                              the encrypted PKCE verifier, who started it, 10 minute expiry,
--                              single use. NO API-role access.
--   approval_executions        one per approval ZUILT executes (unique approval_id = the
--                              idempotency key of the action): queued → sending → sent, or
--                              waiting_for_connection | failed | outcome_unknown | skipped |
--                              cancelled. Members of the workspace can read it.
--   follow_ups                 a follow-up email scheduled for a date; it is an approval
--                              (send_followup) like any other external action, so it waits
--                              for a person unless the campaign's Autopilot covers it.
--   background_job_dead_letters  every job that exhausted its attempts. NO API-role access.
--
-- Queue changes: job type 'approval.execute'; background_jobs.heartbeat_at; worker-only
-- heartbeat_background_job (extends the lease while a job runs) and recover_background_jobs
-- (run when a worker starts: expired leases go back to the queue or to the dead letters, and
-- an email whose send was interrupted is marked outcome_unknown, never re-sent).
--
-- Drafts: outreach and follow-up messages can be written after applying (until the
-- application is closed); application documents still freeze once it went out.
--
-- Approvals: execution_status gains 'in_progress' (set, under row locks, the moment a send
-- starts; an in-progress approval cannot be cancelled, superseded or duplicated);
-- request_application_approval accepts an email address as the destination of
-- submit_application (the application is emailed) and allows emails and follow-ups after the
-- user applied. A deferred trigger queues the execution when an approval becomes approved
-- (by a person or by Autopilot) and cancels it when the approval closes.
--
-- At-most-once sending: begin_approval_execution re-checks the approval in one transaction
-- holding the campaign, application, approval and execution locks (still approved, every
-- covered draft still the latest version with the approved hash, payload_sha256 recomputed
-- and equal, campaign active, application open, Autopilot still enabled by an owner/admin or
-- the approver still a member, sender still a member and connected), then marks it
-- 'sending' and commits BEFORE Gmail is called. A send whose outcome was never recorded is
-- never retried automatically: it becomes outcome_unknown and the user is told to check their
-- Sent folder. Only failures where Gmail definitely did not send are retried.
--
-- Member functions (authenticated):
--   begin_integration_oauth(workspace, provider, state_sha256, verifier_ciphertext)
--   disconnect_integration(workspace, provider, revoke_status)
--   schedule_follow_up(application, recipient, scheduled_for, note)
--   cancel_follow_up(follow_up)
-- Worker / backend-only (service role or the database owner the backend connects as):
--   consume_integration_oauth_state, save_integration_connection, integration_credential_for,
--   begin_approval_execution, finish_approval_execution, heartbeat_background_job,
--   recover_background_jobs
--
-- New error reasons: ZA404 follow_up_not_found; ZA409 follow_up_closed, follow_up_sending;
--   ZA422 invalid_integration, invalid_follow_up; ZA429 integration_rate_limited.

-- ---------------------------------------------------------------------------
-- Queue: new job type, heartbeats
-- ---------------------------------------------------------------------------

alter table public.background_jobs drop constraint if exists background_jobs_type_check;
alter table public.background_jobs add constraint background_jobs_type_check
  check (type in ('agent.specialist', 'opportunity.discovery', 'approval.execute'));
alter table public.background_jobs add column heartbeat_at timestamptz;

-- ---------------------------------------------------------------------------
-- Approvals: an execution in progress
-- ---------------------------------------------------------------------------

alter table public.approvals drop constraint if exists approvals_execution_status_check;
alter table public.approvals add constraint approvals_execution_status_check
  check (execution_status in ('not_started', 'in_progress', 'succeeded', 'failed', 'skipped'));
alter table public.approvals drop constraint if exists approvals_executed;
alter table public.approvals add constraint approvals_executed check (
  (execution_status in ('not_started', 'in_progress')) = (executed_at is null)
  and (execution_status = 'not_started' or status = 'approved')
);
-- One open approval per application and action: pending, approved and not executed yet, or
-- being executed right now.
drop index if exists public.approvals_one_open;
create unique index approvals_one_open
  on public.approvals (application_id, action_type)
  where status = 'pending'
     or (status = 'approved' and execution_status in ('not_started', 'in_progress'));

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.integration_connections (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  user_id uuid not null,
  provider text not null check (provider in ('gmail')),
  status text not null check (status in ('connected', 'reconnect_required', 'disconnected')),
  scopes text[] not null default '{}'
    check (cardinality(scopes) <= 10),
  connected_at timestamptz,
  disconnected_at timestamptz,
  last_used_at timestamptz,
  last_error text check (last_error is null or last_error ~ '^[a-z0-9_]{1,64}$'),
  revoke_status text check (revoke_status is null or revoke_status in ('revoked', 'failed', 'not_attempted')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, user_id, provider),
  unique (id, workspace_id),
  -- Leaving (or being removed from) the workspace deletes the connection and its token.
  foreign key (workspace_id, user_id)
    references public.workspace_members (workspace_id, user_id) on delete cascade
);

create table public.integration_credentials (
  connection_id uuid primary key references public.integration_connections (id) on delete cascade,
  -- AES-256-GCM ciphertext written by the backend ("v1.<iv>.<ciphertext>.<tag>", base64url,
  -- bound to the workspace, member and provider). Never a plain token.
  refresh_token_ciphertext text not null
    check (char_length(refresh_token_ciphertext) between 20 and 8192
           and refresh_token_ciphertext ~ '^v[0-9]+\.'),
  key_version smallint not null default 1 check (key_version between 1 and 100),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.integration_oauth_states (
  id uuid primary key default gen_random_uuid(),
  -- sha256 (hex) of the random state sent to Google; the state itself is never stored.
  state_sha256 text not null unique check (state_sha256 ~ '^[0-9a-f]{64}$'),
  workspace_id uuid not null,
  user_id uuid not null,
  provider text not null check (provider in ('gmail')),
  code_verifier_ciphertext text not null
    check (char_length(code_verifier_ciphertext) between 20 and 2048
           and code_verifier_ciphertext ~ '^v[0-9]+\.'),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, user_id)
    references public.workspace_members (workspace_id, user_id) on delete cascade
);
create index integration_oauth_states_user_idx
  on public.integration_oauth_states (user_id, created_at desc);

create table public.approval_executions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  -- One execution per approval: the idempotency key of the external action.
  approval_id uuid not null unique,
  application_id uuid not null,
  campaign_id uuid not null,
  -- The member whose Gmail sends it: the person who asked for the approval.
  sender_user_id uuid references public.users (id) on delete set null,
  provider text not null default 'gmail' check (provider in ('gmail')),
  status text not null default 'queued' check (status in (
    'queued', 'waiting_for_connection', 'sending', 'sent', 'failed', 'outcome_unknown',
    'skipped', 'cancelled')),
  -- Bumped when the execution is queued again (re-approved, or Gmail reconnected).
  round integer not null default 1 check (round between 1 and 1000),
  attempts integer not null default 0 check (attempts >= 0),
  scheduled_for timestamptz not null default now(),
  -- Token of the send attempt in progress; its outcome is recorded only under it.
  send_token uuid,
  -- RFC 5322 Message-ID ZUILT gives the email (also used to thread follow-ups).
  message_id_header text check (message_id_header is null or char_length(message_id_header) <= 200),
  provider_message_id text check (provider_message_id is null or char_length(provider_message_id) <= 200),
  provider_thread_id text check (provider_thread_id is null or char_length(provider_thread_id) <= 200),
  last_error text check (last_error is null or last_error ~ '^[a-z0-9_]{1,64}$'),
  job_id uuid references public.background_jobs (id) on delete set null,
  started_sending_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  foreign key (approval_id, workspace_id)
    references public.approvals (id, workspace_id) on delete cascade,
  foreign key (application_id, workspace_id)
    references public.applications (id, workspace_id) on delete cascade,
  constraint approval_executions_sending check (
    status <> 'sending' or (send_token is not null and started_sending_at is not null)
  ),
  constraint approval_executions_finished check (
    (status in ('sent', 'failed', 'outcome_unknown', 'skipped', 'cancelled')) = (finished_at is not null)
  )
);
create index approval_executions_workspace_idx
  on public.approval_executions (workspace_id, status, scheduled_for);
create index approval_executions_sender_idx
  on public.approval_executions (workspace_id, sender_user_id, status);
create index approval_executions_application_idx
  on public.approval_executions (application_id, created_at desc);
create index approval_executions_job_idx on public.approval_executions (job_id) where job_id is not null;

create table public.follow_ups (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  campaign_id uuid not null,
  application_id uuid not null,
  approval_id uuid unique,
  recipient text not null check (char_length(recipient) between 3 and 320
                                 and recipient ~ '^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$'),
  scheduled_for timestamptz not null,
  note text check (note is null or char_length(note) between 1 and 1000),
  created_by uuid references public.users (id) on delete set null,
  cancelled_at timestamptz,
  cancelled_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (application_id, workspace_id)
    references public.applications (id, workspace_id) on delete cascade,
  foreign key (approval_id, workspace_id)
    references public.approvals (id, workspace_id) on delete cascade
);
create index follow_ups_application_idx on public.follow_ups (application_id, scheduled_for desc);

create table public.background_job_dead_letters (
  job_id uuid primary key references public.background_jobs (id) on delete cascade,
  workspace_id uuid references public.workspaces (id) on delete cascade,
  type text not null,
  payload jsonb not null,
  attempts integer not null,
  last_error text,
  dead_at timestamptz not null default now()
);
create index background_job_dead_letters_dead_idx on public.background_job_dead_letters (dead_at desc);

create trigger integration_connections_set_updated_at before update on public.integration_connections
  for each row execute function private.set_updated_at();
create trigger integration_credentials_set_updated_at before update on public.integration_credentials
  for each row execute function private.set_updated_at();
create trigger approval_executions_set_updated_at before update on public.approval_executions
  for each row execute function private.set_updated_at();
create trigger follow_ups_set_updated_at before update on public.follow_ups
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- RLS and grants
-- ---------------------------------------------------------------------------

alter table public.integration_connections enable row level security;
alter table public.integration_credentials enable row level security;
alter table public.integration_oauth_states enable row level security;
alter table public.approval_executions enable row level security;
alter table public.follow_ups enable row level security;
alter table public.background_job_dead_letters enable row level security;

-- A connection is the member's own: nobody else in the workspace sees it.
create policy integration_connections_select_own on public.integration_connections
  for select to authenticated
  using (user_id = (select auth.uid()) and private.is_workspace_member(workspace_id));
-- Executions and follow-ups belong to the shared application.
create policy approval_executions_select_member on public.approval_executions
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy follow_ups_select_member on public.follow_ups
  for select to authenticated using (private.is_workspace_member(workspace_id));

do $$
declare
  t text;
begin
  foreach t in array array['integration_connections', 'integration_credentials',
                           'integration_oauth_states', 'approval_executions', 'follow_ups',
                           'background_job_dead_letters'] loop
    execute format('revoke all on table public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on table public.%I from anon', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('revoke all on table public.%I from authenticated', t);
      if t in ('integration_connections', 'approval_executions', 'follow_ups') then
        execute format('grant select on table public.%I to authenticated', t);
      end if;
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant all on table public.%I to service_role', t);
    end if;
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- Integrations: OAuth handshake, connections, credentials
-- ---------------------------------------------------------------------------

-- Member: start connecting a provider. The backend generated the state and the PKCE verifier;
-- it passes the state's sha256 and the verifier encrypted. At most 10 starts an hour per member.
create or replace function private.begin_integration_oauth(
  p_workspace_id uuid,
  p_provider text,
  p_state_sha256 text,
  p_verifier_ciphertext text
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_expires timestamptz := now() + interval '10 minutes';
begin
  perform private.require_workspace_role(p_workspace_id);
  if p_provider is distinct from 'gmail'
     or p_state_sha256 is null or p_state_sha256 !~ '^[0-9a-f]{64}$'
     or p_verifier_ciphertext is null or char_length(p_verifier_ciphertext) not between 20 and 2048
     or p_verifier_ciphertext !~ '^v[0-9]+\.' then
    raise exception 'invalid_integration' using errcode = 'ZA422';
  end if;
  -- Serialise starts per member so the hourly count is exact.
  perform pg_advisory_xact_lock(hashtext('integration_oauth:' || v_uid::text));
  if (select count(*) from public.integration_oauth_states s
      where s.user_id = v_uid and s.created_at > now() - interval '1 hour') >= 10 then
    raise exception 'integration_rate_limited' using errcode = 'ZA429';
  end if;
  delete from public.integration_oauth_states s
  where s.user_id = v_uid and (s.expires_at < now() - interval '1 day' or s.consumed_at < now() - interval '1 day');
  insert into public.integration_oauth_states (
    state_sha256, workspace_id, user_id, provider, code_verifier_ciphertext, expires_at
  ) values (p_state_sha256, p_workspace_id, v_uid, p_provider, p_verifier_ciphertext, v_expires);
  perform private.write_audit_log(p_workspace_id, 'integration.connect_started', 'integration',
    p_provider, jsonb_build_object('provider', p_provider, 'userId', v_uid));
  return v_expires;
end;
$$;

-- Backend: the OAuth callback consumes the state (once, unexpired). Returns nothing for an
-- unknown, expired or already used state.
create or replace function private.consume_integration_oauth_state(p_state_sha256 text)
returns table (workspace_id uuid, user_id uuid, provider text, code_verifier_ciphertext text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  with consumed as (
    update public.integration_oauth_states s set consumed_at = now()
    where s.state_sha256 = p_state_sha256 and s.consumed_at is null and s.expires_at > now()
    returning s.workspace_id as ws, s.user_id as uid, s.provider as prov,
              s.code_verifier_ciphertext as verifier
  )
  select c.ws, c.uid, c.prov, c.verifier from consumed c;
end;
$$;

-- Queue an execution again (re-approved, or the sender's Gmail connected). Internal.
create or replace function private.requeue_approval_execution(p_execution_id uuid, p_run_after timestamptz)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_exec public.approval_executions;
  v_job_id uuid;
begin
  update public.approval_executions e set
    status = 'queued', round = e.round + 1, send_token = null, started_sending_at = null,
    finished_at = null, last_error = null, scheduled_for = greatest(coalesce(p_run_after, now()), now())
  where e.id = p_execution_id
  returning * into v_exec;
  insert into public.background_jobs (workspace_id, type, payload, idempotency_key, max_attempts, run_after)
  values (v_exec.workspace_id, 'approval.execute',
    jsonb_build_object('approvalId', v_exec.approval_id, 'executionId', v_exec.id),
    'approval.execute:' || v_exec.approval_id::text || ':' || v_exec.round::text, 5, v_exec.scheduled_for)
  on conflict (idempotency_key) do nothing
  returning id into v_job_id;
  if v_job_id is not null then
    update public.approval_executions e set job_id = v_job_id where e.id = v_exec.id;
  end if;
end;
$$;

-- Backend: store a new or renewed connection (refresh token already encrypted). Executions
-- that were waiting for this member's Gmail are queued again.
create or replace function private.save_integration_connection(
  p_workspace_id uuid,
  p_user_id uuid,
  p_provider text,
  p_scopes text[],
  p_ciphertext text,
  p_key_version smallint
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_exec public.approval_executions;
  v_requeued integer := 0;
begin
  if p_provider is distinct from 'gmail' then
    raise exception 'invalid_integration' using errcode = 'ZA422';
  end if;
  if not exists (select 1 from public.workspace_members m
                 where m.workspace_id = p_workspace_id and m.user_id = p_user_id) then
    raise exception 'workspace_not_found' using errcode = 'ZA404';
  end if;
  begin
    insert into public.integration_connections as c (
      workspace_id, user_id, provider, status, scopes, connected_at
    ) values (p_workspace_id, p_user_id, p_provider, 'connected', coalesce(p_scopes, '{}'), now())
    on conflict (workspace_id, user_id, provider) do update set
      status = 'connected', scopes = excluded.scopes, connected_at = now(), disconnected_at = null,
      last_error = null, revoke_status = null
    returning c.id into v_id;
    insert into public.integration_credentials as k (connection_id, refresh_token_ciphertext, key_version)
    values (v_id, p_ciphertext, coalesce(p_key_version, 1))
    on conflict (connection_id) do update set
      refresh_token_ciphertext = excluded.refresh_token_ciphertext, key_version = excluded.key_version;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_integration' using errcode = 'ZA422';
  end;
  for v_exec in
    select * from public.approval_executions e
    where e.workspace_id = p_workspace_id and e.sender_user_id = p_user_id
      and e.status = 'waiting_for_connection'
    for update
  loop
    perform private.requeue_approval_execution(v_exec.id, now());
    v_requeued := v_requeued + 1;
  end loop;
  perform private.write_audit_log(p_workspace_id, 'integration.connected', 'integration_connection',
    v_id::text, jsonb_build_object('provider', p_provider, 'userId', p_user_id,
      'scopes', to_jsonb(coalesce(p_scopes, '{}')), 'requeuedExecutions', v_requeued));
  return v_id;
end;
$$;

-- Backend: the encrypted credential of a member's connection (for sending or revoking).
create or replace function private.integration_credential_for(
  p_workspace_id uuid,
  p_user_id uuid,
  p_provider text
)
returns table (connection_id uuid, status text, refresh_token_ciphertext text, key_version smallint)
language sql
stable
security definer
set search_path = ''
as $$
  select c.id, c.status, k.refresh_token_ciphertext, k.key_version
  from public.integration_connections c
  join public.integration_credentials k on k.connection_id = c.id
  where c.workspace_id = p_workspace_id and c.user_id = p_user_id and c.provider = p_provider;
$$;

-- Member: disconnect. The backend has already asked Google to revoke the grant and passes how
-- that went; the token is deleted here either way.
create or replace function private.disconnect_integration(
  p_workspace_id uuid,
  p_provider text,
  p_revoke_status text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_conn public.integration_connections;
begin
  perform private.require_workspace_role(p_workspace_id);
  if p_provider is distinct from 'gmail'
     or p_revoke_status is null or p_revoke_status not in ('revoked', 'failed', 'not_attempted') then
    raise exception 'invalid_integration' using errcode = 'ZA422';
  end if;
  select * into v_conn from public.integration_connections c
  where c.workspace_id = p_workspace_id and c.user_id = v_uid and c.provider = p_provider
  for update;
  if not found or v_conn.status = 'disconnected' then
    return;
  end if;
  delete from public.integration_credentials k where k.connection_id = v_conn.id;
  update public.integration_connections c set
    status = 'disconnected', disconnected_at = now(), revoke_status = p_revoke_status
  where c.id = v_conn.id;
  perform private.write_audit_log(p_workspace_id, 'integration.disconnected', 'integration_connection',
    v_conn.id::text, jsonb_build_object('provider', p_provider, 'userId', v_uid,
      'revokeStatus', p_revoke_status));
end;
$$;

-- ---------------------------------------------------------------------------
-- Approval execution: queueing (deferred trigger)
-- ---------------------------------------------------------------------------

create or replace function private.is_email_address(p_value text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_value ~ '^[^@[:space:]<>"(),;:]+@[^@[:space:]<>"(),;:]+\.[^@[:space:]<>"(),;:]+$'
                  and char_length(p_value) <= 320, false);
$$;

-- Whether ZUILT can carry out this approved action itself: emails, follow-ups and
-- applications whose destination is an email address (sent with the member's Gmail).
create or replace function private.approval_sendable(p_approval public.approvals)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_approval.action_type in ('send_email', 'send_followup')
      or (p_approval.action_type = 'submit_application' and private.is_email_address(p_approval.destination));
$$;

-- Queue the execution of an approved action (idempotent). Internal.
create or replace function private.enqueue_approval_execution(p_approval_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_approval public.approvals;
  v_exec public.approval_executions;
  v_at timestamptz;
  v_job_id uuid;
begin
  select * into v_approval from public.approvals p where p.id = p_approval_id;
  if not found or v_approval.status <> 'approved' or v_approval.execution_status <> 'not_started'
     or not private.approval_sendable(v_approval) then
    return;
  end if;
  select f.scheduled_for into v_at from public.follow_ups f
  where f.approval_id = p_approval_id and f.cancelled_at is null;
  v_at := greatest(coalesce(v_at, now()), now());

  select * into v_exec from public.approval_executions e where e.approval_id = p_approval_id for update;
  if found then
    if v_exec.status = 'cancelled' then
      perform private.requeue_approval_execution(v_exec.id, v_at);
    end if;
    return;
  end if;

  insert into public.approval_executions (
    workspace_id, approval_id, application_id, campaign_id, sender_user_id, scheduled_for
  ) values (
    v_approval.workspace_id, v_approval.id, v_approval.application_id, v_approval.campaign_id,
    v_approval.requested_by, v_at
  ) returning * into v_exec;
  insert into public.background_jobs (workspace_id, type, payload, idempotency_key, max_attempts, run_after)
  values (v_exec.workspace_id, 'approval.execute',
    jsonb_build_object('approvalId', v_exec.approval_id, 'executionId', v_exec.id),
    'approval.execute:' || v_exec.approval_id::text || ':1', 5, v_at)
  on conflict (idempotency_key) do nothing
  returning id into v_job_id;
  update public.approval_executions e set job_id = v_job_id where e.id = v_exec.id;
  perform private.write_audit_log(v_exec.workspace_id, 'approval.execution_queued', 'approval',
    v_exec.approval_id::text, jsonb_build_object('executionId', v_exec.id,
      'actionType', v_approval.action_type, 'scheduledFor', v_at,
      'authorization', v_approval.authorization_kind, 'applicationId', v_approval.application_id));
end;
$$;

-- Runs at commit for every approval change: approved and not executed → queue it; closed →
-- cancel a queued or waiting execution. Reads the row as committed by the transaction, so a
-- follow-up linked after the approval was created is seen.
create or replace function private.sync_approval_execution()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_approval public.approvals;
  v_exec public.approval_executions;
begin
  select * into v_approval from public.approvals p where p.id = new.id;
  if not found then
    return null;
  end if;
  if v_approval.status = 'approved' and v_approval.execution_status = 'not_started' then
    perform private.enqueue_approval_execution(v_approval.id);
  elsif v_approval.status in ('pending', 'rejected', 'cancelled', 'superseded') then
    for v_exec in
      select * from public.approval_executions e
      where e.approval_id = v_approval.id and e.status in ('queued', 'waiting_for_connection')
      for update
    loop
      update public.approval_executions e set
        status = 'cancelled', last_error = 'approval_' || v_approval.status, finished_at = now()
      where e.id = v_exec.id;
      update public.background_jobs j set
        status = 'cancelled', last_error = 'approval_closed', finished_at = now()
      where j.id = v_exec.job_id and j.status = 'queued';
    end loop;
  end if;
  return null;
end;
$$;

create constraint trigger approvals_sync_execution
  after insert or update of status, execution_status on public.approvals
  deferrable initially deferred
  for each row execute function private.sync_approval_execution();

-- ---------------------------------------------------------------------------
-- Approval execution: outcomes (internal)
-- ---------------------------------------------------------------------------

-- A send started and its outcome was never recorded (the worker crashed, the network dropped
-- after the request went out, or Gmail answered with a server error). Never re-sent.
create or replace function private.settle_execution_unknown(p_execution_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_exec public.approval_executions;
  v_app public.applications;
begin
  update public.approval_executions e set
    status = 'outcome_unknown', finished_at = now(),
    last_error = case when p_reason ~ '^[a-z0-9_]{1,64}$' then p_reason else 'outcome_unknown' end
  where e.id = p_execution_id and e.status = 'sending'
  returning * into v_exec;
  if not found then
    return;
  end if;
  update public.approvals p set
    execution_status = 'failed', executed_at = now(),
    execution_result = jsonb_build_object('provider', v_exec.provider, 'outcome', 'unknown',
      'reason', v_exec.last_error, 'messageIdHeader', v_exec.message_id_header)
  where p.id = v_exec.approval_id and p.execution_status = 'in_progress';
  select * into v_app from public.applications a where a.id = v_exec.application_id;
  perform private.add_application_event(v_app, 'email.outcome_unknown',
    jsonb_build_object('approvalId', v_exec.approval_id, 'executionId', v_exec.id,
      'reason', v_exec.last_error));
end;
$$;

-- The action will not be carried out (the approval is no longer valid as approved). Internal.
create or replace function private.skip_execution(
  p_exec public.approval_executions,
  p_approval public.approvals,
  p_app public.applications,
  p_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.approval_executions e set status = 'skipped', last_error = p_reason, finished_at = now()
  where e.id = p_exec.id;
  if p_approval.status = 'approved' and p_approval.execution_status = 'not_started' then
    update public.approvals p set
      execution_status = 'skipped', executed_at = now(),
      execution_result = jsonb_build_object('provider', p_exec.provider, 'outcome', 'skipped',
        'reason', p_reason)
    where p.id = p_approval.id;
  end if;
  perform private.add_application_event(p_app, 'email.skipped',
    jsonb_build_object('approvalId', p_approval.id, 'executionId', p_exec.id, 'reason', p_reason));
end;
$$;

-- An authorisation that no longer holds (Autopilot switched off or its owner/admin lost the
-- role; the approver left the workspace): the action goes back to a person. Internal.
create or replace function private.return_approval_to_person(
  p_exec public.approval_executions,
  p_approval public.approvals,
  p_app public.applications,
  p_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.approval_executions e set status = 'cancelled', last_error = p_reason, finished_at = now()
  where e.id = p_exec.id;
  update public.approvals p set
    status = 'pending', authorization_kind = null, decided_at = null, decided_by = null,
    decision_note = null, decision_reason = p_reason
  where p.id = p_approval.id;
  update public.applications a set stage = 'pending_approval', stage_changed_at = now()
  where a.id = p_app.id and a.stage in ('draft', 'approved');
  perform private.add_application_event(p_app, 'approval.returned_to_person',
    jsonb_build_object('approvalId', p_approval.id, 'executionId', p_exec.id, 'reason', p_reason,
      'previousAuthorization', p_approval.authorization_kind));
end;
$$;

-- ---------------------------------------------------------------------------
-- Approval execution: worker functions
-- ---------------------------------------------------------------------------

-- Re-check the approval at the moment of sending and, if it still holds, mark the send as
-- started (committed before Gmail is called). Returns {outcome: send | skip | unknown |
-- waiting | needs_approval | done | lease_lost, ...}. Only 'send' carries what to send.
create or replace function private.begin_approval_execution(p_job_id uuid, p_lease_token uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.background_jobs;
  v_approval_id uuid;
  v_campaign public.campaigns;
  v_app public.applications;
  v_approval public.approvals;
  v_exec public.approval_executions;
  v_opp public.opportunities;
  v_docs jsonb;
  v_current boolean;
  v_sha text;
  v_setter_ok boolean;
  v_decision record;
  v_conn record;
  v_prev public.approval_executions;
  v_token uuid;
  v_message_id text;
  v_campaign_id uuid;
  v_application_id uuid;
begin
  select * into v_job from public.background_jobs j
  where j.id = p_job_id and j.status = 'running' and j.lease_token = p_lease_token;
  if not found then
    return jsonb_build_object('outcome', 'lease_lost');
  end if;
  v_approval_id := nullif(v_job.payload ->> 'approvalId', '')::uuid;
  select p.campaign_id, p.application_id into v_campaign_id, v_application_id
  from public.approvals p where p.id = v_approval_id;
  if not found then
    return jsonb_build_object('outcome', 'done', 'reason', 'approval_gone');
  end if;
  -- Same lock order as every member writer: campaign, application, then the approval.
  select * into v_campaign from public.campaigns c where c.id = v_campaign_id for update;
  select * into v_app from public.applications a where a.id = v_application_id for update;
  select * into v_approval from public.approvals p where p.id = v_approval_id for update;
  select * into v_exec from public.approval_executions e where e.approval_id = v_approval_id for update;
  if not found then
    return jsonb_build_object('outcome', 'done', 'reason', 'execution_gone');
  end if;

  if v_exec.status = 'sending' then
    -- An earlier attempt started sending and never recorded the outcome. Gmail may have
    -- sent it: never send again.
    perform private.settle_execution_unknown(v_exec.id, 'interrupted_while_sending');
    return jsonb_build_object('outcome', 'unknown', 'executionId', v_exec.id);
  end if;
  if v_exec.status <> 'queued' or v_exec.job_id is distinct from p_job_id then
    return jsonb_build_object('outcome', 'done', 'executionId', v_exec.id, 'status', v_exec.status);
  end if;

  -- 1. The approval itself.
  if v_approval.status <> 'approved' or v_approval.execution_status <> 'not_started' then
    update public.approval_executions e set
      status = 'cancelled', last_error = 'approval_not_valid', finished_at = now()
    where e.id = v_exec.id;
    return jsonb_build_object('outcome', 'skip', 'reason', 'approval_not_valid');
  end if;
  if not private.approval_sendable(v_approval) then
    perform private.skip_execution(v_exec, v_approval, v_app, 'action_not_supported');
    return jsonb_build_object('outcome', 'skip', 'reason', 'action_not_supported');
  end if;

  -- 2. Exactly the approved content: every covered draft is still the latest version of its
  -- kind, its hash is the approved hash, and the payload hash recomputes to the same value.
  select bool_and(
           d.version = (select max(x.version) from public.application_documents x
                        where x.application_id = d.application_id and x.kind = d.kind)
           and d.content_sha256 = (
             select e ->> 'sha256' from jsonb_array_elements(v_approval.payload_summary -> 'documents') e
             where e ->> 'id' = d.id::text)
         ) and count(*) = cardinality(v_approval.document_ids)
    into v_current
  from public.application_documents d where d.id = any (v_approval.document_ids);
  select encode(sha256(convert_to(
    v_approval.action_type || E'\n' || v_approval.destination || E'\n' ||
    coalesce(v_app.cv_version_id::text, '') || E'\n' ||
    (select string_agg(d.content_sha256, ',' order by d.kind)
     from public.application_documents d where d.id = any (v_approval.document_ids)), 'UTF8')), 'hex')
    into v_sha;
  if v_current is not true or v_sha is distinct from v_approval.payload_sha256 then
    perform private.skip_execution(v_exec, v_approval, v_app, 'content_changed');
    return jsonb_build_object('outcome', 'skip', 'reason', 'content_changed');
  end if;

  -- 3. The application and campaign are still open.
  if v_app.stage in ('withdrawn', 'hired', 'not_selected')
     or (v_approval.action_type = 'submit_application' and v_app.stage not in ('draft', 'pending_approval', 'approved')) then
    perform private.skip_execution(v_exec, v_approval, v_app, 'application_closed');
    return jsonb_build_object('outcome', 'skip', 'reason', 'application_closed');
  end if;
  if v_campaign.status <> 'active' then
    perform private.skip_execution(v_exec, v_approval, v_app, 'campaign_not_active');
    return jsonb_build_object('outcome', 'skip', 'reason', 'campaign_not_active');
  end if;

  -- 4. The authorisation still holds.
  if v_approval.authorization_kind in ('automation_limited', 'automation_full') then
    select exists (
      select 1 from public.workspace_members m
      where m.workspace_id = v_campaign.workspace_id and m.user_id = v_campaign.automation_set_by
        and m.role in ('owner', 'admin')
    ) into v_setter_ok;
    if not v_setter_ok then
      perform private.return_approval_to_person(v_exec, v_approval, v_app, 'automation_setter_not_authorized');
      return jsonb_build_object('outcome', 'needs_approval', 'reason', 'automation_setter_not_authorized');
    end if;
    -- The daily cap was counted when Autopilot authorised it; mode, actions and destinations
    -- must still allow it now (switching to "Ask first" returns it to a person).
    select * into v_decision
    from private.approval_decision(v_campaign, v_approval.action_type, v_approval.destination, 0);
    if v_decision.required then
      perform private.return_approval_to_person(v_exec, v_approval, v_app, 'automation_revoked');
      return jsonb_build_object('outcome', 'needs_approval', 'reason', 'automation_revoked');
    end if;
  elsif v_approval.authorization_kind = 'user_approval' then
    if not exists (select 1 from public.workspace_members m
                   where m.workspace_id = v_approval.workspace_id and m.user_id = v_approval.decided_by) then
      perform private.return_approval_to_person(v_exec, v_approval, v_app, 'approver_not_member');
      return jsonb_build_object('outcome', 'needs_approval', 'reason', 'approver_not_member');
    end if;
  else
    perform private.skip_execution(v_exec, v_approval, v_app, 'not_authorized');
    return jsonb_build_object('outcome', 'skip', 'reason', 'not_authorized');
  end if;

  -- 5. Sender and recipient.
  if v_approval.requested_by is null or not exists (
    select 1 from public.workspace_members m
    where m.workspace_id = v_approval.workspace_id and m.user_id = v_approval.requested_by
  ) then
    perform private.skip_execution(v_exec, v_approval, v_app, 'sender_not_member');
    return jsonb_build_object('outcome', 'skip', 'reason', 'sender_not_member');
  end if;
  if not private.is_email_address(v_approval.destination) then
    perform private.skip_execution(v_exec, v_approval, v_app, 'destination_not_email');
    return jsonb_build_object('outcome', 'skip', 'reason', 'destination_not_email');
  end if;
  select c.id, c.status, k.refresh_token_ciphertext, k.key_version into v_conn
  from public.integration_connections c
  join public.integration_credentials k on k.connection_id = c.id
  where c.workspace_id = v_approval.workspace_id and c.user_id = v_approval.requested_by
    and c.provider = 'gmail' and c.status = 'connected';
  if not found then
    update public.approval_executions e set
      status = 'waiting_for_connection', last_error = 'gmail_not_connected',
      sender_user_id = v_approval.requested_by
    where e.id = v_exec.id;
    perform private.add_application_event(v_app, 'email.waiting_for_connection',
      jsonb_build_object('approvalId', v_approval.id, 'executionId', v_exec.id));
    return jsonb_build_object('outcome', 'waiting', 'reason', 'gmail_not_connected');
  end if;

  -- Thread a follow-up under the last email sent to the same person for this application.
  select e.* into v_prev from public.approval_executions e
  join public.approvals p on p.id = e.approval_id
  where e.application_id = v_app.id and e.status = 'sent' and e.id <> v_exec.id
    and lower(p.destination) = lower(v_approval.destination)
  order by e.finished_at desc limit 1;

  select * into v_opp from public.opportunities o where o.id = v_app.opportunity_id;
  select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'kind', d.kind, 'body', d.body,
           'content', d.content, 'sha256', d.content_sha256) order by d.kind), '[]')
    into v_docs
  from public.application_documents d where d.id = any (v_approval.document_ids);

  -- 6. Start: from here on the approval cannot be cancelled, superseded or duplicated, and a
  -- crash leaves 'sending' behind, which is never retried.
  v_token := gen_random_uuid();
  v_message_id := coalesce(v_exec.message_id_header, '<zuilt.' || v_exec.id::text || '@zuilt.app>');
  update public.approvals p set execution_status = 'in_progress' where p.id = v_approval.id;
  update public.approval_executions e set
    status = 'sending', send_token = v_token, started_sending_at = now(), attempts = e.attempts + 1,
    sender_user_id = v_approval.requested_by, message_id_header = v_message_id, last_error = null
  where e.id = v_exec.id;
  perform private.add_application_event(v_app, 'email.sending',
    jsonb_build_object('approvalId', v_approval.id, 'executionId', v_exec.id,
      'actionType', v_approval.action_type, 'destination', v_approval.destination));

  return jsonb_build_object(
    'outcome', 'send',
    'executionId', v_exec.id,
    'sendToken', v_token,
    'workspaceId', v_approval.workspace_id,
    'approvalId', v_approval.id,
    'applicationId', v_app.id,
    'senderUserId', v_approval.requested_by,
    'connectionId', v_conn.id,
    'refreshTokenCiphertext', v_conn.refresh_token_ciphertext,
    'keyVersion', v_conn.key_version,
    'actionType', v_approval.action_type,
    'to', v_approval.destination,
    'messageIdHeader', v_message_id,
    'inReplyTo', v_prev.message_id_header,
    'threadId', v_prev.provider_thread_id,
    'opportunityTitle', v_opp.title,
    'company', v_opp.company,
    'documents', v_docs
  );
end;
$$;

-- Record what happened to a send (under its send token, so only the attempt that started it
-- can). Outcomes: sent; retry (definitely not sent, try again later); reconnect (not sent,
-- the Gmail grant stopped working); failed (definitely not sent, permanent); unknown. A late
-- 'sent' also upgrades an execution already marked outcome_unknown.
create or replace function private.finish_approval_execution(
  p_execution_id uuid,
  p_send_token uuid,
  p_outcome text,
  p_provider_message_id text,
  p_provider_thread_id text,
  p_reason text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_exec public.approval_executions;
  v_approval public.approvals;
  v_app public.applications;
  v_reason text := case when p_reason ~ '^[a-z0-9_]{1,64}$' then p_reason else null end;
begin
  if p_outcome is null or p_outcome not in ('sent', 'retry', 'reconnect', 'failed', 'unknown') then
    raise exception 'invalid_job' using errcode = 'ZA422';
  end if;
  select * into v_exec from public.approval_executions e where e.id = p_execution_id;
  if not found then
    return 'not_found';
  end if;
  perform 1 from public.campaigns c where c.id = v_exec.campaign_id for update;
  select * into v_app from public.applications a where a.id = v_exec.application_id for update;
  select * into v_approval from public.approvals p where p.id = v_exec.approval_id for update;
  select * into v_exec from public.approval_executions e where e.id = p_execution_id for update;
  if v_exec.send_token is distinct from p_send_token then
    return 'stale';
  end if;

  if p_outcome = 'sent' then
    if v_exec.status = 'sent' then
      return 'already_sent';
    end if;
    if v_exec.status not in ('sending', 'outcome_unknown') then
      return 'stale';
    end if;
    update public.approval_executions e set
      status = 'sent', finished_at = now(), last_error = null,
      provider_message_id = left(p_provider_message_id, 200),
      provider_thread_id = left(p_provider_thread_id, 200)
    where e.id = v_exec.id;
    update public.approvals p set
      execution_status = 'succeeded', executed_at = now(),
      execution_result = jsonb_build_object('provider', v_exec.provider, 'outcome', 'sent',
        'messageId', left(p_provider_message_id, 200), 'threadId', left(p_provider_thread_id, 200),
        'messageIdHeader', v_exec.message_id_header, 'sentAt', now(),
        'recoveredFromUnknown', v_exec.status = 'outcome_unknown')
    where p.id = v_approval.id;
    update public.integration_connections c set last_used_at = now()
    where c.workspace_id = v_exec.workspace_id and c.user_id = v_exec.sender_user_id and c.provider = 'gmail';
    if v_approval.action_type = 'submit_application' and v_app.stage in ('draft', 'pending_approval', 'approved') then
      update public.applications a set
        stage = 'applied', stage_changed_at = now(), applied_at = now(), applied_via = 'zuilt'
      where a.id = v_app.id;
      perform private.add_application_event(v_app, 'application.submitted',
        jsonb_build_object('approvalId', v_approval.id, 'via', 'gmail'));
    end if;
    perform private.add_application_event(v_app, 'email.sent',
      jsonb_build_object('approvalId', v_approval.id, 'executionId', v_exec.id,
        'actionType', v_approval.action_type, 'destination', v_approval.destination,
        'authorization', v_approval.authorization_kind));
    return 'sent';
  end if;

  if v_exec.status <> 'sending' then
    return 'stale';
  end if;
  if p_outcome = 'unknown' then
    perform private.settle_execution_unknown(v_exec.id, coalesce(v_reason, 'outcome_unknown'));
    return 'unknown';
  end if;
  if p_outcome = 'failed' then
    update public.approval_executions e set
      status = 'failed', finished_at = now(), last_error = coalesce(v_reason, 'send_failed')
    where e.id = v_exec.id;
    update public.approvals p set
      execution_status = 'failed', executed_at = now(),
      execution_result = jsonb_build_object('provider', v_exec.provider, 'outcome', 'not_sent',
        'reason', coalesce(v_reason, 'send_failed'))
    where p.id = v_approval.id;
    perform private.add_application_event(v_app, 'email.failed',
      jsonb_build_object('approvalId', v_approval.id, 'executionId', v_exec.id,
        'reason', coalesce(v_reason, 'send_failed')));
    return 'failed';
  end if;
  -- retry / reconnect: nothing was sent; the approval stays open.
  update public.approvals p set execution_status = 'not_started' where p.id = v_approval.id;
  update public.approval_executions e set
    status = case when p_outcome = 'reconnect' then 'waiting_for_connection' else 'queued' end,
    send_token = null, started_sending_at = null,
    last_error = coalesce(v_reason, case when p_outcome = 'reconnect' then 'gmail_reconnect_required' else 'send_retry' end)
  where e.id = v_exec.id;
  if p_outcome = 'reconnect' then
    update public.integration_connections c set
      status = 'reconnect_required', last_error = coalesce(v_reason, 'gmail_reconnect_required')
    where c.workspace_id = v_exec.workspace_id and c.user_id = v_exec.sender_user_id
      and c.provider = 'gmail' and c.status = 'connected';
    perform private.add_application_event(v_app, 'email.waiting_for_connection',
      jsonb_build_object('approvalId', v_approval.id, 'executionId', v_exec.id,
        'reason', coalesce(v_reason, 'gmail_reconnect_required')));
  end if;
  return p_outcome;
end;
$$;

-- ---------------------------------------------------------------------------
-- Queue: heartbeats, dead letters, restart recovery
-- ---------------------------------------------------------------------------

-- Extend the lease of a running job while its handler works. False when the lease is no
-- longer this worker's (the handler must stop).
create or replace function private.heartbeat_background_job(
  p_job_id uuid,
  p_lease_token uuid,
  p_lease_seconds integer
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.background_jobs j set
    heartbeat_at = now(),
    locked_until = now() + make_interval(secs => least(greatest(coalesce(p_lease_seconds, 60), 10), 3600))
  where j.id = p_job_id and j.status = 'running' and j.lease_token = p_lease_token
    and j.locked_until >= now();
  return found;
end;
$$;

-- Every job that gives up lands in the dead letters; an email job that gives up closes its
-- execution (unknown if a send had started, failed otherwise).
create or replace function private.on_background_job_failed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_exec public.approval_executions;
  v_app public.applications;
begin
  insert into public.background_job_dead_letters (job_id, workspace_id, type, payload, attempts, last_error)
  values (new.id, new.workspace_id, new.type, new.payload, new.attempts, new.last_error)
  on conflict (job_id) do nothing;
  if new.type = 'approval.execute' then
    select * into v_exec from public.approval_executions e where e.job_id = new.id for update;
    if found and v_exec.status = 'sending' then
      perform private.settle_execution_unknown(v_exec.id, 'job_failed_while_sending');
    elsif found and v_exec.status = 'queued' then
      update public.approval_executions e set
        status = 'failed', finished_at = now(), last_error = coalesce(new.last_error, 'job_failed')
      where e.id = v_exec.id;
      update public.approvals p set
        execution_status = 'failed', executed_at = now(),
        execution_result = jsonb_build_object('provider', v_exec.provider, 'outcome', 'not_sent',
          'reason', coalesce(new.last_error, 'job_failed'))
      where p.id = v_exec.approval_id and p.status = 'approved' and p.execution_status = 'not_started';
      select * into v_app from public.applications a where a.id = v_exec.application_id;
      perform private.add_application_event(v_app, 'email.failed',
        jsonb_build_object('approvalId', v_exec.approval_id, 'executionId', v_exec.id,
          'reason', coalesce(new.last_error, 'job_failed')));
    end if;
  end if;
  return null;
end;
$$;

create trigger background_jobs_dead_letter after update of status on public.background_jobs
  for each row when (new.status = 'failed' and old.status is distinct from 'failed')
  execute function private.on_background_job_failed();

-- Run when a worker starts. Jobs whose lease expired go back to the queue (or to the dead
-- letters when they used their last attempt); an email send left 'sending' by a crashed
-- worker is marked outcome_unknown (never re-sent). Returns the counts.
create or replace function private.recover_background_jobs(p_worker text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.background_jobs;
  v_exec public.approval_executions;
  v_requeued integer := 0;
  v_dead integer := 0;
  v_unknown integer := 0;
begin
  if p_worker is null or char_length(p_worker) not between 1 and 120 then
    raise exception 'invalid_job' using errcode = 'ZA422';
  end if;
  for v_exec in
    select e.* from public.approval_executions e
    left join public.background_jobs j on j.id = e.job_id
    where e.status = 'sending'
      and (j.id is null or j.status <> 'running' or j.locked_until < now())
    for update of e skip locked
  loop
    perform private.settle_execution_unknown(v_exec.id, 'interrupted_while_sending');
    v_unknown := v_unknown + 1;
  end loop;
  for v_job in
    select * from public.background_jobs j
    where j.status = 'running' and j.locked_until < now()
    for update skip locked
  loop
    if v_job.attempts >= v_job.max_attempts then
      update public.background_jobs j set
        status = 'failed', last_error = 'lease_expired', lease_token = null, locked_until = null,
        locked_by = null, finished_at = now()
      where j.id = v_job.id;
      if v_job.type = 'agent.specialist' then
        perform private.close_agent_step_for_job(v_job.id, 'failed', 'lease_expired');
      end if;
      v_dead := v_dead + 1;
    else
      update public.background_jobs j set
        status = 'queued', last_error = 'lease_expired', lease_token = null, locked_until = null,
        locked_by = null, run_after = now()
      where j.id = v_job.id;
      if v_job.type = 'agent.specialist' then
        update public.agent_execution_steps s set status = 'queued', summary = 'Retrying shortly.'
        where s.job_id = v_job.id and s.status = 'running';
      end if;
      v_requeued := v_requeued + 1;
    end if;
  end loop;
  return jsonb_build_object('requeued', v_requeued, 'deadLettered', v_dead,
    'sendsMarkedUnknown', v_unknown, 'worker', p_worker);
end;
$$;

-- ---------------------------------------------------------------------------
-- Approvals: emails as destinations, emails and follow-ups after applying
-- ---------------------------------------------------------------------------

-- Replaces the M9 version. Changes: submit_application may go to an email address (ZUILT
-- emails the application with the member's Gmail) as well as an https link (the user submits
-- it there); send_email and send_followup are allowed until the application is closed
-- (hired / not selected / withdrawn), not only before applying; an approval being executed
-- counts as open.
create or replace function private.request_application_approval(
  p_application_id uuid,
  p_action_type text,
  p_destination text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_app public.applications := private.lock_application(p_application_id);
  v_campaign public.campaigns;
  v_opp public.opportunities;
  v_kinds text[];
  v_docs jsonb;
  v_doc_ids uuid[];
  v_destination text := nullif(btrim(coalesce(p_destination, '')), '');
  v_today integer;
  v_decision record;
  v_setter_ok boolean;
  v_required boolean;
  v_reason text;
  v_summary jsonb;
  v_sha text;
  v_id uuid;
begin
  select * into v_campaign from public.campaigns c where c.id = v_app.campaign_id;
  select * into v_opp from public.opportunities o where o.id = v_app.opportunity_id;
  if v_campaign.status <> 'active' then
    raise exception 'campaign_not_active' using errcode = 'ZA409';
  end if;
  if (p_action_type = 'submit_application' and v_app.stage not in ('draft', 'pending_approval', 'approved'))
     or v_app.stage in ('hired', 'not_selected', 'withdrawn') then
    raise exception 'application_closed' using errcode = 'ZA409';
  end if;
  v_kinds := case p_action_type
    when 'submit_application' then array['cover_letter', 'answers']
    when 'send_email' then array['outreach_message']
    when 'send_message' then array['outreach_message']
    when 'send_followup' then array['follow_up_message']
  end;
  if v_kinds is null then
    raise exception 'invalid_approval' using errcode = 'ZA422';
  end if;
  if exists (
    select 1 from public.approvals p
    where p.application_id = p_application_id and p.action_type = p_action_type
      and (p.status = 'pending'
           or (p.status = 'approved' and p.execution_status in ('not_started', 'in_progress')))
  ) then
    raise exception 'approval_exists' using errcode = 'ZA409';
  end if;

  -- Destination: where the action would go. Never guessed: an application is submitted at the
  -- listing's own application link unless the user gives an address to email it to; emails
  -- need an address the user typed.
  if p_action_type = 'submit_application' then
    v_destination := coalesce(v_destination, v_opp.application_url);
    if v_destination !~ '^https?://' and not private.is_email_address(v_destination) then
      raise exception 'invalid_destination' using errcode = 'ZA422';
    end if;
  elsif p_action_type in ('send_email', 'send_followup') then
    if v_destination is null or not private.is_email_address(v_destination) then
      raise exception 'invalid_destination' using errcode = 'ZA422';
    end if;
  elsif v_destination is null then
    raise exception 'invalid_destination' using errcode = 'ZA422';
  end if;
  if char_length(v_destination) > 2048 or v_destination ~ '[\s<>"]' then
    raise exception 'invalid_destination' using errcode = 'ZA422';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'kind', d.kind, 'version', d.version,
           'sha256', d.content_sha256, 'groundingStatus', d.grounding_status) order by d.kind), '[]'),
         coalesce(array_agg(d.id order by d.kind), '{}')
    into v_docs, v_doc_ids
  from public.application_documents d
  where d.application_id = p_application_id and d.kind = any (v_kinds)
    and d.version = (select max(x.version) from public.application_documents x
                     where x.application_id = d.application_id and x.kind = d.kind);
  if cardinality(v_doc_ids) = 0 then
    raise exception 'document_missing' using errcode = 'ZA409';
  end if;

  -- Daily cap: every action authorised for this campaign in the last 24 hours, counted
  -- under the campaign lock (taken by lock_application).
  select count(*)::int into v_today from public.approvals p
  where p.campaign_id = v_campaign.id and p.status = 'approved'
    and p.decided_at > now() - interval '24 hours';
  select * into v_decision
  from private.approval_decision(v_campaign, p_action_type, v_destination, v_today);
  v_required := v_decision.required;
  v_reason := v_decision.reason;
  if not v_required then
    -- Automation only counts while the person who enabled it is still an owner/admin.
    select exists (
      select 1 from public.workspace_members m
      where m.workspace_id = v_campaign.workspace_id and m.user_id = v_campaign.automation_set_by
        and m.role in ('owner', 'admin')
    ) into v_setter_ok;
    if not v_setter_ok then
      v_required := true;
      v_reason := 'automation_setter_not_authorized';
    end if;
  end if;

  v_summary := jsonb_build_object(
    'opportunityTitle', v_opp.title,
    'company', v_opp.company,
    'applicationUrl', v_opp.application_url,
    'actionType', p_action_type,
    'destination', v_destination,
    'cvVersionId', v_app.cv_version_id,
    'cvLabel', v_app.cv_label,
    'documents', v_docs
  );
  v_sha := encode(sha256(convert_to(
    p_action_type || E'\n' || v_destination || E'\n' || coalesce(v_app.cv_version_id::text, '') ||
    E'\n' || (select string_agg(e ->> 'sha256', ',' order by e ->> 'kind')
              from jsonb_array_elements(v_docs) e), 'UTF8')), 'hex');

  insert into public.approvals (
    workspace_id, campaign_id, application_id, action_type, destination, destination_host,
    document_ids, payload_summary, payload_sha256, status, authorization_kind, automation_mode,
    decision_reason, requested_by, decided_at
  ) values (
    v_app.workspace_id, v_campaign.id, p_application_id, p_action_type, v_destination,
    private.destination_host(v_destination), v_doc_ids, v_summary, v_sha,
    case when v_required then 'pending' else 'approved' end,
    case when v_required then null else v_reason end,
    v_campaign.automation_mode, v_reason, auth.uid(),
    case when v_required then null else now() end
  ) returning id into v_id;

  update public.applications a set
    stage = case when v_required and a.stage = 'draft' then 'pending_approval'
                 when not v_required and a.stage in ('draft', 'pending_approval') then
                   case when exists (select 1 from public.approvals p
                                     where p.application_id = a.id and p.status = 'pending')
                        then a.stage else 'approved' end
                 else a.stage end,
    stage_changed_by = auth.uid(), stage_changed_at = now()
  where a.id = p_application_id;

  perform private.add_application_event(v_app, 'approval.requested',
    jsonb_build_object('approvalId', v_id, 'actionType', p_action_type,
      'destination', v_destination, 'payloadSha256', v_sha, 'required', v_required,
      'reason', v_reason, 'automationMode', v_campaign.automation_mode));
  if not v_required then
    perform private.add_application_event(v_app, 'approval.auto_authorized',
      jsonb_build_object('approvalId', v_id, 'actionType', p_action_type,
        'authorization', v_reason, 'actionsToday', v_today));
  end if;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Drafts: messages after applying (replaces the M9 stage checks only)
-- ---------------------------------------------------------------------------

-- Re-created from M9 with one change each: outreach and follow-up messages can be drafted
-- (by AI or by hand) after the application went out, until it is closed. Application
-- documents (CV tailoring, cover letter, answers) still freeze once it is applied.
create or replace function private.begin_application_ai_call(
  p_application_id uuid,
  p_provider text,
  p_model text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_app public.applications := private.lock_application(p_application_id);
  v_id uuid;
begin
  -- M10: message drafts (outreach, follow-up) can be written after applying; the kind is
  -- checked when the draft is saved.
  if v_app.stage in ('hired', 'not_selected', 'withdrawn') then
    raise exception 'application_closed' using errcode = 'ZA409';
  end if;
  -- Serialise this user's checks so parallel requests cannot all pass the count.
  perform pg_advisory_xact_lock(hashtextextended('zuilt.ai.' || auth.uid()::text, 0));
  if exists (
    select 1 from public.ai_usage_events e
    where e.application_id = p_application_id and e.status = 'started'
      and e.created_at > now() - interval '2 minutes'
  ) then
    raise exception 'application_ai_busy' using errcode = 'ZA409';
  end if;
  if (select count(*) from public.ai_usage_events e
      where e.user_id = auth.uid() and e.workspace_id = v_app.workspace_id
        and e.feature = 'application_document'
        and e.created_at > now() - interval '1 minute') >= 5
     or (select count(*) from public.ai_usage_events e
         where e.user_id = auth.uid() and e.workspace_id = v_app.workspace_id
           and e.feature = 'application_document'
           and e.created_at > now() - interval '24 hours') >= 40 then
    raise exception 'application_ai_rate_limited' using errcode = 'ZA429';
  end if;
  if (select count(*) from public.ai_usage_events e
      where e.workspace_id = v_app.workspace_id and e.feature = 'application_document'
        and e.created_at > now() - interval '24 hours') >= 200 then
    raise exception 'workspace_application_ai_rate_limited' using errcode = 'ZA429';
  end if;
  begin
    insert into public.ai_usage_events (
      workspace_id, user_id, application_id, feature, provider, model
    ) values (
      v_app.workspace_id, auth.uid(), p_application_id, 'application_document', p_provider, p_model
    ) returning id into v_id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_document' using errcode = 'ZA422';
  end;
  return v_id;
end;
$$;

create or replace function private.save_application_document(
  p_application_id uuid,
  p_kind text,
  p_content jsonb,
  p_body text,
  p_generated_by text,
  p_provider text,
  p_model text,
  p_usage_id uuid,
  p_grounding jsonb,
  p_grounding_status text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_app public.applications := private.lock_application(p_application_id);
  v_version integer;
  v_id uuid;
  v_body text := btrim(coalesce(p_body, ''));
  v_closed integer;
begin
  -- M10: application documents only before the application goes out; outreach and
  -- follow-up messages until it is closed (a follow-up is written after applying).
  if v_app.stage in ('hired', 'not_selected', 'withdrawn')
     or (v_app.stage not in ('draft', 'pending_approval', 'approved')
         and p_kind not in ('outreach_message', 'follow_up_message')) then
    raise exception 'application_closed' using errcode = 'ZA409';
  end if;
  if p_generated_by not in ('ai', 'user') or v_body = '' then
    raise exception 'invalid_document' using errcode = 'ZA422';
  end if;
  if p_generated_by = 'ai' and (p_usage_id is null or not exists (
    select 1 from public.ai_usage_events e
    where e.id = p_usage_id and e.user_id = auth.uid() and e.application_id = p_application_id
      and e.feature = 'application_document'
  ) or exists (
    select 1 from public.application_documents d where d.usage_id = p_usage_id
  )) then
    -- An AI draft must come from this member's own, unused AI call for this application.
    raise exception 'invalid_document' using errcode = 'ZA422';
  end if;
  if p_generated_by = 'user' and p_usage_id is not null then
    raise exception 'invalid_document' using errcode = 'ZA422';
  end if;
  select coalesce(max(d.version), 0) + 1 into v_version
  from public.application_documents d
  where d.application_id = p_application_id and d.kind = p_kind;
  begin
    insert into public.application_documents (
      workspace_id, application_id, kind, version, content, body, content_sha256,
      generated_by, provider, model, usage_id, grounding, grounding_status, created_by
    ) values (
      v_app.workspace_id, p_application_id, p_kind, v_version, p_content, v_body,
      encode(sha256(convert_to(v_body, 'UTF8')), 'hex'),
      p_generated_by,
      case when p_generated_by = 'ai' then p_provider end,
      case when p_generated_by = 'ai' then p_model end,
      p_usage_id, coalesce(p_grounding, '{}'::jsonb), p_grounding_status, auth.uid()
    ) returning id into v_id;
  exception when check_violation or not_null_violation or invalid_text_representation then
    raise exception 'invalid_document' using errcode = 'ZA422';
  end;

  -- Approvals cover exact content: a new version of a document they include voids them.
  v_closed := private.close_open_approvals(v_app, 'superseded', 'document_changed', array[p_kind]);
  if v_closed > 0 and v_app.stage in ('pending_approval', 'approved')
     and not exists (
       select 1 from public.approvals p
       where p.application_id = p_application_id
         and (p.status = 'pending' or (p.status = 'approved' and p.execution_status = 'not_started'))
     ) then
    update public.applications a set
      stage = 'draft', stage_changed_by = auth.uid(), stage_changed_at = now()
    where a.id = p_application_id;
  end if;
  perform private.add_application_event(v_app, 'application.document_saved',
    jsonb_build_object('documentId', v_id, 'kind', p_kind, 'version', v_version,
      'generatedBy', p_generated_by, 'groundingStatus', p_grounding_status,
      'supersededApprovals', v_closed));
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Follow-ups
-- ---------------------------------------------------------------------------

-- Member: schedule a follow-up email (the latest follow-up draft) to a person on a date. It is
-- an approval like any other: it waits for a person unless Autopilot covers it, and it is
-- sent at the scheduled time (or as soon as it is approved, if that is later).
create or replace function private.schedule_follow_up(
  p_application_id uuid,
  p_recipient text,
  p_scheduled_for timestamptz,
  p_note text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_app public.applications := private.lock_application(p_application_id);
  v_recipient text := lower(nullif(btrim(coalesce(p_recipient, '')), ''));
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_id uuid;
  v_approval_id uuid;
begin
  if v_recipient is null or not private.is_email_address(v_recipient)
     or p_scheduled_for is null
     or p_scheduled_for < now() - interval '5 minutes'
     or p_scheduled_for > now() + interval '180 days'
     or (v_note is not null and char_length(v_note) > 1000) then
    raise exception 'invalid_follow_up' using errcode = 'ZA422';
  end if;
  if v_app.stage in ('hired', 'not_selected', 'withdrawn') then
    raise exception 'application_closed' using errcode = 'ZA409';
  end if;
  insert into public.follow_ups (
    workspace_id, campaign_id, application_id, recipient, scheduled_for, note, created_by
  ) values (
    v_app.workspace_id, v_app.campaign_id, v_app.id, v_recipient, p_scheduled_for, v_note, auth.uid()
  ) returning id into v_id;
  v_approval_id := private.request_application_approval(p_application_id, 'send_followup', v_recipient);
  update public.follow_ups f set approval_id = v_approval_id where f.id = v_id;
  perform private.add_application_event(v_app, 'follow_up.scheduled',
    jsonb_build_object('followUpId', v_id, 'approvalId', v_approval_id,
      'recipient', v_recipient, 'scheduledFor', p_scheduled_for));
  return v_id;
end;
$$;

-- Member: cancel a scheduled follow-up (cancels its approval; the same rules as cancelling an
-- approval apply: members cancel their own, owners and admins any). Not once it is sending.
create or replace function private.cancel_follow_up(p_follow_up_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_follow public.follow_ups;
  v_app public.applications;
  v_approval public.approvals;
begin
  select * into v_follow from public.follow_ups f where f.id = p_follow_up_id;
  if not found or not private.is_workspace_member(v_follow.workspace_id) then
    raise exception 'follow_up_not_found' using errcode = 'ZA404';
  end if;
  v_app := private.lock_application(v_follow.application_id, true);
  select * into v_follow from public.follow_ups f where f.id = p_follow_up_id for update;
  if v_follow.cancelled_at is not null then
    raise exception 'follow_up_closed' using errcode = 'ZA409';
  end if;
  select * into v_approval from public.approvals p where p.id = v_follow.approval_id;
  if found then
    if v_approval.status = 'approved' and v_approval.execution_status = 'in_progress' then
      raise exception 'follow_up_sending' using errcode = 'ZA409';
    end if;
    if v_approval.status = 'pending'
       or (v_approval.status = 'approved' and v_approval.execution_status = 'not_started') then
      perform private.cancel_approval(v_approval.id);
    elsif v_approval.status = 'approved' then
      -- Already sent, failed or skipped: nothing left to cancel.
      raise exception 'follow_up_closed' using errcode = 'ZA409';
    end if;
  end if;
  update public.follow_ups f set cancelled_at = now(), cancelled_by = auth.uid() where f.id = v_follow.id;
  perform private.add_application_event(v_app, 'follow_up.cancelled',
    jsonb_build_object('followUpId', v_follow.id, 'approvalId', v_follow.approval_id));
end;
$$;

-- ---------------------------------------------------------------------------
-- The Follow-up specialist's capability now exists (scheduling through the API); the
-- agent's own follow-up runner is not part of this release, so it stays unavailable there.
-- ---------------------------------------------------------------------------

revoke execute on all functions in schema private from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function private.begin_integration_oauth(uuid, text, text, text) to authenticated;
    grant execute on function private.disconnect_integration(uuid, text, text) to authenticated;
    grant execute on function private.schedule_follow_up(uuid, text, timestamptz, text) to authenticated;
    grant execute on function private.cancel_follow_up(uuid) to authenticated;
    -- Re-created above; keep the M9 grants.
    grant execute on function private.request_application_approval(uuid, text, text) to authenticated;
    grant execute on function private.begin_application_ai_call(uuid, text, text) to authenticated;
    grant execute on function private.save_application_document(
      uuid, text, jsonb, text, text, text, text, uuid, jsonb, text) to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;
