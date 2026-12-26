-- M7 — Agent orchestration: specialist plans, a Postgres-backed job queue, background
-- specialist execution and member-private Activity.
--
-- Tables (all with RLS, NO direct write grants; every write goes through the private.*
-- functions below, as in M2–M6):
--   background_jobs        durable Postgres queue (spec §13, owner decision "Postgres
--                          queue, no Redis"). Claimed by the worker with FOR UPDATE SKIP
--                          LOCKED, leased (lease_token + locked_until) so a crashed worker's
--                          job is picked up again, retried with backoff up to max_attempts,
--                          idempotency key per job. Never readable by API roles.
--   agent_executions       one orchestration run: the central assistant's plan for one
--                          user request (objective), its scope (conversation / campaign) and
--                          overall status. Private to the member who asked (requested_by).
--   agent_execution_steps  one specialist selected for that run: queued → running →
--                          completed | failed, or unavailable when the specialist's
--                          capability arrives in a later milestone. Holds the specialist's
--                          short summary and structured output (never internal reasoning).
--
-- Functions:
--   record_agent_execution(conversation, objective, specialists[])   authenticated
--       the conversation owner's turn records the plan; the database decides which
--       specialists are runnable in this version and queues one job per runnable step.
--   claim_background_jobs / complete_background_job / fail_background_job /
--   record_agent_step_result                                          worker only
--       (service_role / the database owner the worker connects as; never authenticated).
--
-- New error reasons: ZA422 invalid_execution. (conversation_not_found, campaign_archived
-- reused from M6.)

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.background_jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  type text not null check (type in ('agent.specialist')),
  payload jsonb not null default '{}'::jsonb
    check (jsonb_typeof(payload) = 'object' and pg_column_size(payload) <= 8192),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 3 check (max_attempts between 1 and 10),
  run_after timestamptz not null default now(),
  locked_by text check (locked_by is null or char_length(locked_by) between 1 and 120),
  locked_until timestamptz,
  lease_token uuid,
  last_error text check (last_error is null or last_error ~ '^[a-z0-9_]{1,64}$'),
  idempotency_key text not null unique check (char_length(idempotency_key) between 1 and 200),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint background_jobs_lease check (
    (status = 'running') = (lease_token is not null and locked_until is not null)
  ),
  constraint background_jobs_finished check (
    (status in ('succeeded', 'failed', 'cancelled')) = (finished_at is not null)
  )
);
create index background_jobs_runnable_idx
  on public.background_jobs (run_after) where status = 'queued';
create index background_jobs_leased_idx
  on public.background_jobs (locked_until) where status = 'running';
create index background_jobs_workspace_idx on public.background_jobs (workspace_id, created_at desc);

create table public.agent_executions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  conversation_id uuid not null,
  campaign_id uuid,
  requested_by uuid not null references public.users (id) on delete cascade,
  objective text not null
    check (char_length(objective) between 1 and 4000 and objective = btrim(objective)),
  status text not null default 'queued' check (
    status in ('queued', 'running', 'completed', 'partially_completed', 'failed', 'cancelled')
  ),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  foreign key (conversation_id, workspace_id)
    references public.agent_conversations (id, workspace_id) on delete cascade,
  foreign key (campaign_id, workspace_id)
    references public.campaigns (id, workspace_id) on delete cascade,
  constraint agent_executions_terminal check (
    (status in ('completed', 'partially_completed', 'failed', 'cancelled')) = (completed_at is not null)
  )
);
create index agent_executions_requester_idx
  on public.agent_executions (workspace_id, requested_by, created_at desc);
create index agent_executions_conversation_idx
  on public.agent_executions (conversation_id, created_at desc);

create table public.agent_execution_steps (
  id uuid primary key default gen_random_uuid(),
  execution_id uuid not null,
  workspace_id uuid not null,
  -- The execution's requester (denormalised for RLS, like agent_messages.owner_id).
  requested_by uuid not null references public.users (id) on delete cascade,
  position smallint not null check (position between 0 and 8),
  specialist text not null check (specialist in (
    'context', 'discovery', 'research', 'portfolio', 'cv_intelligence', 'matching',
    'application', 'communication', 'follow_up'
  )),
  status text not null check (
    status in ('queued', 'running', 'completed', 'unavailable', 'failed', 'cancelled')
  ),
  summary text not null check (char_length(summary) between 1 and 500),
  output jsonb not null default '{}'::jsonb
    check (jsonb_typeof(output) = 'object' and pg_column_size(output) <= 16384),
  error_reason text check (error_reason is null or error_reason ~ '^[a-z0-9_]{1,64}$'),
  job_id uuid references public.background_jobs (id) on delete set null,
  attempts integer not null default 0 check (attempts >= 0),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now(),
  foreign key (execution_id, workspace_id)
    references public.agent_executions (id, workspace_id) on delete cascade,
  unique (execution_id, specialist),
  unique (execution_id, position),
  constraint agent_execution_steps_failure check ((status = 'failed') = (error_reason is not null)),
  constraint agent_execution_steps_finished check (
    (status in ('completed', 'failed', 'cancelled')) = (finished_at is not null)
  )
);
create index agent_execution_steps_execution_idx
  on public.agent_execution_steps (execution_id, position);
create index agent_execution_steps_job_idx
  on public.agent_execution_steps (job_id) where job_id is not null;

create trigger background_jobs_set_updated_at before update on public.background_jobs
  for each row execute function private.set_updated_at();
create trigger agent_executions_set_updated_at before update on public.agent_executions
  for each row execute function private.set_updated_at();
create trigger agent_execution_steps_set_updated_at before update on public.agent_execution_steps
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- RLS and grants: Activity is private to the member who asked; the queue is not
-- readable by API roles at all.
-- ---------------------------------------------------------------------------

alter table public.background_jobs enable row level security;
alter table public.agent_executions enable row level security;
alter table public.agent_execution_steps enable row level security;

create policy agent_executions_select_requester on public.agent_executions
  for select to authenticated
  using (requested_by = (select auth.uid()) and private.is_workspace_member(workspace_id));
create policy agent_execution_steps_select_requester on public.agent_execution_steps
  for select to authenticated
  using (requested_by = (select auth.uid()) and private.is_workspace_member(workspace_id));

do $$
declare
  t text;
begin
  foreach t in array array['background_jobs', 'agent_executions', 'agent_execution_steps'] loop
    execute format('revoke all on table public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on table public.%I from anon', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('revoke all on table public.%I from authenticated', t);
      if t <> 'background_jobs' then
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
-- Specialist registry (the database's copy of what may run in this version)
-- ---------------------------------------------------------------------------

-- Specialists whose capability exists in this version and run in the background.
-- Others are recorded as 'unavailable' with the milestone that brings them; nothing is
-- queued or pretended for them.
create or replace function private.agent_specialist_runnable(p_specialist text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_specialist in ('context', 'cv_intelligence', 'portfolio');
$$;

create or replace function private.agent_specialist_unavailable_copy(p_specialist text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case p_specialist
    when 'discovery' then 'Opportunity discovery is not available yet; it arrives with the opportunity discovery release.'
    when 'research' then 'Company research is not available yet; it arrives with the opportunity discovery release.'
    when 'matching' then 'Opportunity matching is not available yet; it arrives with the opportunity discovery release.'
    when 'application' then 'Application preparation is not available yet; it arrives with the applications and approvals release.'
    when 'communication' then 'Drafting messages is not available yet; it arrives with the applications and approvals release.'
    when 'follow_up' then 'Follow-up tracking is not available yet; it arrives with the integrations release.'
    else 'This specialist is not available yet.'
  end;
$$;

-- ---------------------------------------------------------------------------
-- Recording a plan (called in the conversation owner's turn)
-- ---------------------------------------------------------------------------

create or replace function private.record_agent_execution(
  p_conversation_id uuid,
  p_objective text,
  p_specialists text[]
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_conversation public.agent_conversations := private.lock_agent_conversation(p_conversation_id, true);
  v_id uuid;
  v_count integer := coalesce(cardinality(p_specialists), 0);
  v_runnable integer;
  v_step_id uuid;
  v_job_id uuid;
  v_name text;
  v_pos integer := 0;
begin
  if p_objective is null or char_length(btrim(p_objective)) not between 1 and 4000
     or v_count not between 1 and 9
     or (select count(distinct s) from unnest(p_specialists) s) <> v_count
     or exists (select 1 from unnest(p_specialists) s where s is null or s not in (
       'context', 'discovery', 'research', 'portfolio', 'cv_intelligence', 'matching',
       'application', 'communication', 'follow_up'))
     or not ('context' = any (p_specialists)) then
    raise exception 'invalid_execution' using errcode = 'ZA422';
  end if;

  select count(*) into v_runnable from unnest(p_specialists) s where private.agent_specialist_runnable(s);

  insert into public.agent_executions (
    workspace_id, conversation_id, campaign_id, requested_by, objective, status, completed_at
  ) values (
    v_conversation.workspace_id, v_conversation.id, v_conversation.campaign_id, auth.uid(),
    btrim(p_objective),
    case when v_runnable = 0 then 'completed' else 'queued' end,
    case when v_runnable = 0 then now() end
  ) returning id into v_id;

  foreach v_name in array p_specialists loop
    if private.agent_specialist_runnable(v_name) then
      insert into public.agent_execution_steps (
        execution_id, workspace_id, requested_by, position, specialist, status, summary
      ) values (
        v_id, v_conversation.workspace_id, auth.uid(), v_pos, v_name, 'queued',
        'Waiting for the background worker.'
      ) returning id into v_step_id;
      insert into public.background_jobs (workspace_id, type, payload, idempotency_key)
      values (
        v_conversation.workspace_id, 'agent.specialist',
        jsonb_build_object('stepId', v_step_id, 'executionId', v_id),
        'agent.specialist:' || v_step_id::text
      ) returning id into v_job_id;
      update public.agent_execution_steps s set job_id = v_job_id where s.id = v_step_id;
    else
      insert into public.agent_execution_steps (
        execution_id, workspace_id, requested_by, position, specialist, status, summary
      ) values (
        v_id, v_conversation.workspace_id, auth.uid(), v_pos, v_name, 'unavailable',
        private.agent_specialist_unavailable_copy(v_name)
      );
    end if;
    v_pos := v_pos + 1;
  end loop;

  perform private.write_audit_log(v_conversation.workspace_id, 'agent.execution_planned',
    'agent_execution', v_id::text,
    jsonb_build_object('conversationId', v_conversation.id, 'campaignId', v_conversation.campaign_id,
      'specialists', to_jsonb(p_specialists), 'queued', v_runnable));
  return v_id;
exception when check_violation or not_null_violation or invalid_text_representation then
  raise exception 'invalid_execution' using errcode = 'ZA422';
end;
$$;

-- ---------------------------------------------------------------------------
-- Execution status (internal)
-- ---------------------------------------------------------------------------

-- Recompute an execution's status from its steps. Terminal once no step is queued or
-- running: completed when every runnable step completed, failed when every runnable
-- step failed, partially_completed otherwise. One failed specialist never changes the
-- other steps.
create or replace function private.settle_agent_execution(p_execution_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_open integer;
  v_done integer;
  v_failed integer;
  v_cancelled integer;
  v_status text;
  v_row public.agent_executions;
begin
  select * into v_row from public.agent_executions e where e.id = p_execution_id for update;
  if not found or v_row.completed_at is not null then
    return;
  end if;
  select
    count(*) filter (where s.status in ('queued', 'running')),
    count(*) filter (where s.status = 'completed'),
    count(*) filter (where s.status = 'failed'),
    count(*) filter (where s.status = 'cancelled')
  into v_open, v_done, v_failed, v_cancelled
  from public.agent_execution_steps s where s.execution_id = p_execution_id;

  if v_open > 0 then
    if exists (select 1 from public.agent_execution_steps s
               where s.execution_id = p_execution_id and s.status <> 'queued' and s.status <> 'unavailable') then
      update public.agent_executions e set status = 'running', started_at = coalesce(e.started_at, now())
      where e.id = p_execution_id and e.status <> 'running';
    end if;
    return;
  end if;

  v_status := case
    when v_failed = 0 and v_cancelled = 0 then 'completed'
    when v_done = 0 and v_failed > 0 then 'failed'
    when v_done = 0 and v_failed = 0 then 'cancelled'
    else 'partially_completed'
  end;
  update public.agent_executions e set
    status = v_status, started_at = coalesce(e.started_at, now()), completed_at = now()
  where e.id = p_execution_id;
  perform private.write_audit_log(v_row.workspace_id, 'agent.execution_finished',
    'agent_execution', p_execution_id::text,
    jsonb_build_object('status', v_status, 'completed', v_done, 'failed', v_failed,
      'requestedBy', v_row.requested_by));
end;
$$;

-- Close a specialist step that its job could not finish (retries exhausted, lease
-- expired too often, cancelled). Internal.
create or replace function private.close_agent_step_for_job(
  p_job_id uuid,
  p_status text,
  p_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_step public.agent_execution_steps;
begin
  select * into v_step from public.agent_execution_steps s
  where s.job_id = p_job_id and s.status in ('queued', 'running') for update;
  if not found then
    return;
  end if;
  update public.agent_execution_steps s set
    status = p_status,
    error_reason = case when p_status = 'failed' then p_reason end,
    summary = case when p_status = 'failed'
      then 'This specialist could not finish. The rest of the work continued without it.'
      else 'Cancelled.' end,
    finished_at = now()
  where s.id = v_step.id;
  perform private.write_audit_log(v_step.workspace_id,
    case when p_status = 'failed' then 'agent.specialist_failed' else 'agent.specialist_cancelled' end,
    'agent_execution_step', v_step.id::text,
    jsonb_build_object('executionId', v_step.execution_id, 'specialist', v_step.specialist,
      'reason', p_reason, 'requestedBy', v_step.requested_by));
  perform private.settle_agent_execution(v_step.execution_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- Queue operations (worker only)
-- ---------------------------------------------------------------------------

create or replace function private.claim_background_jobs(
  p_worker text,
  p_limit integer,
  p_lease_seconds integer
)
returns table (
  id uuid,
  type text,
  payload jsonb,
  attempt integer,
  idempotency_key text,
  lease_token uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.background_jobs;
  v_limit integer := least(greatest(coalesce(p_limit, 1), 1), 50);
  v_lease interval := make_interval(secs => least(greatest(coalesce(p_lease_seconds, 60), 10), 3600));
begin
  if p_worker is null or char_length(p_worker) not between 1 and 120 then
    raise exception 'invalid_job' using errcode = 'ZA422';
  end if;

  -- Leases that expired on their last attempt: the job is given up, its step fails.
  for v_job in
    select * from public.background_jobs j
    where j.status = 'running' and j.locked_until < now() and j.attempts >= j.max_attempts
    for update skip locked
  loop
    update public.background_jobs j set
      status = 'failed', last_error = 'lease_expired', lease_token = null, locked_until = null,
      locked_by = null, finished_at = now()
    where j.id = v_job.id;
    if v_job.type = 'agent.specialist' then
      perform private.close_agent_step_for_job(v_job.id, 'failed', 'lease_expired');
    end if;
  end loop;

  for v_job in
    select * from public.background_jobs j
    where (j.status = 'queued' and j.run_after <= now())
       or (j.status = 'running' and j.locked_until < now() and j.attempts < j.max_attempts)
    order by j.run_after, j.created_at
    limit v_limit
    for update skip locked
  loop
    -- A specialist job whose step is gone (conversation deleted) has nothing to do.
    if v_job.type = 'agent.specialist' and not exists (
      select 1 from public.agent_execution_steps s
      where s.job_id = v_job.id and s.status in ('queued', 'running')
    ) then
      update public.background_jobs j set
        status = 'cancelled', last_error = 'target_gone', lease_token = null,
        locked_until = null, locked_by = null, finished_at = now()
      where j.id = v_job.id;
      continue;
    end if;

    update public.background_jobs j set
      status = 'running', attempts = j.attempts + 1, lease_token = gen_random_uuid(),
      locked_by = p_worker, locked_until = now() + v_lease, started_at = coalesce(j.started_at, now())
    where j.id = v_job.id
    returning * into v_job;

    if v_job.type = 'agent.specialist' then
      update public.agent_execution_steps s set
        status = 'running', attempts = v_job.attempts, started_at = coalesce(s.started_at, now()),
        summary = 'Working…'
      where s.job_id = v_job.id and s.status in ('queued', 'running');
      perform private.settle_agent_execution((v_job.payload ->> 'executionId')::uuid);
    end if;

    id := v_job.id;
    type := v_job.type;
    payload := v_job.payload;
    attempt := v_job.attempts;
    idempotency_key := v_job.idempotency_key;
    lease_token := v_job.lease_token;
    return next;
  end loop;
end;
$$;

-- Finish a job the worker handled. False when the lease is no longer this worker's
-- (it expired and the job was re-claimed): the caller must not assume success.
create or replace function private.complete_background_job(p_job_id uuid, p_lease_token uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.background_jobs j set
    status = 'succeeded', last_error = null, lease_token = null, locked_until = null,
    locked_by = null, finished_at = now()
  where j.id = p_job_id and j.status = 'running' and j.lease_token = p_lease_token;
  return found;
end;
$$;

-- A job failed: retry it after p_retry_seconds while attempts remain, otherwise give
-- it up (and fail its specialist step). Returns the job's new status, or null when the
-- lease was lost.
create or replace function private.fail_background_job(
  p_job_id uuid,
  p_lease_token uuid,
  p_reason text,
  p_retry_seconds integer
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.background_jobs;
  v_reason text := case when p_reason ~ '^[a-z0-9_]{1,64}$' then p_reason else 'job_failed' end;
begin
  select * into v_job from public.background_jobs j
  where j.id = p_job_id and j.status = 'running' and j.lease_token = p_lease_token for update;
  if not found then
    return null;
  end if;
  if v_job.attempts < v_job.max_attempts then
    update public.background_jobs j set
      status = 'queued', last_error = v_reason, lease_token = null, locked_until = null,
      locked_by = null,
      run_after = now() + make_interval(secs => least(greatest(coalesce(p_retry_seconds, 30), 1), 3600))
    where j.id = p_job_id;
    if v_job.type = 'agent.specialist' then
      update public.agent_execution_steps s set status = 'queued', summary = 'Retrying shortly.'
      where s.job_id = p_job_id and s.status = 'running';
    end if;
    return 'queued';
  end if;
  update public.background_jobs j set
    status = 'failed', last_error = v_reason, lease_token = null, locked_until = null,
    locked_by = null, finished_at = now()
  where j.id = p_job_id;
  if v_job.type = 'agent.specialist' then
    perform private.close_agent_step_for_job(p_job_id, 'failed', v_reason);
  end if;
  return 'failed';
end;
$$;

-- The specialist's result, written by the worker while it holds the job's lease. The
-- specialist itself read its inputs as the requesting member (RLS); only the worker can
-- write results, so members cannot forge specialist output.
create or replace function private.record_agent_step_result(
  p_job_id uuid,
  p_lease_token uuid,
  p_status text,
  p_summary text,
  p_output jsonb,
  p_error_reason text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_step public.agent_execution_steps;
begin
  if p_status not in ('completed', 'failed') then
    raise exception 'invalid_execution' using errcode = 'ZA422';
  end if;
  if not exists (
    select 1 from public.background_jobs j
    where j.id = p_job_id and j.status = 'running' and j.lease_token = p_lease_token
  ) then
    return false;
  end if;
  select * into v_step from public.agent_execution_steps s
  where s.job_id = p_job_id and s.status in ('queued', 'running') for update;
  if not found then
    return false;
  end if;
  begin
    update public.agent_execution_steps s set
      status = p_status,
      summary = btrim(p_summary),
      output = coalesce(p_output, '{}'::jsonb),
      error_reason = case when p_status = 'failed' then coalesce(p_error_reason, 'specialist_error') end,
      finished_at = now()
    where s.id = v_step.id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_execution' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(v_step.workspace_id,
    case when p_status = 'completed' then 'agent.specialist_completed' else 'agent.specialist_failed' end,
    'agent_execution_step', v_step.id::text,
    jsonb_build_object('executionId', v_step.execution_id, 'specialist', v_step.specialist,
      'reason', case when p_status = 'failed' then coalesce(p_error_reason, 'specialist_error') end,
      'requestedBy', v_step.requested_by));
  perform private.settle_agent_execution(v_step.execution_id);
  return true;
end;
$$;

revoke execute on all functions in schema private from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function private.record_agent_execution(uuid, text, text[]) to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;
