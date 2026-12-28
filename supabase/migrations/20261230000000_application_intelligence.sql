-- M9 — Application intelligence and approvals: tailored application drafts per
-- opportunity, communication drafts, an approval record for every external action and
-- application tracking.
--
-- Tables (all with RLS; API roles get SELECT at most, workspace members only; every
-- write goes through the private.* functions below):
--   applications           one application per opportunity (and so per campaign). Records
--                          the CV and the CV VERSION used, the tracking stage and notes.
--   application_documents  immutable, versioned drafts per application and kind:
--                          cv_tailoring | cover_letter | answers | outreach_message |
--                          follow_up_message. AI drafts carry their grounding report (which
--                          of the user's records each statement rests on, what was removed
--                          because it could not be traced) and the ai_usage_events row; user
--                          edits are versions of their own. content_sha256 is computed here
--                          from the stored text so an approval binds exact content.
--   approvals              one row per external action ZUILT would take for the user
--                          (spec §11): action, destination, payload summary, the document
--                          versions and hashes it covers, who asked and when, the decision
--                          (who/when/note) or the automation permission that authorised it,
--                          and the execution result. NOTHING is executed in M9: execution
--                          stays 'not_started' until the integrations of M10 exist.
--   application_events     member-visible timeline of an application (created, drafts saved,
--                          approval requested/approved/rejected/cancelled/superseded, stage
--                          changes). Every event is also written to audit_logs.
--
-- Automation permission (M5, enforced here): approval_required (default) asks before
-- every external action; limited/full may authorise an action without asking only when
-- the campaign is active, the person who set the mode is STILL an owner/admin, and (for
-- limited) the action type and destination are allowed and the campaign's daily cap is not
-- reached (counted transactionally under the campaign lock over the last 24 hours).
-- private.approval_decision mirrors approvalDecision() in @zuilt/campaigns/model.
--
-- AI drafts use the M6 ledger: ai_usage_events gains feature 'application_document' and an
-- application_id. Limits (private.begin_application_ai_call): 5 per minute and 40 per
-- 24 hours per member per workspace, 200 per workspace per 24 hours, one draft in progress
-- per application.
--
-- Member functions (authenticated):
--   create_application(opportunity, cv)        set_application_cv(application, cv)
--   begin_application_ai_call(application, provider, model)
--   save_application_document(application, kind, content, body, generated_by, provider,
--                             model, usage, grounding, grounding_status)
--   request_application_approval(application, action_type, destination)
--   decide_approval(approval, decision, note)  cancel_approval(approval)
--   set_application_stage(application, stage, note)
--   update_application_notes(application, notes)
--
-- New error reasons: ZA404 application_not_found, approval_not_found, opportunity_not_found
--   ZA409 application_exists, approval_exists, approval_closed, application_closed,
--         document_missing, invalid_stage_transition, campaign_not_active,
--         application_ai_busy
--   ZA422 invalid_application, invalid_document, invalid_destination, invalid_approval
--   ZA429 application_ai_rate_limited, workspace_application_ai_rate_limited
--   ZA403 forbidden (deciding someone else's approval as a member)

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.applications (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  campaign_id uuid not null,
  opportunity_id uuid not null,
  -- The CV used for this application and the exact version (spec §9 "select the relevant
  -- CV"). The label survives deletion of the CV so the record stays readable.
  cv_id uuid references public.cvs (id) on delete set null,
  cv_version_id uuid references public.cv_versions (id) on delete set null,
  cv_label text check (cv_label is null or char_length(cv_label) between 1 and 300),
  stage text not null default 'draft' check (stage in (
    'draft', 'pending_approval', 'approved', 'applied', 'interviewing', 'offer', 'hired',
    'not_selected', 'withdrawn')),
  stage_changed_by uuid references public.users (id) on delete set null,
  stage_changed_at timestamptz not null default now(),
  -- Set when the application was sent: 'manual' = the user applied themselves and said
  -- so; 'zuilt' is reserved for M10's execution engine.
  applied_at timestamptz,
  applied_via text check (applied_via is null or applied_via in ('manual', 'zuilt')),
  notes text check (notes is null or (char_length(notes) between 1 and 4000)),
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (opportunity_id),
  foreign key (campaign_id, workspace_id)
    references public.campaigns (id, workspace_id) on delete cascade,
  foreign key (opportunity_id, workspace_id)
    references public.opportunities (id, workspace_id) on delete cascade,
  constraint applications_applied check ((applied_at is null) = (applied_via is null))
);
create index applications_campaign_idx on public.applications (campaign_id, updated_at desc);
create index applications_workspace_idx on public.applications (workspace_id, stage, updated_at desc);

create table public.application_documents (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  application_id uuid not null,
  kind text not null check (kind in (
    'cv_tailoring', 'cover_letter', 'answers', 'outreach_message', 'follow_up_message')),
  version integer not null check (version > 0),
  -- Structured draft (paragraphs with the references they rest on, etc.).
  content jsonb not null
    check (jsonb_typeof(content) = 'object' and pg_column_size(content) <= 65536),
  -- Plain-text rendering: what the user reads, copies and approves.
  body text not null check (char_length(body) between 1 and 20000),
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  generated_by text not null check (generated_by in ('ai', 'user')),
  provider text check (provider is null or provider ~ '^[a-z0-9_-]{1,40}$'),
  model text check (model is null or char_length(model) between 1 and 100),
  usage_id uuid references public.ai_usage_events (id) on delete set null,
  -- {sources: [...], removed: [...], warnings: [...]} — never provider payloads.
  grounding jsonb not null default '{}'::jsonb
    check (jsonb_typeof(grounding) = 'object' and pg_column_size(grounding) <= 32768),
  grounding_status text not null
    check (grounding_status in ('grounded', 'needs_review', 'user_edited')),
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (application_id, kind, version),
  unique (id, workspace_id),
  foreign key (application_id, workspace_id)
    references public.applications (id, workspace_id) on delete cascade,
  constraint application_documents_ai_model check (
    (generated_by = 'ai') = (provider is not null and model is not null)
  ),
  constraint application_documents_user_edit check (
    (generated_by = 'user') = (grounding_status = 'user_edited')
  )
);
create index application_documents_application_idx
  on public.application_documents (application_id, kind, version desc);

create table public.approvals (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  campaign_id uuid not null,
  application_id uuid not null,
  action_type text not null
    check (action_type in ('submit_application', 'send_email', 'send_message', 'send_followup')),
  destination text not null check (char_length(destination) between 1 and 2048),
  destination_host text check (destination_host is null or char_length(destination_host) between 1 and 253),
  -- Document versions this approval covers and their hashes (also in payload_summary).
  document_ids uuid[] not null check (cardinality(document_ids) between 1 and 5),
  payload_summary jsonb not null
    check (jsonb_typeof(payload_summary) = 'object' and pg_column_size(payload_summary) <= 16384),
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected', 'superseded', 'cancelled')),
  -- How an approved action was authorised.
  authorization_kind text
    check (authorization_kind is null
           or authorization_kind in ('user_approval', 'automation_limited', 'automation_full')),
  automation_mode text not null check (automation_mode in ('approval_required', 'limited', 'full')),
  -- Why approval was (or was not) required: approvalDecision's reason.
  decision_reason text not null check (decision_reason ~ '^[a-z_]{1,64}$'),
  requested_by uuid references public.users (id) on delete set null,
  requested_at timestamptz not null default now(),
  decided_by uuid references public.users (id) on delete set null,
  decided_at timestamptz,
  decision_note text check (decision_note is null or char_length(decision_note) between 1 and 1000),
  -- Execution (M10). Always 'not_started' in M9: approving records intent only.
  execution_status text not null default 'not_started'
    check (execution_status in ('not_started', 'succeeded', 'failed', 'skipped')),
  execution_result jsonb check (execution_result is null or (
    jsonb_typeof(execution_result) = 'object' and pg_column_size(execution_result) <= 8192)),
  executed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  foreign key (application_id, workspace_id)
    references public.applications (id, workspace_id) on delete cascade,
  foreign key (campaign_id, workspace_id)
    references public.campaigns (id, workspace_id) on delete cascade,
  constraint approvals_decided check (
    (status = 'pending') = (decided_at is null)
  ),
  constraint approvals_authorized check (
    (status = 'approved') = (authorization_kind is not null)
  ),
  constraint approvals_user_approval check (
    authorization_kind is distinct from 'user_approval' or decided_by is not null
  ),
  constraint approvals_executed check (
    (execution_status = 'not_started') = (executed_at is null)
    and (execution_status = 'not_started' or status = 'approved')
  )
);
-- No duplicate submissions or communications: one open approval per application and
-- action type (pending, or approved and not executed yet).
create unique index approvals_one_open
  on public.approvals (application_id, action_type)
  where status = 'pending' or (status = 'approved' and execution_status = 'not_started');
create index approvals_workspace_idx on public.approvals (workspace_id, status, requested_at desc);
create index approvals_campaign_day_idx on public.approvals (campaign_id, decided_at)
  where status = 'approved';
create index approvals_application_idx on public.approvals (application_id, requested_at desc);

create table public.application_events (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity,
  workspace_id uuid not null,
  application_id uuid not null,
  actor_user_id uuid references public.users (id) on delete set null,
  kind text not null check (kind ~ '^[a-z_]+(\.[a-z_]+)*$' and char_length(kind) <= 64),
  detail jsonb not null default '{}'::jsonb
    check (jsonb_typeof(detail) = 'object' and pg_column_size(detail) <= 4096),
  created_at timestamptz not null default now(),
  foreign key (application_id, workspace_id)
    references public.applications (id, workspace_id) on delete cascade
);
create index application_events_application_idx on public.application_events (application_id, seq);

create trigger applications_set_updated_at before update on public.applications
  for each row execute function private.set_updated_at();
create trigger approvals_set_updated_at before update on public.approvals
  for each row execute function private.set_updated_at();

-- AI ledger: application drafts are AI calls too.
alter table public.ai_usage_events drop constraint if exists ai_usage_events_feature_check;
alter table public.ai_usage_events add constraint ai_usage_events_feature_check
  check (feature in ('agent_turn', 'application_document'));
alter table public.ai_usage_events
  add column application_id uuid references public.applications (id) on delete set null;
create index ai_usage_events_application_idx
  on public.ai_usage_events (application_id, status) where application_id is not null;

-- ---------------------------------------------------------------------------
-- RLS and grants: campaigns are shared by the workspace, so are their applications.
-- ---------------------------------------------------------------------------

alter table public.applications enable row level security;
alter table public.application_documents enable row level security;
alter table public.approvals enable row level security;
alter table public.application_events enable row level security;

create policy applications_select_member on public.applications
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy application_documents_select_member on public.application_documents
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy approvals_select_member on public.approvals
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy application_events_select_member on public.application_events
  for select to authenticated using (private.is_workspace_member(workspace_id));

do $$
declare
  t text;
begin
  foreach t in array array['applications', 'application_documents', 'approvals',
                           'application_events'] loop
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

-- ---------------------------------------------------------------------------
-- Internal helpers
-- ---------------------------------------------------------------------------

-- Lock an application (and its campaign) for a change. ZA404 for unknown ids and
-- non-members; ZA409 campaign_archived unless p_allow_archived.
create or replace function private.lock_application(
  p_application_id uuid,
  p_allow_archived boolean default false
)
returns public.applications
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.applications;
begin
  select * into v_row from public.applications a where a.id = p_application_id;
  if not found or not private.is_workspace_member(v_row.workspace_id) then
    raise exception 'application_not_found' using errcode = 'ZA404';
  end if;
  -- Campaign first, then the application: the same order every writer uses.
  perform private.lock_campaign(v_row.campaign_id, false, p_allow_archived);
  select * into v_row from public.applications a where a.id = p_application_id for update;
  return v_row;
end;
$$;

create or replace function private.add_application_event(
  p_application public.applications,
  p_kind text,
  p_detail jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.application_events (workspace_id, application_id, actor_user_id, kind, detail)
  values (p_application.workspace_id, p_application.id, auth.uid(), p_kind,
          coalesce(p_detail, '{}'::jsonb));
  perform private.write_audit_log(p_application.workspace_id, p_kind, 'application',
    p_application.id::text,
    coalesce(p_detail, '{}'::jsonb) || jsonb_build_object('campaignId', p_application.campaign_id));
end;
$$;

-- Host of an email address, URL or bare host name; null when it cannot be read. Mirrors
-- destinationHost() in @zuilt/campaigns/model.
create or replace function private.destination_host(p_destination text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v text := lower(btrim(coalesce(p_destination, '')));
  v_host text;
begin
  if v = '' then
    return null;
  end if;
  if v ~ '^[^@\s/:]+@[^@\s/:]+$' then
    v_host := split_part(v, '@', 2);
  else
    if v ~ '^[a-z][a-z0-9+.-]*://' and v !~ '^https?://' then
      return null;
    end if;
    v := regexp_replace(v, '^https?://', '');
    v := regexp_replace(v, '^[^/?#]*@', '');
    v_host := substring(v from '^([^/:?#]+)');
  end if;
  v_host := regexp_replace(coalesce(v_host, ''), '\.$', '');
  if v_host = '' or v_host !~ '^[a-z0-9.-]+$' then
    return null;
  end if;
  return v_host;
end;
$$;

-- Whether an external action needs the user's explicit approval. Mirrors approvalDecision()
-- in @zuilt/campaigns/model; conservative: anything not clearly permitted needs approval.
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

-- Open approvals of an application stop being valid (content or CV changed, or the
-- application was applied/withdrawn). Returns how many were closed.
create or replace function private.close_open_approvals(
  p_application public.applications,
  p_status text,
  p_reason text,
  p_kinds text[] default null
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_approval public.approvals;
  v_count integer := 0;
begin
  for v_approval in
    select * from public.approvals p
    where p.application_id = p_application.id
      and (p.status = 'pending' or (p.status = 'approved' and p.execution_status = 'not_started'))
      and (p_kinds is null or exists (
        select 1 from public.application_documents d
        where d.id = any (p.document_ids) and d.kind = any (p_kinds)))
    for update
  loop
    update public.approvals p set
      status = p_status, decided_at = coalesce(p.decided_at, now()),
      authorization_kind = case when p_status = 'approved' then p.authorization_kind end,
      decision_note = coalesce(p.decision_note, p_reason)
    where p.id = v_approval.id;
    perform private.add_application_event(p_application, 'approval.' || p_status,
      jsonb_build_object('approvalId', v_approval.id, 'actionType', v_approval.action_type,
        'previousStatus', v_approval.status, 'reason', p_reason));
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------------
-- Member: create an application for an opportunity
-- ---------------------------------------------------------------------------

create or replace function private.application_cv_snapshot(p_campaign_id uuid, p_cv_id uuid)
returns table (cv_id uuid, cv_version_id uuid, cv_label text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  select cc.cv_id, v.id,
         left(c.title || ' · v' || v.version_number || ' · ' || v.original_filename, 300)
    into cv_id, cv_version_id, cv_label
  from public.campaign_cvs cc
  join public.cvs c on c.id = cc.cv_id
  left join public.cv_versions v on v.id = c.current_version_id and v.upload_status = 'uploaded'
  where cc.campaign_id = p_campaign_id
    and (case when p_cv_id is null then cc.is_primary else cc.cv_id = p_cv_id end);
  if p_cv_id is not null and cv_id is null then
    -- Only CVs selected for the campaign may be used for its applications.
    raise exception 'cv_not_found' using errcode = 'ZA404';
  end if;
  if p_cv_id is not null and cv_version_id is null then
    raise exception 'cv_not_ready' using errcode = 'ZA409';
  end if;
  if cv_version_id is null then
    -- The primary CV has no finished upload: record no CV rather than a broken one.
    cv_id := null; cv_label := null;
  end if;
  return next;
end;
$$;

create or replace function private.create_application(p_opportunity_id uuid, p_cv_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_opp public.opportunities;
  v_campaign public.campaigns;
  v_cv record;
  v_id uuid;
  v_app public.applications;
begin
  select * into v_opp from public.opportunities o where o.id = p_opportunity_id;
  if not found or not private.is_workspace_member(v_opp.workspace_id) then
    raise exception 'opportunity_not_found' using errcode = 'ZA404';
  end if;
  v_campaign := private.lock_campaign(v_opp.campaign_id);
  if exists (select 1 from public.applications a where a.opportunity_id = p_opportunity_id) then
    raise exception 'application_exists' using errcode = 'ZA409';
  end if;
  select * into v_cv from private.application_cv_snapshot(v_campaign.id, p_cv_id);

  insert into public.applications (
    workspace_id, campaign_id, opportunity_id, cv_id, cv_version_id, cv_label,
    stage_changed_by, created_by
  ) values (
    v_opp.workspace_id, v_campaign.id, p_opportunity_id, v_cv.cv_id, v_cv.cv_version_id,
    v_cv.cv_label, auth.uid(), auth.uid()
  ) returning * into v_app;
  v_id := v_app.id;

  -- Preparing an application is a decision to pursue it.
  if v_opp.status = 'new' then
    update public.opportunities o set
      status = 'shortlisted', status_changed_by = auth.uid(), status_changed_at = now()
    where o.id = p_opportunity_id;
  end if;

  perform private.add_application_event(v_app, 'application.created',
    jsonb_build_object('opportunityId', p_opportunity_id, 'cvVersionId', v_cv.cv_version_id));
  return v_id;
end;
$$;

create or replace function private.set_application_cv(p_application_id uuid, p_cv_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_app public.applications := private.lock_application(p_application_id);
  v_cv record;
begin
  if v_app.stage not in ('draft', 'pending_approval', 'approved') then
    raise exception 'application_closed' using errcode = 'ZA409';
  end if;
  if p_cv_id is null then
    raise exception 'invalid_application' using errcode = 'ZA422';
  end if;
  select * into v_cv from private.application_cv_snapshot(v_app.campaign_id, p_cv_id);
  if v_cv.cv_version_id is not distinct from v_app.cv_version_id then
    return;
  end if;
  update public.applications a set
    cv_id = v_cv.cv_id, cv_version_id = v_cv.cv_version_id, cv_label = v_cv.cv_label
  where a.id = p_application_id
  returning * into v_app;
  -- A submission approval covers the CV too: changing it re-opens the review.
  if private.close_open_approvals(v_app, 'superseded', 'cv_changed') > 0 then
    update public.applications a set
      stage = 'draft', stage_changed_by = auth.uid(), stage_changed_at = now()
    where a.id = p_application_id;
  end if;
  perform private.add_application_event(v_app, 'application.cv_changed',
    jsonb_build_object('cvVersionId', v_cv.cv_version_id));
end;
$$;

-- ---------------------------------------------------------------------------
-- Member: AI drafts (usage ledger + rate limits) and saving drafts
-- ---------------------------------------------------------------------------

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
  if v_app.stage not in ('draft', 'pending_approval', 'approved') then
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
  if v_app.stage not in ('draft', 'pending_approval', 'approved') then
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
-- Member: approvals
-- ---------------------------------------------------------------------------

-- Ask to take an external action for this application. Documents are chosen by the
-- action (latest version of each): submit_application → cover letter and answers (at
-- least one); send_email / send_message → outreach message; send_followup → follow-up
-- message. Returns the approval id. When the campaign's automation permission clearly
-- allows the action, the approval is recorded as authorised by that permission;
-- otherwise it waits for a person. Either way NOTHING is sent in this version.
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
  if v_app.stage not in ('draft', 'pending_approval', 'approved') then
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
      and (p.status = 'pending' or (p.status = 'approved' and p.execution_status = 'not_started'))
  ) then
    raise exception 'approval_exists' using errcode = 'ZA409';
  end if;

  -- Destination: where the action would go. Never guessed: an application is submitted
  -- at the listing's own application link; emails need an address the user typed.
  if p_action_type = 'submit_application' then
    v_destination := coalesce(v_destination, v_opp.application_url);
    if v_destination !~ '^https?://' then
      raise exception 'invalid_destination' using errcode = 'ZA422';
    end if;
  elsif p_action_type = 'send_email' then
    if v_destination is null or v_destination !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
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

-- Approve or reject a pending approval. Owners and admins may decide any approval in the
-- workspace; a member only the approvals they asked for themselves.
create or replace function private.decide_approval(
  p_approval_id uuid,
  p_decision text,
  p_note text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_approval public.approvals;
  v_app public.applications;
  v_campaign public.campaigns;
  v_role public.workspace_role;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_current boolean;
begin
  select * into v_approval from public.approvals p where p.id = p_approval_id;
  if not found or not private.is_workspace_member(v_approval.workspace_id) then
    raise exception 'approval_not_found' using errcode = 'ZA404';
  end if;
  if p_decision is null or p_decision not in ('approve', 'reject')
     or (v_note is not null and char_length(v_note) > 1000) then
    raise exception 'invalid_approval' using errcode = 'ZA422';
  end if;
  v_app := private.lock_application(v_approval.application_id, p_decision = 'reject');
  select * into v_approval from public.approvals p where p.id = p_approval_id for update;
  v_role := private.require_workspace_role(v_approval.workspace_id);
  if v_role = 'member' and v_approval.requested_by is distinct from auth.uid() then
    raise exception 'forbidden' using errcode = 'ZA403';
  end if;
  if v_approval.status <> 'pending' then
    raise exception 'approval_closed' using errcode = 'ZA409';
  end if;

  if p_decision = 'approve' then
    select * into v_campaign from public.campaigns c where c.id = v_approval.campaign_id;
    if v_campaign.status <> 'active' then
      raise exception 'campaign_not_active' using errcode = 'ZA409';
    end if;
    -- Defence in depth: the covered documents must still be the latest versions.
    select bool_and(d.version = (select max(x.version) from public.application_documents x
                                 where x.application_id = d.application_id and x.kind = d.kind))
      into v_current
    from public.application_documents d where d.id = any (v_approval.document_ids);
    if v_current is not true then
      raise exception 'approval_closed' using errcode = 'ZA409';
    end if;
    update public.approvals p set
      status = 'approved', authorization_kind = 'user_approval', decided_by = auth.uid(),
      decided_at = now(), decision_note = v_note
    where p.id = p_approval_id;
    update public.applications a set
      stage = case when exists (select 1 from public.approvals p
                                where p.application_id = a.id and p.status = 'pending')
                   then a.stage else 'approved' end,
      stage_changed_by = auth.uid(), stage_changed_at = now()
    where a.id = v_app.id and a.stage in ('draft', 'pending_approval');
  else
    update public.approvals p set
      status = 'rejected', decided_by = auth.uid(), decided_at = now(), decision_note = v_note
    where p.id = p_approval_id;
    update public.applications a set
      stage = case when exists (select 1 from public.approvals p
                                where p.application_id = a.id and p.status = 'pending')
                   then 'pending_approval'
                   when exists (select 1 from public.approvals p
                                where p.application_id = a.id and p.status = 'approved'
                                  and p.execution_status = 'not_started')
                   then 'approved'
                   else 'draft' end,
      stage_changed_by = auth.uid(), stage_changed_at = now()
    where a.id = v_app.id and a.stage in ('pending_approval', 'approved', 'draft');
  end if;
  perform private.add_application_event(v_app,
    case when p_decision = 'approve' then 'approval.approved' else 'approval.rejected' end,
    jsonb_build_object('approvalId', p_approval_id, 'actionType', v_approval.action_type,
      'destination', v_approval.destination, 'payloadSha256', v_approval.payload_sha256,
      'note', v_note));
end;
$$;

-- Withdraw a pending approval, or an approved one that has not been executed.
create or replace function private.cancel_approval(p_approval_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_approval public.approvals;
  v_app public.applications;
  v_role public.workspace_role;
begin
  select * into v_approval from public.approvals p where p.id = p_approval_id;
  if not found or not private.is_workspace_member(v_approval.workspace_id) then
    raise exception 'approval_not_found' using errcode = 'ZA404';
  end if;
  v_app := private.lock_application(v_approval.application_id, true);
  select * into v_approval from public.approvals p where p.id = p_approval_id for update;
  v_role := private.require_workspace_role(v_approval.workspace_id);
  if v_role = 'member' and v_approval.requested_by is distinct from auth.uid() then
    raise exception 'forbidden' using errcode = 'ZA403';
  end if;
  if not (v_approval.status = 'pending'
          or (v_approval.status = 'approved' and v_approval.execution_status = 'not_started')) then
    raise exception 'approval_closed' using errcode = 'ZA409';
  end if;
  update public.approvals p set
    status = 'cancelled', authorization_kind = null, decided_at = coalesce(p.decided_at, now()),
    decided_by = case when p.status = 'pending' then auth.uid() else p.decided_by end
  where p.id = p_approval_id;
  update public.applications a set
    stage = case when exists (select 1 from public.approvals p
                              where p.application_id = a.id and p.status = 'pending')
                 then 'pending_approval'
                 when exists (select 1 from public.approvals p
                              where p.application_id = a.id and p.status = 'approved'
                                and p.execution_status = 'not_started')
                 then 'approved'
                 else 'draft' end,
    stage_changed_by = auth.uid(), stage_changed_at = now()
  where a.id = v_app.id and a.stage in ('pending_approval', 'approved');
  perform private.add_application_event(v_app, 'approval.cancelled',
    jsonb_build_object('approvalId', p_approval_id, 'actionType', v_approval.action_type,
      'previousStatus', v_approval.status));
end;
$$;

-- ---------------------------------------------------------------------------
-- Member: tracking
-- ---------------------------------------------------------------------------

-- Tracking stages a person sets. draft → pending_approval → approved are driven by the
-- approval functions; this moves an application on once it is out of ZUILT's hands:
--   draft | pending_approval | approved → applied (the user applied themselves) | withdrawn
--   applied → interviewing | offer | hired | not_selected | withdrawn
--   interviewing → offer | hired | not_selected | withdrawn
--   offer → hired | not_selected | withdrawn
-- Applying or withdrawing cancels open approvals so nothing is sent twice or after the fact.
create or replace function private.set_application_stage(
  p_application_id uuid,
  p_stage text,
  p_note text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_app public.applications := private.lock_application(p_application_id, true);
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_allowed text[];
  v_closed integer := 0;
begin
  if v_note is not null and char_length(v_note) > 1000 then
    raise exception 'invalid_application' using errcode = 'ZA422';
  end if;
  if p_stage is null or p_stage not in ('applied', 'interviewing', 'offer', 'hired',
                                        'not_selected', 'withdrawn') then
    raise exception 'invalid_application' using errcode = 'ZA422';
  end if;
  v_allowed := case v_app.stage
    when 'draft' then array['applied', 'withdrawn']
    when 'pending_approval' then array['applied', 'withdrawn']
    when 'approved' then array['applied', 'withdrawn']
    when 'applied' then array['interviewing', 'offer', 'hired', 'not_selected', 'withdrawn']
    when 'interviewing' then array['offer', 'hired', 'not_selected', 'withdrawn']
    when 'offer' then array['hired', 'not_selected', 'withdrawn']
    else array[]::text[]
  end;
  if not (p_stage = any (v_allowed)) then
    raise exception 'invalid_stage_transition' using errcode = 'ZA409';
  end if;
  if v_app.stage in ('draft', 'pending_approval', 'approved') then
    v_closed := private.close_open_approvals(v_app, 'cancelled',
      case when p_stage = 'applied' then 'applied_manually' else 'withdrawn' end);
  end if;
  update public.applications a set
    stage = p_stage, stage_changed_by = auth.uid(), stage_changed_at = now(),
    applied_at = case when p_stage = 'applied' then now() else a.applied_at end,
    applied_via = case when p_stage = 'applied' then 'manual' else a.applied_via end
  where a.id = p_application_id;
  perform private.add_application_event(v_app, 'application.stage_changed',
    jsonb_build_object('from', v_app.stage, 'to', p_stage, 'note', v_note,
      'cancelledApprovals', v_closed));
end;
$$;

create or replace function private.update_application_notes(p_application_id uuid, p_notes text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_app public.applications := private.lock_application(p_application_id, true);
  v_notes text := nullif(btrim(coalesce(p_notes, '')), '');
begin
  begin
    update public.applications a set notes = v_notes where a.id = p_application_id;
  exception when check_violation then
    raise exception 'invalid_application' using errcode = 'ZA422';
  end;
  perform private.add_application_event(v_app, 'application.notes_updated',
    jsonb_build_object('length', coalesce(char_length(v_notes), 0)));
end;
$$;

-- ---------------------------------------------------------------------------
-- Specialists that run in this version: Application and Communication join.
-- ---------------------------------------------------------------------------

create or replace function private.agent_specialist_runnable(p_specialist text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_specialist in ('context', 'cv_intelligence', 'portfolio', 'discovery', 'research',
                          'matching', 'application', 'communication');
$$;

revoke execute on all functions in schema private from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function private.create_application(uuid, uuid) to authenticated;
    grant execute on function private.set_application_cv(uuid, uuid) to authenticated;
    grant execute on function private.begin_application_ai_call(uuid, text, text) to authenticated;
    grant execute on function private.save_application_document(
      uuid, text, jsonb, text, text, text, text, uuid, jsonb, text) to authenticated;
    grant execute on function private.request_application_approval(uuid, text, text) to authenticated;
    grant execute on function private.decide_approval(uuid, text, text) to authenticated;
    grant execute on function private.cancel_approval(uuid) to authenticated;
    grant execute on function private.set_application_stage(uuid, text, text) to authenticated;
    grant execute on function private.update_application_notes(uuid, text) to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;
