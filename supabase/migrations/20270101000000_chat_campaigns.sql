-- One-flow upgrade, phase 3 — Campaign = chat.
--
-- A chat holds at most one campaign. When the member says what they want in a chat, the
-- assistant creates that chat's campaign behind the scenes and links it to the chat; later
-- tweaks in the same chat update it, and "start / pause / resume" run on it. A new search is
-- a new chat. There is no campaigns page any more.
--
-- Changes:
--   link_agent_conversation_campaign(conversation, campaign)   (authenticated)
--       links a chat that has no campaign yet to a campaign of the same workspace that no
--       other chat holds. Owner of the chat only; audited ('agent_conversation.campaign_linked').
--   propose_agent_action   re-created: the chat-campaign tools (create_campaign in a chat
--       without a campaign; update_campaign, run_campaign, set_campaign_status on the chat's
--       own campaign) run at once — they only change the member's own search settings — and are
--       recorded with authorization 'autopilot' and audited as 'agent.action_chat_campaign'.
--       Everything else is unchanged (Ask first unless the campaign's Autopilot covers it).
--       The context boundary now lets campaign-less actions (forget a memory) run in a
--       campaign chat; a second campaign in one chat is refused (conversation_has_campaign).
--
-- New error reasons: ZA409 conversation_has_campaign, campaign_already_linked.

create or replace function private.link_agent_conversation_campaign(
  p_conversation_id uuid,
  p_campaign_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_conv public.agent_conversations := private.lock_agent_conversation(p_conversation_id, true);
  v_campaign public.campaigns;
begin
  if v_conv.campaign_id is not null then
    if v_conv.campaign_id = p_campaign_id then
      return;
    end if;
    raise exception 'conversation_has_campaign' using errcode = 'ZA409';
  end if;
  v_campaign := private.lock_campaign(p_campaign_id);
  if v_campaign.workspace_id <> v_conv.workspace_id then
    raise exception 'campaign_not_found' using errcode = 'ZA404';
  end if;
  if v_campaign.status = 'archived' then
    raise exception 'campaign_archived' using errcode = 'ZA409';
  end if;
  if exists (select 1 from public.agent_conversations c
             where c.campaign_id = p_campaign_id and c.id <> p_conversation_id) then
    raise exception 'campaign_already_linked' using errcode = 'ZA409';
  end if;
  update public.agent_conversations c set campaign_id = p_campaign_id
  where c.id = p_conversation_id;
  perform private.write_audit_log(v_conv.workspace_id, 'agent_conversation.campaign_linked',
    'agent_conversation', p_conversation_id::text,
    jsonb_build_object('campaignId', p_campaign_id));
end;
$$;

-- The chat's own campaign settings change without a confirm card (still audited).
create or replace function private.agent_action_chat_campaign(
  p_tool text,
  p_conv public.agent_conversations,
  p_campaign_id uuid
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select (p_tool = 'create_campaign' and p_conv.campaign_id is null and p_campaign_id is null)
      or (p_tool in ('update_campaign', 'run_campaign', 'set_campaign_status')
          and p_conv.campaign_id is not null and p_campaign_id = p_conv.campaign_id);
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
    grant execute on function private.link_agent_conversation_campaign(uuid, uuid) to authenticated;
    grant execute on function private.propose_agent_action(uuid, text, jsonb, text, uuid, uuid) to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;
