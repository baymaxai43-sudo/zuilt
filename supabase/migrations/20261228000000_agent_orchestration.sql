-- M7 — auditable central-agent orchestration plans and specialist progress.
-- Durable queue execution is intentionally deferred to M10; these records describe
-- routing and progress, never pretend that unavailable integrations ran.

create table public.agent_executions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  conversation_id uuid not null,
  campaign_id uuid,
  requested_by uuid not null references public.users(id) on delete cascade,
  objective text not null check (char_length(objective) between 1 and 4000),
  status text not null default 'completed' check (status in ('queued','running','waiting_user','completed','failed','cancelled')),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  foreign key (conversation_id, workspace_id)
    references public.agent_conversations(id, workspace_id) on delete cascade,
  foreign key (campaign_id, workspace_id)
    references public.campaigns(id, workspace_id) on delete cascade,
  check ((status = 'completed') = (completed_at is not null)),
  unique (id, workspace_id)
);
create index agent_executions_workspace_created_idx
  on public.agent_executions(workspace_id, created_at desc);
create index agent_executions_conversation_idx
  on public.agent_executions(conversation_id, created_at desc);

create table public.agent_execution_steps (
  id uuid primary key default gen_random_uuid(),
  execution_id uuid not null,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  specialist text not null check (specialist in ('context','discovery','research','portfolio','cv_intelligence','matching','application','communication','follow_up')),
  status text not null check (status in ('selected','completed','unavailable','failed')),
  summary text not null check (char_length(summary) between 1 and 500),
  created_at timestamptz not null default now(),
  foreign key (execution_id, workspace_id)
    references public.agent_executions(id, workspace_id) on delete cascade,
  unique (execution_id, specialist)
);
create index agent_execution_steps_execution_idx on public.agent_execution_steps(execution_id, created_at);

alter table public.agent_executions enable row level security;
alter table public.agent_execution_steps enable row level security;
create policy agent_executions_select_owner on public.agent_executions
  for select to authenticated using (requested_by = (select auth.uid()) and private.is_workspace_member(workspace_id));
create policy agent_execution_steps_select_owner on public.agent_execution_steps
  for select to authenticated using (
    exists (select 1 from public.agent_executions e where e.id = execution_id and e.requested_by = (select auth.uid()))
    and private.is_workspace_member(workspace_id)
  );
revoke all on public.agent_executions, public.agent_execution_steps from public;
revoke all on public.agent_executions, public.agent_execution_steps from anon;
revoke all on public.agent_execution_steps, public.agent_executions from authenticated;
grant select on public.agent_executions, public.agent_execution_steps to authenticated;

create or replace function private.record_agent_execution(
  p_conversation_id uuid, p_objective text, p_steps jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_conversation public.agent_conversations := private.lock_agent_conversation(p_conversation_id, true);
  v_id uuid;
  v_count integer;
begin
  if p_objective is null or char_length(btrim(p_objective)) not between 1 and 4000
     or jsonb_typeof(p_steps) <> 'array' or jsonb_array_length(p_steps) not between 1 and 9 then
    raise exception 'invalid_execution' using errcode = 'ZA422';
  end if;
  v_count := jsonb_array_length(p_steps);
  if exists (
    select 1 from jsonb_to_recordset(p_steps) as x(specialist text, status text, summary text)
    where x.specialist not in ('context','discovery','research','portfolio','cv_intelligence','matching','application','communication','follow_up')
       or x.status not in ('selected','completed','unavailable','failed')
       or x.summary is null or char_length(x.summary) not between 1 and 500
  ) or (select count(distinct x.specialist) from jsonb_to_recordset(p_steps)
        as x(specialist text, status text, summary text)) <> v_count then
    raise exception 'invalid_execution' using errcode = 'ZA422';
  end if;
  insert into public.agent_executions(workspace_id, conversation_id, campaign_id, requested_by,
    objective, status, completed_at)
  values (v_conversation.workspace_id, v_conversation.id, v_conversation.campaign_id,
    auth.uid(), btrim(p_objective), 'completed', now()) returning id into v_id;
  insert into public.agent_execution_steps(execution_id, workspace_id, specialist, status, summary)
  select v_id, v_conversation.workspace_id, x.specialist, x.status, x.summary
  from jsonb_to_recordset(p_steps) as x(specialist text, status text, summary text);
  perform private.write_audit_log(v_conversation.workspace_id, 'agent.execution_planned',
    'agent_execution', v_id::text,
    jsonb_build_object('conversationId', v_conversation.id, 'stepCount', v_count));
  return v_id;
exception when check_violation or not_null_violation or invalid_text_representation then
  raise exception 'invalid_execution' using errcode = 'ZA422';
end;
$$;

revoke execute on all functions in schema private from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function private.record_agent_execution(uuid, text, jsonb) to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end $$;
