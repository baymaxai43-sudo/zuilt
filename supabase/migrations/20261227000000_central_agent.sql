-- M6 — Central agent and context intelligence.
--
-- Tables (all with RLS, NO direct write grants; every write goes through the
-- role-checked private.* functions below, as in M2–M5):
--   agent_conversations   one chat with the central ZUILT assistant. Belongs to the
--                         workspace and optionally to ONE campaign (campaign chats only
--                         see that campaign's context). Private to the member who
--                         started it (owner_id).
--   agent_messages        the persisted conversation: user messages, assistant replies
--                         (generated_by = 'ai', with provider/model) and notices written
--                         by rules or the system (generated_by = 'rules' | 'system').
--   agent_clarifications  questions the assistant asked because information was missing
--                         or contradictory (spec §6.1), and where the answer was saved:
--                         campaign context, campaign CV selection, or the professional
--                         identity — never across scopes. Visible to workspace members
--                         (the answers live in shared campaign/profile records anyway);
--                         answered only by the conversation's owner.
--   ai_usage_events       one row per AI-backed agent turn (provider, model, tokens,
--                         outcome). Also the ledger for rate limiting; kept when a
--                         conversation is deleted so deleting chats never resets limits.
--
-- Also:
--   campaign_context  + evidence, agent_message_id   (agent suggestions keep the quote
--                     from the user's own message that supports them)
--   professional_facts source 'agent'                (unverified suggestions taken from
--                     a workspace conversation; they join the profile review queue)
--
-- Rate limits (per user per workspace; enforced in private.begin_ai_call):
--   6 AI turns per minute, 100 per 24 hours; 500 per workspace per 24 hours;
--   one AI turn in progress per conversation.
--
-- New error reasons: ZA404 conversation_not_found / clarification_not_found
--   ZA409 clarification_closed / agent_busy / context_not_unverified
--   ZA422 invalid_conversation / invalid_message / invalid_clarification /
--         invalid_answer / invalid_proposal
--   ZA429 rate_limited / workspace_rate_limited
--   (workspace_not_found, campaign_not_found, campaign_archived, limit_reached,
--    cv_not_found, cv_not_ready reused)

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.agent_conversations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  -- null = a workspace conversation (professional identity scope).
  campaign_id uuid,
  owner_id uuid not null references public.users (id) on delete cascade,
  title text check (title is null or (char_length(title) between 1 and 120 and title = btrim(title))),
  message_count integer not null default 0 check (message_count >= 0),
  last_message_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  foreign key (campaign_id, workspace_id)
    references public.campaigns (id, workspace_id) on delete cascade
);
create index agent_conversations_owner_idx
  on public.agent_conversations (workspace_id, owner_id, last_message_at desc nulls last);
create index agent_conversations_campaign_idx
  on public.agent_conversations (campaign_id) where campaign_id is not null;

create table public.ai_usage_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  user_id uuid references public.users (id) on delete set null,
  conversation_id uuid references public.agent_conversations (id) on delete set null,
  feature text not null check (feature in ('agent_turn')),
  provider text not null check (provider ~ '^[a-z0-9_-]{1,40}$'),
  model text not null check (char_length(model) between 1 and 100),
  status text not null default 'started' check (status in ('started', 'succeeded', 'failed')),
  failure_reason text check (failure_reason is null or failure_reason ~ '^[a-z_]{1,64}$'),
  ai_calls integer not null default 0 check (ai_calls between 0 and 20),
  input_tokens integer check (input_tokens is null or input_tokens >= 0),
  output_tokens integer check (output_tokens is null or output_tokens >= 0),
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  constraint ai_usage_events_finished check ((status = 'started') = (finished_at is null))
);
create index ai_usage_events_user_idx
  on public.ai_usage_events (user_id, workspace_id, created_at desc);
create index ai_usage_events_workspace_idx on public.ai_usage_events (workspace_id, created_at desc);
create index ai_usage_events_conversation_idx
  on public.ai_usage_events (conversation_id, status) where conversation_id is not null;

create table public.agent_messages (
  id uuid primary key default gen_random_uuid(),
  -- Insertion order (several messages can be written in one transaction).
  seq bigint generated always as identity,
  workspace_id uuid not null,
  conversation_id uuid not null,
  -- The conversation's owner (denormalised for RLS).
  owner_id uuid not null references public.users (id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  kind text not null check (kind in ('text', 'reply', 'notice')),
  content text not null
    check (char_length(content) between 1 and 8000 and content = btrim(content)),
  -- Structured detail for the UI: assessment, references, clarification and
  -- suggestion ids, tool names used. Never secrets, never provider payloads.
  payload jsonb not null default '{}'::jsonb
    check (jsonb_typeof(payload) = 'object' and pg_column_size(payload) <= 32768),
  generated_by text not null check (generated_by in ('user', 'ai', 'rules', 'system')),
  provider text check (provider is null or provider ~ '^[a-z0-9_-]{1,40}$'),
  model text check (model is null or char_length(model) between 1 and 100),
  usage_id uuid references public.ai_usage_events (id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (conversation_id, workspace_id)
    references public.agent_conversations (id, workspace_id) on delete cascade,
  constraint agent_messages_user_kind check ((role = 'user') = (kind = 'text')),
  constraint agent_messages_user_author check ((role = 'user') = (generated_by = 'user')),
  constraint agent_messages_reply_is_ai check ((kind = 'reply') = (generated_by = 'ai')),
  constraint agent_messages_ai_model check (
    (generated_by = 'ai') = (provider is not null and model is not null)
  )
);
create index agent_messages_conversation_idx on public.agent_messages (conversation_id, seq);

create table public.agent_clarifications (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  -- Kept (set null) when the conversation is deleted, so an answered question is still
  -- remembered for its scope.
  conversation_id uuid,
  -- The scope: the conversation's campaign, or null for the professional identity.
  campaign_id uuid,
  asked_in_message_id uuid references public.agent_messages (id) on delete set null,
  key text not null check (key ~ '^[a-z][a-z0-9_]{0,59}$'),
  label text not null check (char_length(label) between 1 and 80 and label = btrim(label)),
  question text not null
    check (char_length(question) between 1 and 400 and question = btrim(question)),
  reason text check (reason is null or char_length(reason) between 1 and 400),
  answer_type text not null check (answer_type in ('text', 'choice')),
  options jsonb not null default '[]'::jsonb
    check (jsonb_typeof(options) = 'array' and jsonb_array_length(options) <= 20),
  save_target text not null check (save_target in ('campaign_context', 'campaign_cv', 'profile_fact')),
  save_kind text not null,
  blocking boolean not null default false,
  generated_by text not null check (generated_by in ('rules', 'ai')),
  status text not null default 'open' check (status in ('open', 'answered', 'dismissed')),
  answer text check (answer is null or char_length(answer) between 1 and 2000),
  answered_by uuid references public.users (id) on delete set null,
  answered_at timestamptz,
  saved_context_id uuid references public.campaign_context (id) on delete set null,
  saved_fact_id uuid references public.professional_facts (id) on delete set null,
  saved_cv_id uuid references public.cvs (id) on delete set null,
  -- clock_timestamp: questions added in one transaction keep their order.
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default now(),
  foreign key (conversation_id, workspace_id)
    references public.agent_conversations (id, workspace_id) on delete set null (conversation_id),
  foreign key (campaign_id, workspace_id)
    references public.campaigns (id, workspace_id) on delete cascade,
  -- Answers are saved only within the conversation's own scope.
  constraint agent_clarifications_scope check (
    (campaign_id is null) = (save_target = 'profile_fact')
  ),
  constraint agent_clarifications_kind check (
    (save_target = 'campaign_context' and save_kind in ('note', 'preference', 'constraint'))
    or (save_target = 'campaign_cv' and save_kind = 'cv' and answer_type = 'choice')
    or (save_target = 'profile_fact' and save_kind in ('name', 'headline', 'career_preference'))
  ),
  constraint agent_clarifications_choice check (
    (answer_type = 'choice') = (jsonb_array_length(options) > 0)
  ),
  constraint agent_clarifications_answered check (
    (status = 'answered') = (answer is not null and answered_at is not null)
  )
);
create unique index agent_clarifications_open_key_idx
  on public.agent_clarifications (conversation_id, key) where status = 'open';
create index agent_clarifications_scope_idx
  on public.agent_clarifications (workspace_id, campaign_id, key, status);
create index agent_clarifications_conversation_idx
  on public.agent_clarifications (conversation_id, created_at);

-- Agent suggestions on campaign context keep their supporting quote and message.
alter table public.campaign_context
  add column evidence text check (evidence is null or char_length(evidence) between 1 and 1000),
  add column agent_message_id uuid references public.agent_messages (id) on delete set null;
alter table public.campaign_context add constraint campaign_context_agent_evidence
  check (source = 'agent' or (evidence is null and agent_message_id is null));

-- Profile suggestions from a workspace conversation.
alter table public.professional_facts drop constraint professional_facts_source_check;
alter table public.professional_facts add constraint professional_facts_source_check
  check (source in ('user', 'cv', 'portfolio', 'agent'));
alter table public.professional_facts add constraint professional_facts_agent_ref check (
  source <> 'agent' or (source_cv_version_id is null and source_portfolio_source_id is null)
);

create trigger agent_conversations_set_updated_at before update on public.agent_conversations
  for each row execute function private.set_updated_at();
create trigger agent_clarifications_set_updated_at before update on public.agent_clarifications
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- Internal helpers
-- ---------------------------------------------------------------------------

-- Lock a conversation for a change. Only its owner (still a workspace member) may act
-- on it; everyone else gets ZA404. With p_for_write, a conversation about an archived
-- campaign is read-only (ZA409 campaign_archived).
create or replace function private.lock_agent_conversation(
  p_conversation_id uuid,
  p_for_write boolean default true
)
returns public.agent_conversations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.agent_conversations;
begin
  select * into v_row from public.agent_conversations c where c.id = p_conversation_id for update;
  if not found or auth.uid() is null or v_row.owner_id is distinct from auth.uid()
     or not private.is_workspace_member(v_row.workspace_id) then
    raise exception 'conversation_not_found' using errcode = 'ZA404';
  end if;
  if p_for_write and v_row.campaign_id is not null and exists (
    select 1 from public.campaigns c where c.id = v_row.campaign_id and c.status = 'archived'
  ) then
    raise exception 'campaign_archived' using errcode = 'ZA409';
  end if;
  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- Conversations
-- ---------------------------------------------------------------------------

create or replace function private.create_agent_conversation(
  p_workspace_id uuid,
  p_campaign_id uuid,
  p_title text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if auth.uid() is null or not private.is_workspace_member(p_workspace_id) then
    raise exception 'workspace_not_found' using errcode = 'ZA404';
  end if;
  perform private.require_workspace_role(p_workspace_id);
  if p_campaign_id is not null then
    if not exists (
      select 1 from public.campaigns c where c.id = p_campaign_id and c.workspace_id = p_workspace_id
    ) then
      raise exception 'campaign_not_found' using errcode = 'ZA404';
    end if;
    perform private.lock_campaign(p_campaign_id); -- archived campaigns: ZA409
  end if;
  if (select count(*) from public.agent_conversations c
      where c.workspace_id = p_workspace_id and c.owner_id = auth.uid()) >= 200 then
    raise exception 'limit_reached' using errcode = 'ZA409';
  end if;
  begin
    insert into public.agent_conversations (workspace_id, campaign_id, owner_id, title)
    values (p_workspace_id, p_campaign_id, auth.uid(), p_title)
    returning id into v_id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_conversation' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(p_workspace_id, 'agent.conversation_created',
    'agent_conversation', v_id::text, jsonb_build_object('campaignId', p_campaign_id));
  return v_id;
end;
$$;

create or replace function private.rename_agent_conversation(p_conversation_id uuid, p_title text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.agent_conversations := private.lock_agent_conversation(p_conversation_id, false);
begin
  if p_title is null then
    raise exception 'invalid_conversation' using errcode = 'ZA422';
  end if;
  begin
    update public.agent_conversations c set title = p_title where c.id = p_conversation_id;
  exception when check_violation then
    raise exception 'invalid_conversation' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(v_row.workspace_id, 'agent.conversation_renamed',
    'agent_conversation', p_conversation_id::text, '{}'::jsonb);
end;
$$;

-- Deletes the conversation and its messages. Answered clarifications stay (without the
-- conversation) so their scope keeps knowing the question was answered; open ones go.
create or replace function private.delete_agent_conversation(p_conversation_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.agent_conversations := private.lock_agent_conversation(p_conversation_id, false);
begin
  delete from public.agent_clarifications q
  where q.conversation_id = p_conversation_id and q.status <> 'answered';
  delete from public.agent_conversations c where c.id = p_conversation_id;
  perform private.write_audit_log(v_row.workspace_id, 'agent.conversation_deleted',
    'agent_conversation', p_conversation_id::text,
    jsonb_build_object('campaignId', v_row.campaign_id, 'messages', v_row.message_count));
end;
$$;

-- ---------------------------------------------------------------------------
-- Messages
-- ---------------------------------------------------------------------------

create or replace function private.append_agent_message(
  p_conversation_id uuid,
  p_role text,
  p_kind text,
  p_content text,
  p_payload jsonb,
  p_generated_by text,
  p_provider text,
  p_model text,
  p_usage_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  -- New user messages are refused on archived campaigns; notices may still be written.
  v_row public.agent_conversations := private.lock_agent_conversation(p_conversation_id, p_role = 'user');
  v_id uuid;
  v_title text;
begin
  if v_row.message_count >= 2000 then
    raise exception 'limit_reached' using errcode = 'ZA409';
  end if;
  if p_usage_id is not null and not exists (
    select 1 from public.ai_usage_events e
    where e.id = p_usage_id and e.user_id = auth.uid() and e.conversation_id = p_conversation_id
  ) then
    raise exception 'invalid_message' using errcode = 'ZA422';
  end if;
  begin
    insert into public.agent_messages (
      workspace_id, conversation_id, owner_id, role, kind, content, payload, generated_by,
      provider, model, usage_id
    ) values (
      v_row.workspace_id, p_conversation_id, v_row.owner_id, p_role, p_kind, p_content,
      coalesce(p_payload, '{}'::jsonb), p_generated_by, p_provider, p_model, p_usage_id
    ) returning id into v_id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_message' using errcode = 'ZA422';
  end;
  if v_row.title is null and p_role = 'user' then
    v_title := btrim(left(regexp_replace(p_content, '\s+', ' ', 'g'), 80));
  end if;
  update public.agent_conversations c set
    message_count = c.message_count + 1,
    last_message_at = now(),
    title = coalesce(c.title, nullif(v_title, ''))
  where c.id = p_conversation_id;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- AI usage and rate limiting
-- ---------------------------------------------------------------------------

create or replace function private.begin_ai_call(
  p_conversation_id uuid,
  p_provider text,
  p_model text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.agent_conversations := private.lock_agent_conversation(p_conversation_id, true);
  v_id uuid;
begin
  -- Serialise this user's checks so parallel requests cannot all pass the count.
  perform pg_advisory_xact_lock(hashtextextended('zuilt.ai.' || auth.uid()::text, 0));
  if exists (
    select 1 from public.ai_usage_events e
    where e.conversation_id = p_conversation_id and e.status = 'started'
      and e.created_at > now() - interval '2 minutes'
  ) then
    raise exception 'agent_busy' using errcode = 'ZA409';
  end if;
  if (select count(*) from public.ai_usage_events e
      where e.user_id = auth.uid() and e.workspace_id = v_row.workspace_id
        and e.created_at > now() - interval '1 minute') >= 6
     or (select count(*) from public.ai_usage_events e
         where e.user_id = auth.uid() and e.workspace_id = v_row.workspace_id
           and e.created_at > now() - interval '24 hours') >= 100 then
    raise exception 'rate_limited' using errcode = 'ZA429';
  end if;
  if (select count(*) from public.ai_usage_events e
      where e.workspace_id = v_row.workspace_id
        and e.created_at > now() - interval '24 hours') >= 500 then
    raise exception 'workspace_rate_limited' using errcode = 'ZA429';
  end if;
  begin
    insert into public.ai_usage_events (workspace_id, user_id, conversation_id, feature, provider, model)
    values (v_row.workspace_id, auth.uid(), p_conversation_id, 'agent_turn', p_provider, p_model)
    returning id into v_id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_message' using errcode = 'ZA422';
  end;
  return v_id;
end;
$$;

create or replace function private.finish_ai_call(
  p_usage_id uuid,
  p_status text,
  p_failure_reason text,
  p_ai_calls integer,
  p_input_tokens integer,
  p_output_tokens integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status not in ('succeeded', 'failed') then
    raise exception 'invalid_message' using errcode = 'ZA422';
  end if;
  begin
    update public.ai_usage_events e set
      status = p_status,
      failure_reason = case when p_status = 'failed' then coalesce(p_failure_reason, 'internal_error') end,
      ai_calls = coalesce(p_ai_calls, 0),
      input_tokens = p_input_tokens,
      output_tokens = p_output_tokens,
      finished_at = now()
    where e.id = p_usage_id and e.user_id = auth.uid() and e.status = 'started';
  exception when check_violation then
    raise exception 'invalid_message' using errcode = 'ZA422';
  end;
end;
$$;

-- ---------------------------------------------------------------------------
-- Clarifications
-- ---------------------------------------------------------------------------

-- Adds questions to a conversation. A question is skipped when the same key is already
-- open in this conversation, was dismissed in this conversation, or was answered in
-- this scope and its saved record still exists (CV questions excepted: whether a
-- campaign has a CV is read from the campaign itself). Returns the new question ids.
create or replace function private.add_agent_clarifications(
  p_conversation_id uuid,
  p_message_id uuid,
  p_items jsonb
)
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.agent_conversations := private.lock_agent_conversation(p_conversation_id, true);
  v_item jsonb;
  v_key text;
  v_id uuid;
  v_ids uuid[] := '{}';
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 6 then
    raise exception 'invalid_clarification' using errcode = 'ZA422';
  end if;
  if p_message_id is not null and not exists (
    select 1 from public.agent_messages m
    where m.id = p_message_id and m.conversation_id = p_conversation_id and m.role = 'assistant'
  ) then
    raise exception 'invalid_clarification' using errcode = 'ZA422';
  end if;
  for v_item in select * from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_item) <> 'object' then
      raise exception 'invalid_clarification' using errcode = 'ZA422';
    end if;
    v_key := v_item ->> 'key';
    if exists (
      select 1 from public.agent_clarifications q
      where q.key = v_key and (
        (q.conversation_id = p_conversation_id and q.status in ('open', 'dismissed'))
        or (q.status = 'answered' and q.save_target <> 'campaign_cv'
            and q.workspace_id = v_row.workspace_id
            and q.campaign_id is not distinct from v_row.campaign_id
            and (q.saved_context_id is not null or q.saved_fact_id is not null
                 or q.saved_cv_id is not null))
      )
    ) then
      continue;
    end if;
    begin
      insert into public.agent_clarifications (
        workspace_id, conversation_id, campaign_id, asked_in_message_id, key, label, question,
        reason, answer_type, options, save_target, save_kind, blocking, generated_by
      ) values (
        v_row.workspace_id, p_conversation_id, v_row.campaign_id, p_message_id, v_key,
        v_item ->> 'label', v_item ->> 'question', nullif(v_item ->> 'reason', ''),
        coalesce(v_item ->> 'answerType', 'text'), coalesce(v_item -> 'options', '[]'::jsonb),
        v_item ->> 'saveTarget', v_item ->> 'saveKind',
        coalesce((v_item ->> 'blocking')::boolean, false), v_item ->> 'generatedBy'
      ) returning id into v_id;
    exception when check_violation or not_null_violation or invalid_text_representation then
      raise exception 'invalid_clarification' using errcode = 'ZA422';
    end;
    v_ids := v_ids || v_id;
  end loop;
  return v_ids;
end;
$$;

-- Answers a question and saves the answer at the question's scope, as information the
-- user provided:
--   campaign_context  a campaign context record "<label>: <answer>"
--   campaign_cv       adds the chosen CV to the campaign and makes it primary
--   profile_fact      a user-provided professional identity fact
-- Returns { target, recordId }.
create or replace function private.answer_agent_clarification(p_clarification_id uuid, p_answer text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_q public.agent_clarifications;
  v_campaign public.campaigns;
  v_answer text := btrim(coalesce(p_answer, ''));
  v_raw text := btrim(coalesce(p_answer, ''));
  v_record uuid;
  v_cv uuid;
  v_identity uuid;
  v_value jsonb;
  v_max integer;
begin
  select * into v_q from public.agent_clarifications q where q.id = p_clarification_id for update;
  if not found or not private.is_workspace_member(v_q.workspace_id)
     or v_q.conversation_id is null then
    raise exception 'clarification_not_found' using errcode = 'ZA404';
  end if;
  begin
    perform private.lock_agent_conversation(v_q.conversation_id, true);
  exception when sqlstate 'ZA404' then
    raise exception 'clarification_not_found' using errcode = 'ZA404';
  end;
  if v_q.status <> 'open' then
    raise exception 'clarification_closed' using errcode = 'ZA409';
  end if;
  if char_length(v_answer) < 1 or char_length(v_answer) > 2000 or v_answer ~ '[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]' then
    raise exception 'invalid_answer' using errcode = 'ZA422';
  end if;
  if v_q.answer_type = 'choice' and not exists (
    select 1 from jsonb_array_elements(v_q.options) o where o ->> 'value' = v_answer
  ) then
    raise exception 'invalid_answer' using errcode = 'ZA422';
  end if;

  if v_q.save_target = 'campaign_context' then
    v_campaign := private.lock_campaign(v_q.campaign_id);
    if (select count(*) from public.campaign_context x where x.campaign_id = v_q.campaign_id) >= 200 then
      raise exception 'limit_reached' using errcode = 'ZA409';
    end if;
    insert into public.campaign_context (
      workspace_id, campaign_id, kind, body, source, verification_status, created_by, updated_by
    ) values (
      v_q.workspace_id, v_q.campaign_id, v_q.save_kind, v_q.label || ': ' || v_answer, 'user',
      'user_provided', auth.uid(), auth.uid()
    ) returning id into v_record;
    perform private.write_audit_log(v_q.workspace_id, 'campaign.context_added', 'campaign_context',
      v_record::text, jsonb_build_object('campaignId', v_q.campaign_id, 'kind', v_q.save_kind,
        'via', 'agent_clarification'));
    update public.agent_clarifications q set saved_context_id = v_record where q.id = v_q.id;

  elsif v_q.save_target = 'campaign_cv' then
    begin
      v_cv := v_answer::uuid;
    exception when invalid_text_representation then
      raise exception 'invalid_answer' using errcode = 'ZA422';
    end;
    perform private.set_campaign_cvs(
      v_q.campaign_id,
      array(select distinct x from unnest(
        array(select c.cv_id from public.campaign_cvs c where c.campaign_id = v_q.campaign_id)
        || v_cv) as x),
      v_cv
    );
    v_record := v_cv;
    update public.agent_clarifications q set saved_cv_id = v_cv where q.id = v_q.id;

  else -- profile_fact
    v_max := case v_q.save_kind when 'name' then 200 when 'headline' then 300 else 1000 end;
    if char_length(v_answer) > v_max then
      raise exception 'invalid_answer' using errcode = 'ZA422';
    end if;
    -- AI-written questions are open-ended, so their label is kept with the answer.
    if v_q.save_kind = 'career_preference' and v_q.generated_by = 'ai' then
      v_answer := left(v_q.label || ': ' || v_answer, 1000);
    end if;
    v_value := case v_q.save_kind when 'name' then jsonb_build_object('fullName', v_answer)
                                 else jsonb_build_object('text', v_answer) end;
    perform private.require_workspace_role(v_q.workspace_id);
    if (select count(*) from public.professional_facts f where f.workspace_id = v_q.workspace_id) >= 1000 then
      raise exception 'limit_reached' using errcode = 'ZA409';
    end if;
    v_identity := private.ensure_professional_identity(v_q.workspace_id);
    insert into public.professional_facts (
      workspace_id, identity_id, category, value, source, scope, verification_status, created_by
    ) values (
      v_q.workspace_id, v_identity, v_q.save_kind, v_value, 'user', 'professional_identity',
      'user_provided', auth.uid()
    ) returning id into v_record;
    perform private.write_audit_log(v_q.workspace_id, 'profile.fact_added', 'professional_fact',
      v_record::text, jsonb_build_object('category', v_q.save_kind, 'via', 'agent_clarification'));
    update public.agent_clarifications q set saved_fact_id = v_record where q.id = v_q.id;
  end if;

  update public.agent_clarifications q set
    status = 'answered', answer = v_raw, answered_by = auth.uid(), answered_at = now()
  where q.id = v_q.id;
  perform private.write_audit_log(v_q.workspace_id, 'agent.clarification_answered',
    'agent_clarification', v_q.id::text,
    jsonb_build_object('key', v_q.key, 'target', v_q.save_target, 'campaignId', v_q.campaign_id));
  return jsonb_build_object('target', v_q.save_target, 'recordId', v_record);
end;
$$;

create or replace function private.dismiss_agent_clarification(p_clarification_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_q public.agent_clarifications;
begin
  select * into v_q from public.agent_clarifications q where q.id = p_clarification_id for update;
  if not found or not private.is_workspace_member(v_q.workspace_id)
     or v_q.conversation_id is null then
    raise exception 'clarification_not_found' using errcode = 'ZA404';
  end if;
  begin
    perform private.lock_agent_conversation(v_q.conversation_id, false);
  exception when sqlstate 'ZA404' then
    raise exception 'clarification_not_found' using errcode = 'ZA404';
  end;
  if v_q.status <> 'open' then
    raise exception 'clarification_closed' using errcode = 'ZA409';
  end if;
  update public.agent_clarifications q set status = 'dismissed' where q.id = v_q.id;
  perform private.write_audit_log(v_q.workspace_id, 'agent.clarification_dismissed',
    'agent_clarification', v_q.id::text, jsonb_build_object('key', v_q.key));
end;
$$;

-- ---------------------------------------------------------------------------
-- Suggestions inferred by the AI from the user's own words (always unverified)
-- ---------------------------------------------------------------------------

-- Campaign conversations: campaign_context rows (source 'agent', ai_inferred_unverified).
-- Workspace conversations: career_preference facts (source 'agent',
-- ai_extracted_unverified) that wait in the profile review queue. Items whose
-- statement already exists in the scope are skipped. Records the new ids in the
-- reply's payload (proposalIds) and returns them.
create or replace function private.add_agent_proposals(
  p_conversation_id uuid,
  p_message_id uuid,
  p_items jsonb
)
returns uuid[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.agent_conversations := private.lock_agent_conversation(p_conversation_id, true);
  v_item jsonb;
  v_statement text;
  v_identity uuid;
  v_id uuid;
  v_ids uuid[] := '{}';
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 5 then
    raise exception 'invalid_proposal' using errcode = 'ZA422';
  end if;
  if not exists (
    select 1 from public.agent_messages m
    where m.id = p_message_id and m.conversation_id = p_conversation_id and m.generated_by = 'ai'
  ) then
    raise exception 'invalid_proposal' using errcode = 'ZA422';
  end if;
  if v_row.campaign_id is not null then
    perform private.lock_campaign(v_row.campaign_id);
  else
    v_identity := private.ensure_professional_identity(v_row.workspace_id);
  end if;
  for v_item in select * from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_item) <> 'object' or jsonb_typeof(v_item -> 'confidence') <> 'number'
       or char_length(coalesce(v_item ->> 'statement', '')) > 500
       or coalesce(v_item ->> 'evidence', '') = '' then
      raise exception 'invalid_proposal' using errcode = 'ZA422';
    end if;
    v_statement := v_item ->> 'statement';
    begin
      if v_row.campaign_id is not null then
        if exists (select 1 from public.campaign_context x
                   where x.campaign_id = v_row.campaign_id and lower(x.body) = lower(v_statement)) then
          continue;
        end if;
        if (select count(*) from public.campaign_context x where x.campaign_id = v_row.campaign_id) >= 200 then
          raise exception 'limit_reached' using errcode = 'ZA409';
        end if;
        insert into public.campaign_context (
          workspace_id, campaign_id, kind, body, source, verification_status, confidence,
          evidence, agent_message_id, created_by, updated_by
        ) values (
          v_row.workspace_id, v_row.campaign_id, v_item ->> 'kind', v_statement, 'agent',
          'ai_inferred_unverified', (v_item ->> 'confidence')::numeric(3, 2),
          v_item ->> 'evidence', p_message_id, auth.uid(), auth.uid()
        ) returning id into v_id;
        perform private.write_audit_log(v_row.workspace_id, 'campaign.context_suggested',
          'campaign_context', v_id::text,
          jsonb_build_object('campaignId', v_row.campaign_id, 'kind', v_item ->> 'kind'));
      else
        if exists (select 1 from public.professional_facts f
                   where f.identity_id = v_identity and f.scope <> 'campaign'
                     and f.category = 'career_preference'
                     and lower(f.value ->> 'text') = lower(v_statement)) then
          continue;
        end if;
        if (select count(*) from public.professional_facts f
            where f.workspace_id = v_row.workspace_id) >= 1000 then
          raise exception 'limit_reached' using errcode = 'ZA409';
        end if;
        insert into public.professional_facts (
          workspace_id, identity_id, category, value, source, source_label, scope,
          verification_status, confidence, evidence, created_by
        ) values (
          v_row.workspace_id, v_identity, 'career_preference',
          jsonb_build_object('text', v_statement), 'agent', 'Conversation with the assistant',
          'professional_identity', 'ai_extracted_unverified',
          (v_item ->> 'confidence')::numeric(3, 2), left(v_item ->> 'evidence', 1000), auth.uid()
        ) returning id into v_id;
        perform private.write_audit_log(v_row.workspace_id, 'profile.fact_suggested',
          'professional_fact', v_id::text, jsonb_build_object('category', 'career_preference'));
      end if;
    exception when check_violation or not_null_violation or invalid_text_representation
                   or numeric_value_out_of_range then
      raise exception 'invalid_proposal' using errcode = 'ZA422';
    end;
    v_ids := v_ids || v_id;
  end loop;
  -- The reply lists what it suggested, so the conversation can show each suggestion.
  update public.agent_messages m
  set payload = jsonb_set(m.payload, '{proposalIds}', to_jsonb(v_ids))
  where m.id = p_message_id;
  return v_ids;
end;
$$;

-- A person confirms an assistant suggestion on campaign context without changing it.
create or replace function private.confirm_campaign_context(p_entry_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_entry public.campaign_context;
begin
  select * into v_entry from public.campaign_context x where x.id = p_entry_id for update;
  if not found or not private.is_workspace_member(v_entry.workspace_id) then
    raise exception 'campaign_context_not_found' using errcode = 'ZA404';
  end if;
  perform private.lock_campaign(v_entry.campaign_id);
  if v_entry.verification_status <> 'ai_inferred_unverified' then
    raise exception 'context_not_unverified' using errcode = 'ZA409';
  end if;
  update public.campaign_context x
  set verification_status = 'user_verified', updated_by = auth.uid()
  where x.id = p_entry_id;
  perform private.write_audit_log(v_entry.workspace_id, 'campaign.context_confirmed',
    'campaign_context', p_entry_id::text, jsonb_build_object('campaignId', v_entry.campaign_id));
end;
$$;

-- ---------------------------------------------------------------------------
-- RLS (read-only; every write goes through the functions above)
-- ---------------------------------------------------------------------------

alter table public.agent_conversations enable row level security;
alter table public.agent_messages enable row level security;
alter table public.agent_clarifications enable row level security;
alter table public.ai_usage_events enable row level security;

create policy agent_conversations_select_owner on public.agent_conversations
  for select to authenticated
  using (owner_id = (select auth.uid()) and private.is_workspace_member(workspace_id));
create policy agent_messages_select_owner on public.agent_messages
  for select to authenticated
  using (owner_id = (select auth.uid()) and private.is_workspace_member(workspace_id));
create policy agent_clarifications_select_member on public.agent_clarifications
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy ai_usage_events_select_own on public.ai_usage_events
  for select to authenticated
  using (user_id = (select auth.uid()) and private.is_workspace_member(workspace_id));

do $$
declare
  t text;
begin
  foreach t in array array['agent_conversations', 'agent_messages', 'agent_clarifications',
                           'ai_usage_events']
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
      private.create_agent_conversation(uuid, uuid, text),
      private.rename_agent_conversation(uuid, text),
      private.delete_agent_conversation(uuid),
      private.append_agent_message(uuid, text, text, text, jsonb, text, text, text, uuid),
      private.begin_ai_call(uuid, text, text),
      private.finish_ai_call(uuid, text, text, integer, integer, integer),
      private.add_agent_clarifications(uuid, uuid, jsonb),
      private.answer_agent_clarification(uuid, text),
      private.dismiss_agent_clarification(uuid),
      private.add_agent_proposals(uuid, uuid, jsonb),
      private.confirm_campaign_context(uuid)
    to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;
