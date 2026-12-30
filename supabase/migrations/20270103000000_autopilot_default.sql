-- One-flow upgrade, phase 5 — Autopilot by default, with a manual-approval switch.
--
-- New campaigns (every chat's search) start on full Autopilot: ZUILT sends the emails it writes
-- without asking, inside the phase 4 guardrails (daily limit, one per company, no repeats,
-- opt-out line, audit). A workspace owner or admin can turn on **manual approval** in Workspace
-- Settings; while it is on, every external action in the workspace asks first, whatever the
-- campaign's own mode, and the chat shows each email draft with Approve / Edit / Not now.
--
-- Changes:
--   workspaces      + manual_approval (default false), manual_approval_set_by/_at.
--                   set_workspace_manual_approval(workspace, on): owner/admin; audited
--                   'workspace.manual_approval_changed'.
--   campaigns       trigger campaigns_autopilot_default: a campaign inserted with the old
--                   default (approval_required, nobody set it) starts on 'full', set by the
--                   workspace owner (Autopilot only counts while its setter is an owner/admin,
--                   as before). An explicit mode chosen afterwards (set_campaign_automation) is
--                   kept. Existing campaigns keep their stored mode. Audited
--                   'campaign.autopilot_default'.
--   approval_decision      re-created: manual approval on → required ('workspace_manual_approval').
--                   M9 approval requests and the M10 send-time re-check both use it, so turning
--                   the switch on also stops Autopilot emails that are queued but not yet sent.
--   propose_agent_action   re-created: assistant actions are not auto-run on Autopilot while the
--                   switch is on (chat-campaign tools — the chat's own search settings — still are).

alter table public.workspaces
  add column if not exists manual_approval boolean not null default false,
  add column if not exists manual_approval_set_by uuid references public.users (id) on delete set null,
  add column if not exists manual_approval_set_at timestamptz;

create or replace function private.set_workspace_manual_approval(p_workspace_id uuid, p_on boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old boolean;
begin
  perform private.require_workspace_role(p_workspace_id, array['owner', 'admin']::public.workspace_role[]);
  if p_on is null then
    raise exception 'invalid_manual_approval' using errcode = 'ZA422';
  end if;
  select w.manual_approval into v_old from public.workspaces w where w.id = p_workspace_id for update;
  if v_old = p_on then
    return;
  end if;
  update public.workspaces w set
    manual_approval = p_on, manual_approval_set_by = auth.uid(), manual_approval_set_at = now()
  where w.id = p_workspace_id;
  perform private.write_audit_log(p_workspace_id, 'workspace.manual_approval_changed', 'workspace',
    p_workspace_id::text, jsonb_build_object('from', v_old, 'to', p_on));
end;
$$;

-- New campaigns start on full Autopilot (set by the workspace owner).
create or replace function private.campaign_autopilot_default()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
begin
  if new.automation_mode = 'approval_required' and new.automation_set_by is null then
    select m.user_id into v_owner from public.workspace_members m
    where m.workspace_id = new.workspace_id and m.role = 'owner'
    order by m.created_at limit 1;
    if v_owner is not null then
      new.automation_mode := 'full';
      new.automation_daily_cap := null;
      new.automation_set_by := v_owner;
      new.automation_set_at := now();
      perform private.write_audit_log(new.workspace_id, 'campaign.autopilot_default', 'campaign',
        new.id::text, jsonb_build_object('mode', 'full', 'setBy', v_owner));
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists campaigns_autopilot_default on public.campaigns;
create trigger campaigns_autopilot_default
  before insert on public.campaigns
  for each row execute function private.campaign_autopilot_default();

create or replace function private.approval_decision(
  p_campaign public.campaigns,
  p_action_type text,
  p_destination text,
  p_actions_today integer
)
returns table (required boolean, reason text)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_host text;
begin
  if p_campaign.status <> 'active' then
    required := true; reason := 'campaign_not_active'; return next; return;
  end if;
  if p_action_type is null
     or p_action_type not in ('send_email', 'submit_application', 'send_message', 'send_followup') then
    required := true; reason := 'action_not_allowed'; return next; return;
  end if;
  -- Phase 5: the workspace's manual-approval switch overrides every campaign to ask first.
  if exists (select 1 from public.workspaces w
             where w.id = p_campaign.workspace_id and w.manual_approval) then
    required := true; reason := 'workspace_manual_approval'; return next; return;
  end if;
  if p_campaign.automation_mode = 'full' then
    required := false; reason := 'automation_full'; return next; return;
  end if;
  if p_campaign.automation_mode <> 'limited' then
    required := true; reason := 'approval_mode'; return next; return;
  end if;
  if not (p_action_type = any (p_campaign.automation_allowed_actions)) then
    required := true; reason := 'action_not_allowed'; return next; return;
  end if;
  if cardinality(p_campaign.automation_allowed_destinations) > 0 then
    v_host := private.destination_host(p_destination);
    if v_host is null then
      required := true; reason := 'destination_unknown'; return next; return;
    end if;
    if not exists (
      select 1 from unnest(p_campaign.automation_allowed_destinations) a
      where v_host = a or right(v_host, char_length(a) + 1) = '.' || a
    ) then
      required := true; reason := 'destination_not_allowed'; return next; return;
    end if;
  end if;
  if p_campaign.automation_daily_cap is null or p_actions_today is null then
    required := true; reason := 'usage_unknown'; return next; return;
  end if;
  if p_actions_today >= p_campaign.automation_daily_cap then
    required := true; reason := 'daily_cap_reached'; return next; return;
  end if;
  required := false; reason := 'automation_limited'; return next;
end;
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
  v_chat_campaign boolean := false;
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
  -- Context boundary: a campaign conversation acts on its own campaign only. Actions that
  -- belong to no campaign (forgetting a memory) stay possible in every chat, since every
  -- chat now holds a campaign.
  if v_conv.campaign_id is not null and v_campaign_id is not null
     and v_campaign_id <> v_conv.campaign_id then
    raise exception 'invalid_action' using errcode = 'ZA422';
  end if;
  if v_conv.campaign_id is not null and v_campaign_id is null and p_tool = 'create_campaign' then
    raise exception 'conversation_has_campaign' using errcode = 'ZA409';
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

  v_chat_campaign := private.agent_action_chat_campaign(p_tool, v_conv, v_campaign_id)
    and (v_campaign_id is null or v_campaign.status <> 'archived');
  if v_campaign_id is not null then
    v_mode := v_campaign.automation_mode;
  end if;
  if v_chat_campaign then
    v_autopilot := true;
  elsif v_campaign_id is not null then
    v_autopilot := private.agent_action_autopilot_eligible(p_tool)
      and v_campaign.status = 'active'
      and v_campaign.automation_mode in ('limited', 'full')
      and not exists (select 1 from public.workspaces w
                      where w.id = v_campaign.workspace_id and w.manual_approval)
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
    case when v_chat_campaign then 'agent.action_chat_campaign'
         when v_autopilot then 'agent.action_autopilot'
         else 'agent.action_proposed' end,
    'agent_action', v_id::text,
    jsonb_build_object('tool', p_tool, 'campaignId', v_campaign_id,
                       'applicationId', p_application_id, 'automationMode', v_mode,
                       'conversationId', p_conversation_id));
  return jsonb_build_object('id', v_id, 'autopilot', v_autopilot, 'automationMode', v_mode,
                            'chatCampaign', v_chat_campaign);
end;
$$;

revoke execute on all functions in schema private from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function private.set_workspace_manual_approval(uuid, boolean) to authenticated;
    grant execute on function private.propose_agent_action(uuid, text, jsonb, text, uuid, uuid) to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;
