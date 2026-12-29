-- ZUILT personal-assistant agent: member memory, confirmable actions, thread summaries.
--
-- Builds on M6 (central agent), M7 (orchestration) and M9 (applications/approvals).
--
-- Tables (RLS on, the owning member SELECTs their own rows only, no direct writes):
--   agent_memories   — preferences and facts a member told the assistant to keep, per
--                      member per workspace. Shown in chat and in Settings; deletable.
--   agent_actions    — every data-changing step the assistant proposes. "Ask first" is
--                      the default: a proposal waits for the member to confirm it in
--                      chat. When the action belongs to a campaign on Autopilot (limited
--                      or full mode, set by an owner/admin who still holds that role) the
--                      database authorises it immediately. Either way it is audited.
--                      Sending anything outside ZUILT is never an agent action: it goes
--                      through M9 approvals (request_application_approval), which apply
--                      their own rules; M10 executes approved approvals.
--   agent_conversations gains summary + summary_through_seq (long-thread summaries).
--
-- Limits: 200 memories per member per workspace; 20 proposed actions per member per
-- hour and 100 per day per workspace; 10 open proposals per conversation; proposals
-- expire after 24 hours.
--
-- New error reasons: ZA404 memory_not_found / action_not_found
--   ZA409 action_closed / action_expired
--   ZA422 invalid_memory / invalid_action / invalid_summary
--   ZA429 action_rate_limited
--   (conversation_not_found, campaign_not_found, application_not_found, limit_reached reused)

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.agent_memories (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  user_id uuid not null references public.users (id) on delete cascade,
  kind text not null check (kind in ('preference', 'fact', 'goal', 'constraint')),
  body text not null check (char_length(body) between 1 and 500 and body = btrim(body)),
  -- The member's own words the memory rests on (chat memories only).
  evidence text check (evidence is null or char_length(evidence) between 1 and 1000),
  source text not null check (source in ('chat', 'settings')),
  conversation_id uuid references public.agent_conversations (id) on delete set null,
  created_at timestamptz not null default now(),
  constraint agent_memories_chat_evidence check ((source = 'chat') = (evidence is not null))
);
create index agent_memories_owner_idx
  on public.agent_memories (workspace_id, user_id, created_at desc);
create unique index agent_memories_unique_body
  on public.agent_memories (workspace_id, user_id, lower(body));

create table public.agent_actions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  conversation_id uuid not null,
  user_id uuid not null references public.users (id) on delete cascade,
  tool text not null check (tool ~ '^[a-z][a-z0-9_]{1,63}$'),
  args jsonb not null check (jsonb_typeof(args) = 'object' and pg_column_size(args) <= 16384),
  summary text not null check (char_length(summary) between 1 and 500),
  campaign_id uuid,
  application_id uuid,
  status text not null default 'proposed'
    check (status in ('proposed', 'confirmed', 'succeeded', 'failed', 'cancelled', 'expired')),
  authorization_kind text check (authorization_kind in ('user_confirmed', 'autopilot')),
  automation_mode text check (automation_mode in ('approval_required', 'limited', 'full')),
  result jsonb check (result is null or (jsonb_typeof(result) = 'object'
                                         and pg_column_size(result) <= 16384)),
  error_reason text check (error_reason is null or error_reason ~ '^[a-z_]{1,64}$'),
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  finished_at timestamptz,
  foreign key (conversation_id, workspace_id)
    references public.agent_conversations (id, workspace_id) on delete cascade,
  foreign key (campaign_id) references public.campaigns (id) on delete set null,
  foreign key (application_id) references public.applications (id) on delete set null,
  constraint agent_actions_authorized check (
    (status in ('confirmed', 'succeeded', 'failed')) = (authorization_kind is not null)),
  constraint agent_actions_finished check (
    (status in ('succeeded', 'failed')) = (finished_at is not null))
);
create index agent_actions_conversation_idx on public.agent_actions (conversation_id, created_at);
create index agent_actions_rate_idx on public.agent_actions (user_id, workspace_id, created_at desc);

alter table public.agent_conversations
  add column summary text check (summary is null or char_length(summary) between 1 and 4000),
  add column summary_through_seq bigint;

-- ---------------------------------------------------------------------------
-- Memory
-- ---------------------------------------------------------------------------

create or replace function private.add_agent_memory(
  p_workspace_id uuid,
  p_kind text,
  p_body text,
  p_evidence text,
  p_conversation_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_body text := btrim(regexp_replace(coalesce(p_body, ''), '\s+', ' ', 'g'));
  v_id uuid;
begin
  if not private.is_workspace_member(p_workspace_id) then
    raise exception 'workspace_not_found' using errcode = 'ZA404';
  end if;
  if p_conversation_id is not null and not exists (
    select 1 from public.agent_conversations c
    where c.id = p_conversation_id and c.owner_id = v_uid and c.workspace_id = p_workspace_id
  ) then
    raise exception 'conversation_not_found' using errcode = 'ZA404';
  end if;
  -- Serialise this member's memory writes so the cap holds.
  perform pg_advisory_xact_lock(hashtextextended('zuilt.memory.' || v_uid::text, 0));
  select m.id into v_id from public.agent_memories m
  where m.workspace_id = p_workspace_id and m.user_id = v_uid and lower(m.body) = lower(v_body);
  if found then
    return v_id; -- already remembered
  end if;
  if (select count(*) from public.agent_memories m
      where m.workspace_id = p_workspace_id and m.user_id = v_uid) >= 200 then
    raise exception 'limit_reached' using errcode = 'ZA409';
  end if;
  begin
    insert into public.agent_memories (workspace_id, user_id, kind, body, evidence, source,
                                       conversation_id)
    values (p_workspace_id, v_uid, p_kind, v_body, nullif(btrim(coalesce(p_evidence, '')), ''),
            case when p_evidence is null then 'settings' else 'chat' end, p_conversation_id)
    returning id into v_id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_memory' using errcode = 'ZA422';
  end;
  -- The audit entry records that something was remembered, never what.
  perform private.write_audit_log(p_workspace_id, 'agent.memory_added', 'agent_memory',
    v_id::text, jsonb_build_object('kind', p_kind,
      'source', case when p_evidence is null then 'settings' else 'chat' end));
  return v_id;
end;
$$;

create or replace function private.delete_agent_memory(p_memory_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_row public.agent_memories;
begin
  delete from public.agent_memories m
  where m.id = p_memory_id and m.user_id = v_uid
    and private.is_workspace_member(m.workspace_id)
  returning * into v_row;
  if not found then
    raise exception 'memory_not_found' using errcode = 'ZA404';
  end if;
  perform private.write_audit_log(v_row.workspace_id, 'agent.memory_deleted', 'agent_memory',
    v_row.id::text, jsonb_build_object('kind', v_row.kind));
end;
$$;

create or replace function private.clear_agent_memories(p_workspace_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_count integer;
begin
  if not private.is_workspace_member(p_workspace_id) then
    raise exception 'workspace_not_found' using errcode = 'ZA404';
  end if;
  delete from public.agent_memories m
  where m.workspace_id = p_workspace_id and m.user_id = v_uid;
  get diagnostics v_count = row_count;
  perform private.write_audit_log(p_workspace_id, 'agent.memories_cleared', 'agent_memory',
    v_uid::text, jsonb_build_object('count', v_count));
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------------
-- Actions
-- ---------------------------------------------------------------------------

-- Tools the database lets Autopilot authorise: work inside ZUILT on one campaign's
-- applications. Campaign creation/edits, memory deletion and anything else always ask.
create or replace function private.agent_action_autopilot_eligible(p_tool text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_tool in ('start_application', 'draft_document', 'update_application',
                    'propose_follow_up', 'request_send_approval');
$$;

create or replace function private.propose_agent_action(
  p_conversation_id uuid,
  p_tool text,
  p_args jsonb,
  p_summary text,
  p_campaign_id uuid,
  p_application_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_conv public.agent_conversations := private.lock_agent_conversation(p_conversation_id, true);
  v_campaign public.campaigns;
  v_app_campaign uuid;
  v_campaign_id uuid := p_campaign_id;
  v_autopilot boolean := false;
  v_mode text;
  v_id uuid;
begin
  if p_application_id is not null then
    select a.campaign_id into v_app_campaign from public.applications a
    where a.id = p_application_id and a.workspace_id = v_conv.workspace_id;
    if not found then
      raise exception 'application_not_found' using errcode = 'ZA404';
    end if;
    if v_campaign_id is not null and v_campaign_id <> v_app_campaign then
      raise exception 'invalid_action' using errcode = 'ZA422';
    end if;
    v_campaign_id := v_app_campaign;
  end if;
  if v_campaign_id is not null then
    select * into v_campaign from public.campaigns c
    where c.id = v_campaign_id and c.workspace_id = v_conv.workspace_id;
    if not found then
      raise exception 'campaign_not_found' using errcode = 'ZA404';
    end if;
  end if;
  -- Context boundary: a campaign conversation acts on its own campaign only.
  if v_conv.campaign_id is not null and v_campaign_id is distinct from v_conv.campaign_id then
    raise exception 'invalid_action' using errcode = 'ZA422';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('zuilt.actions.' || auth.uid()::text, 0));
  if (select count(*) from public.agent_actions x
      where x.user_id = auth.uid() and x.workspace_id = v_conv.workspace_id
        and x.created_at > now() - interval '1 hour') >= 20
     or (select count(*) from public.agent_actions x
         where x.workspace_id = v_conv.workspace_id
           and x.created_at > now() - interval '24 hours') >= 100 then
    raise exception 'action_rate_limited' using errcode = 'ZA429';
  end if;
  if (select count(*) from public.agent_actions x
      where x.conversation_id = p_conversation_id and x.status = 'proposed'
        and x.created_at > now() - interval '24 hours') >= 10 then
    raise exception 'limit_reached' using errcode = 'ZA409';
  end if;

  if v_campaign_id is not null then
    v_mode := v_campaign.automation_mode;
    v_autopilot := private.agent_action_autopilot_eligible(p_tool)
      and v_campaign.status = 'active'
      and v_campaign.automation_mode in ('limited', 'full')
      and exists (
        select 1 from public.workspace_members m
        where m.workspace_id = v_campaign.workspace_id
          and m.user_id = v_campaign.automation_set_by
          and m.role in ('owner', 'admin'));
  end if;

  begin
    insert into public.agent_actions (
      workspace_id, conversation_id, user_id, tool, args, summary, campaign_id, application_id,
      status, authorization_kind, automation_mode, decided_at
    ) values (
      v_conv.workspace_id, p_conversation_id, auth.uid(), p_tool, coalesce(p_args, '{}'::jsonb),
      btrim(p_summary), v_campaign_id, p_application_id,
      case when v_autopilot then 'confirmed' else 'proposed' end,
      case when v_autopilot then 'autopilot' end, v_mode,
      case when v_autopilot then now() end
    ) returning id into v_id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_action' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(v_conv.workspace_id,
    case when v_autopilot then 'agent.action_autopilot' else 'agent.action_proposed' end,
    'agent_action', v_id::text,
    jsonb_build_object('tool', p_tool, 'campaignId', v_campaign_id,
                       'applicationId', p_application_id, 'automationMode', v_mode,
                       'conversationId', p_conversation_id));
  return jsonb_build_object('id', v_id, 'autopilot', v_autopilot, 'automationMode', v_mode);
end;
$$;

create or replace function private.lock_agent_action(p_action_id uuid)
returns public.agent_actions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.agent_actions;
begin
  select * into v_row from public.agent_actions x where x.id = p_action_id for update;
  if not found or auth.uid() is null or v_row.user_id is distinct from auth.uid()
     or not private.is_workspace_member(v_row.workspace_id) then
    raise exception 'action_not_found' using errcode = 'ZA404';
  end if;
  return v_row;
end;
$$;

-- Ask first: the member confirms a proposal. Only a proposal can be confirmed, once, so
-- a double click or a replayed request never runs an action twice.
create or replace function private.confirm_agent_action(p_action_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.agent_actions := private.lock_agent_action(p_action_id);
begin
  if v_row.status = 'proposed' and v_row.created_at < now() - interval '24 hours' then
    update public.agent_actions x set status = 'expired' where x.id = p_action_id;
    perform private.write_audit_log(v_row.workspace_id, 'agent.action_expired', 'agent_action',
      p_action_id::text, jsonb_build_object('tool', v_row.tool));
    -- Commit the expiry and tell the caller (raising would roll it back).
    return 'expired';
  end if;
  if v_row.status <> 'proposed' then
    raise exception 'action_closed' using errcode = 'ZA409';
  end if;
  update public.agent_actions x set
    status = 'confirmed', authorization_kind = 'user_confirmed', decided_at = now()
  where x.id = p_action_id;
  perform private.write_audit_log(v_row.workspace_id, 'agent.action_confirmed', 'agent_action',
    p_action_id::text, jsonb_build_object('tool', v_row.tool, 'campaignId', v_row.campaign_id,
                                          'applicationId', v_row.application_id));
  return 'confirmed';
end;
$$;

create or replace function private.cancel_agent_action(p_action_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.agent_actions := private.lock_agent_action(p_action_id);
begin
  if v_row.status <> 'proposed' then
    raise exception 'action_closed' using errcode = 'ZA409';
  end if;
  update public.agent_actions x set status = 'cancelled', decided_at = now()
  where x.id = p_action_id;
  perform private.write_audit_log(v_row.workspace_id, 'agent.action_cancelled', 'agent_action',
    p_action_id::text, jsonb_build_object('tool', v_row.tool));
end;
$$;

create or replace function private.finish_agent_action(
  p_action_id uuid,
  p_status text,
  p_result jsonb,
  p_error_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.agent_actions := private.lock_agent_action(p_action_id);
begin
  if v_row.status <> 'confirmed' or p_status not in ('succeeded', 'failed') then
    raise exception 'action_closed' using errcode = 'ZA409';
  end if;
  begin
    update public.agent_actions x set
      status = p_status, result = coalesce(p_result, '{}'::jsonb),
      error_reason = case when p_status = 'failed' then coalesce(p_error_reason, 'failed') end,
      finished_at = now()
    where x.id = p_action_id;
  exception when check_violation then
    raise exception 'invalid_action' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(v_row.workspace_id,
    case when p_status = 'succeeded' then 'agent.action_succeeded' else 'agent.action_failed' end,
    'agent_action', p_action_id::text,
    jsonb_build_object('tool', v_row.tool, 'authorization', v_row.authorization_kind,
                       'campaignId', v_row.campaign_id, 'applicationId', v_row.application_id,
                       'errorReason', case when p_status = 'failed' then p_error_reason end));
end;
$$;

-- ---------------------------------------------------------------------------
-- Thread summaries
-- ---------------------------------------------------------------------------

create or replace function private.set_agent_conversation_summary(
  p_conversation_id uuid,
  p_summary text,
  p_through_seq bigint
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.agent_conversations := private.lock_agent_conversation(p_conversation_id, false);
begin
  if p_through_seq is null or not exists (
    select 1 from public.agent_messages m
    where m.conversation_id = p_conversation_id and m.seq = p_through_seq
  ) then
    raise exception 'invalid_summary' using errcode = 'ZA422';
  end if;
  begin
    update public.agent_conversations c set
      summary = btrim(p_summary), summary_through_seq = p_through_seq
    where c.id = v_row.id;
  exception when check_violation then
    raise exception 'invalid_summary' using errcode = 'ZA422';
  end;
end;
$$;

-- ---------------------------------------------------------------------------
-- RLS and grants
-- ---------------------------------------------------------------------------

alter table public.agent_memories enable row level security;
alter table public.agent_actions enable row level security;

create policy agent_memories_select_own on public.agent_memories
  for select to authenticated
  using (user_id = (select auth.uid()) and private.is_workspace_member(workspace_id));
create policy agent_actions_select_own on public.agent_actions
  for select to authenticated
  using (user_id = (select auth.uid()) and private.is_workspace_member(workspace_id));

do $$
declare
  t text;
begin
  foreach t in array array['agent_memories', 'agent_actions']
  loop
    execute format('revoke all on table public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on table public.%I from anon', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('revoke all on table public.%I from authenticated', t);
      execute format('grant select on table public.%I to authenticated', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant all on table public.%I to service_role', t);
    end if;
  end loop;
end
$$;

revoke execute on all functions in schema private from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function
      private.add_agent_memory(uuid, text, text, text, uuid),
      private.delete_agent_memory(uuid),
      private.clear_agent_memories(uuid),
      private.propose_agent_action(uuid, text, jsonb, text, uuid, uuid),
      private.confirm_agent_action(uuid),
      private.cancel_agent_action(uuid),
      private.finish_agent_action(uuid, text, jsonb, text),
      private.set_agent_conversation_summary(uuid, text, bigint)
    to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;
