-- M8 — Opportunity discovery and research: real, source-attributed opportunities per
-- campaign, duplicate detection, company research notes and explainable matching.
--
-- Tables (all with RLS; API roles get SELECT at most, workspace members only; every
-- write goes through the private.* functions below):
--   opportunity_discovery_runs  one discovery pass for a campaign (manual request from
--                               the campaign page, or the discovery specialist of an
--                               agent execution): status, provider, queries and counts
--                               (new / duplicate / invalid / excluded). Campaign cards
--                               read "last run" from here.
--   opportunities               one real listing per campaign. Never generated: every
--                               row records the URL it came from, the provider, how it
--                               was retrieved (search result or the listing page itself)
--                               and when. Fields the source did not state stay null.
--                               Deduplicated per campaign by canonical URL key and by a
--                               title+company fingerprint. Holds the latest match score,
--                               method and explanation.
--   opportunity_sources         every URL an opportunity was seen at (duplicates found
--                               at another URL are attached here, not stored twice).
--   company_research            source-attributed research notes per company and
--                               workspace (search results with their URLs; unverified).
--
-- Worker functions (service_role / database owner only; never authenticated). The
-- discovery, research and matching work runs in the worker as the requesting member
-- (reads under RLS); results are written only while the worker holds the job's lease:
--   begin_discovery_run, record_discovered_opportunity, finish_discovery_run,
--   record_opportunity_match, record_company_research.
-- Member functions (authenticated):
--   request_opportunity_discovery(campaign)   queue a run (rate limited: 1 open run per
--                                             campaign, 10 per member per workspace and
--                                             30 per workspace per 24 hours)
--   set_opportunity_status(opportunity, status)   new | shortlisted | dismissed
--
-- Queue: background_jobs gains the job type 'opportunity.discovery'. A trigger keeps a
-- run's status in step with its job (retry → queued, given up → failed, cancelled).
-- Specialists discovery, research and matching become runnable.
--
-- New error reasons: ZA404 opportunity_not_found; ZA409 discovery_in_progress,
-- campaign_not_active, lease_lost; ZA403 access_revoked; ZA422 invalid_opportunity,
-- invalid_job; ZA429 discovery_rate_limited, workspace_discovery_rate_limited.

-- ---------------------------------------------------------------------------
-- Queue: new job type
-- ---------------------------------------------------------------------------

alter table public.background_jobs drop constraint if exists background_jobs_type_check;
alter table public.background_jobs add constraint background_jobs_type_check
  check (type in ('agent.specialist', 'opportunity.discovery'));

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.opportunity_discovery_runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  campaign_id uuid not null,
  requested_by uuid references public.users (id) on delete set null,
  trigger text not null check (trigger in ('manual', 'agent')),
  status text not null default 'queued' check (
    status in ('queued', 'running', 'completed', 'failed', 'not_configured', 'cancelled')
  ),
  job_id uuid references public.background_jobs (id) on delete set null,
  search_provider text check (search_provider is null or search_provider ~ '^[a-z0-9_]{1,40}$'),
  queries text[] not null default '{}' check (cardinality(queries) <= 5),
  results_found integer not null default 0 check (results_found >= 0),
  new_count integer not null default 0 check (new_count >= 0),
  duplicate_count integer not null default 0 check (duplicate_count >= 0),
  invalid_count integer not null default 0 check (invalid_count >= 0),
  excluded_count integer not null default 0 check (excluded_count >= 0),
  -- Why listings were set aside, e.g. {"not_a_listing": 3, "page_not_found": 1}.
  invalid_reasons jsonb not null default '{}'::jsonb
    check (jsonb_typeof(invalid_reasons) = 'object' and pg_column_size(invalid_reasons) <= 2048),
  error_reason text check (error_reason is null or error_reason ~ '^[a-z0-9_]{1,64}$'),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  foreign key (campaign_id, workspace_id)
    references public.campaigns (id, workspace_id) on delete cascade,
  constraint opportunity_discovery_runs_finished check (
    (status in ('completed', 'failed', 'not_configured', 'cancelled')) = (finished_at is not null)
  )
);
create index opportunity_discovery_runs_campaign_idx
  on public.opportunity_discovery_runs (campaign_id, created_at desc);
create index opportunity_discovery_runs_limits_idx
  on public.opportunity_discovery_runs (workspace_id, created_at desc);
create index opportunity_discovery_runs_job_idx
  on public.opportunity_discovery_runs (job_id) where job_id is not null;
create unique index opportunity_discovery_runs_one_open
  on public.opportunity_discovery_runs (campaign_id) where status in ('queued', 'running');

create table public.opportunities (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  campaign_id uuid not null,
  discovery_run_id uuid references public.opportunity_discovery_runs (id) on delete set null,
  title text not null check (char_length(title) between 1 and 300 and title = btrim(title)),
  company text check (company is null or char_length(company) between 1 and 200),
  description text check (description is null or char_length(description) between 1 and 8000),
  location text check (location is null or char_length(location) between 1 and 200),
  work_arrangement text check (work_arrangement is null or work_arrangement in ('remote', 'hybrid', 'onsite')),
  employment_type text check (employment_type is null or employment_type in (
    'full_time', 'part_time', 'contract', 'freelance', 'internship', 'temporary')),
  salary_text text check (salary_text is null or char_length(salary_text) between 1 and 120),
  required_skills text[] not null default '{}' check (cardinality(required_skills) <= 40),
  deadline date,
  application_url text not null check (application_url ~ '^https?://' and char_length(application_url) <= 2048),
  source_url text not null check (source_url ~ '^https?://' and char_length(source_url) <= 2048),
  source_host text not null check (char_length(source_host) between 1 and 253),
  source_provider text not null check (source_provider ~ '^[a-z0-9_]{1,40}$'),
  retrieved_via text not null check (retrieved_via in ('search_result', 'listing_page')),
  -- verified: the listing page itself was opened and read; unverified: only the search
  -- result is known (no page fetcher configured, or robots.txt did not allow it).
  verification text not null check (verification in ('verified', 'unverified')),
  verification_note text check (verification_note is null or verification_note ~ '^[a-z0-9_]{1,64}$'),
  fetched_at timestamptz not null,
  discovered_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  seen_count integer not null default 1 check (seen_count >= 1),
  url_key text not null check (char_length(url_key) between 1 and 2048),
  fingerprint text check (fingerprint is null or char_length(fingerprint) between 1 and 600),
  status text not null default 'new' check (status in ('new', 'shortlisted', 'dismissed')),
  status_changed_by uuid references public.users (id) on delete set null,
  status_changed_at timestamptz,
  match_score smallint check (match_score is null or match_score between 0 and 100),
  match_method text check (match_method is null or match_method in ('rules')),
  match_explanation jsonb check (match_explanation is null or (
    jsonb_typeof(match_explanation) = 'object' and pg_column_size(match_explanation) <= 16384)),
  matched_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  unique (campaign_id, url_key),
  unique (campaign_id, fingerprint),
  foreign key (campaign_id, workspace_id)
    references public.campaigns (id, workspace_id) on delete cascade,
  constraint opportunities_match check (
    (match_score is null) = (match_method is null) and (match_score is null) = (matched_at is null)
  )
);
create index opportunities_campaign_idx
  on public.opportunities (campaign_id, match_score desc nulls last, discovered_at desc);
create index opportunities_workspace_idx on public.opportunities (workspace_id);

create table public.opportunity_sources (
  id uuid primary key default gen_random_uuid(),
  opportunity_id uuid not null,
  workspace_id uuid not null,
  campaign_id uuid not null,
  url text not null check (url ~ '^https?://' and char_length(url) <= 2048),
  url_key text not null check (char_length(url_key) between 1 and 2048),
  provider text not null check (provider ~ '^[a-z0-9_]{1,40}$'),
  search_query text check (search_query is null or char_length(search_query) <= 300),
  fetched_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (campaign_id, url_key),
  foreign key (opportunity_id, workspace_id)
    references public.opportunities (id, workspace_id) on delete cascade
);
create index opportunity_sources_opportunity_idx on public.opportunity_sources (opportunity_id);

create table public.company_research (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  company_key text not null check (company_key ~ '^[a-z0-9 ]{1,200}$'),
  company_name text not null check (char_length(company_name) between 1 and 200),
  -- [{ "title", "snippet", "url" }] taken from search results; unverified notes.
  notes jsonb not null check (
    jsonb_typeof(notes) = 'array' and jsonb_array_length(notes) <= 8 and pg_column_size(notes) <= 16384),
  provider text not null check (provider ~ '^[a-z0-9_]{1,40}$'),
  query text not null check (char_length(query) between 1 and 300),
  requested_by uuid references public.users (id) on delete set null,
  researched_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, company_key)
);

create trigger opportunity_discovery_runs_set_updated_at before update on public.opportunity_discovery_runs
  for each row execute function private.set_updated_at();
create trigger opportunities_set_updated_at before update on public.opportunities
  for each row execute function private.set_updated_at();
create trigger company_research_set_updated_at before update on public.company_research
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- RLS and grants: campaigns are shared by the workspace, so are their opportunities.
-- ---------------------------------------------------------------------------

alter table public.opportunity_discovery_runs enable row level security;
alter table public.opportunities enable row level security;
alter table public.opportunity_sources enable row level security;
alter table public.company_research enable row level security;

create policy opportunity_discovery_runs_select_member on public.opportunity_discovery_runs
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy opportunities_select_member on public.opportunities
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy opportunity_sources_select_member on public.opportunity_sources
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy company_research_select_member on public.company_research
  for select to authenticated using (private.is_workspace_member(workspace_id));

do $$
declare
  t text;
begin
  foreach t in array array['opportunity_discovery_runs', 'opportunities', 'opportunity_sources',
                           'company_research'] loop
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
-- Specialists that run in this version
-- ---------------------------------------------------------------------------

create or replace function private.agent_specialist_runnable(p_specialist text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_specialist in ('context', 'cv_intelligence', 'portfolio', 'discovery', 'research', 'matching');
$$;

-- ---------------------------------------------------------------------------
-- Run status follows its job (internal trigger)
-- ---------------------------------------------------------------------------

create or replace function private.sync_discovery_run_with_job()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status is distinct from old.status then
    if new.status in ('failed', 'cancelled') then
      update public.opportunity_discovery_runs r set
        status = new.status, error_reason = coalesce(new.last_error, 'job_failed'),
        finished_at = now()
      where r.job_id = new.id and r.status in ('queued', 'running');
    elsif new.status = 'queued' then
      update public.opportunity_discovery_runs r set status = 'queued'
      where r.job_id = new.id and r.status = 'running';
    elsif new.status = 'running' and new.type = 'opportunity.discovery' then
      update public.opportunity_discovery_runs r set
        status = 'running', started_at = coalesce(r.started_at, now())
      where r.job_id = new.id and r.status = 'queued';
    elsif new.status = 'succeeded' then
      -- A job that succeeded without finishing its run (should not happen) never
      -- leaves the campaign blocked by an open run.
      update public.opportunity_discovery_runs r set
        status = 'failed', error_reason = 'run_not_finished', finished_at = now()
      where r.job_id = new.id and r.status in ('queued', 'running');
    end if;
  end if;
  return new;
end;
$$;

create trigger background_jobs_sync_discovery_run after update of status on public.background_jobs
  for each row execute function private.sync_discovery_run_with_job();

-- ---------------------------------------------------------------------------
-- Job scope (internal): which workspace / campaign / member a leased job works for
-- ---------------------------------------------------------------------------

create or replace function private.opportunity_job_scope(p_job_id uuid, p_lease_token uuid)
returns table (workspace_id uuid, campaign_id uuid, requested_by uuid, job_type text, run_id uuid)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_job public.background_jobs;
begin
  select * into v_job from public.background_jobs j
  where j.id = p_job_id and j.status = 'running' and j.lease_token = p_lease_token;
  if not found then
    raise exception 'lease_lost' using errcode = 'ZA409';
  end if;
  if v_job.type = 'opportunity.discovery' then
    select r.workspace_id, r.campaign_id, r.requested_by, v_job.type, r.id
      into workspace_id, campaign_id, requested_by, job_type, run_id
    from public.opportunity_discovery_runs r
    where r.id = (v_job.payload ->> 'runId')::uuid and r.job_id = v_job.id;
  elsif v_job.type = 'agent.specialist' then
    select e.workspace_id, e.campaign_id, e.requested_by, v_job.type,
           (select r.id from public.opportunity_discovery_runs r where r.job_id = v_job.id)
      into workspace_id, campaign_id, requested_by, job_type, run_id
    from public.agent_execution_steps s
    join public.agent_executions e on e.id = s.execution_id
    where s.job_id = v_job.id and s.specialist in ('discovery', 'research', 'matching');
  end if;
  if campaign_id is null then
    raise exception 'invalid_job' using errcode = 'ZA422';
  end if;
  if requested_by is null or not exists (
    select 1 from public.workspace_members m
    where m.workspace_id = opportunity_job_scope.workspace_id and m.user_id = requested_by
  ) then
    raise exception 'access_revoked' using errcode = 'ZA403';
  end if;
  return next;
end;
$$;

-- ---------------------------------------------------------------------------
-- Member: request a discovery run (rate limited)
-- ---------------------------------------------------------------------------

create or replace function private.discovery_check_limits(p_workspace_id uuid, p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('zuilt.discovery.' || p_workspace_id::text, 0));
  if (select count(*) from public.opportunity_discovery_runs r
      where r.workspace_id = p_workspace_id and r.requested_by = p_user_id
        and r.created_at > now() - interval '24 hours') >= 10 then
    raise exception 'discovery_rate_limited' using errcode = 'ZA429';
  end if;
  if (select count(*) from public.opportunity_discovery_runs r
      where r.workspace_id = p_workspace_id and r.created_at > now() - interval '24 hours') >= 30 then
    raise exception 'workspace_discovery_rate_limited' using errcode = 'ZA429';
  end if;
end;
$$;

create or replace function private.request_opportunity_discovery(p_campaign_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_campaign public.campaigns := private.lock_campaign(p_campaign_id);
  v_run_id uuid;
  v_job_id uuid;
begin
  if v_campaign.status <> 'active' then
    raise exception 'campaign_not_active' using errcode = 'ZA409';
  end if;
  if exists (select 1 from public.opportunity_discovery_runs r
             where r.campaign_id = p_campaign_id and r.status in ('queued', 'running')) then
    raise exception 'discovery_in_progress' using errcode = 'ZA409';
  end if;
  perform private.discovery_check_limits(v_campaign.workspace_id, auth.uid());

  insert into public.opportunity_discovery_runs (workspace_id, campaign_id, requested_by, trigger)
  values (v_campaign.workspace_id, p_campaign_id, auth.uid(), 'manual')
  returning id into v_run_id;
  insert into public.background_jobs (workspace_id, type, payload, idempotency_key, max_attempts)
  values (v_campaign.workspace_id, 'opportunity.discovery',
    jsonb_build_object('runId', v_run_id, 'campaignId', p_campaign_id),
    'opportunity.discovery:' || v_run_id::text, 2)
  returning id into v_job_id;
  update public.opportunity_discovery_runs r set job_id = v_job_id where r.id = v_run_id;

  perform private.write_audit_log(v_campaign.workspace_id, 'opportunity.discovery_requested',
    'campaign', p_campaign_id::text, jsonb_build_object('runId', v_run_id));
  return v_run_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Member: triage an opportunity
-- ---------------------------------------------------------------------------

create or replace function private.set_opportunity_status(p_opportunity_id uuid, p_status text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.opportunities;
begin
  select * into v_row from public.opportunities o where o.id = p_opportunity_id for update;
  if not found or not private.is_workspace_member(v_row.workspace_id) then
    raise exception 'opportunity_not_found' using errcode = 'ZA404';
  end if;
  perform private.lock_campaign(v_row.campaign_id);
  if p_status is null or p_status not in ('new', 'shortlisted', 'dismissed') then
    raise exception 'invalid_opportunity' using errcode = 'ZA422';
  end if;
  if v_row.status = p_status then
    return;
  end if;
  update public.opportunities o set
    status = p_status, status_changed_by = auth.uid(), status_changed_at = now()
  where o.id = p_opportunity_id;
  perform private.write_audit_log(v_row.workspace_id, 'opportunity.status_changed',
    'opportunity', p_opportunity_id::text,
    jsonb_build_object('campaignId', v_row.campaign_id, 'from', v_row.status, 'to', p_status));
end;
$$;

-- ---------------------------------------------------------------------------
-- Worker: discovery runs and results (only under the job's lease)
-- ---------------------------------------------------------------------------

-- Start (or resume, on a retry) the run for this job. For a manual run the run row
-- exists already; the discovery specialist of an agent execution creates its run here,
-- under the same limits as a manual request.
create or replace function private.begin_discovery_run(
  p_job_id uuid,
  p_lease_token uuid,
  p_provider text,
  p_queries text[]
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_scope record;
  v_run_id uuid;
begin
  select * into v_scope from private.opportunity_job_scope(p_job_id, p_lease_token);
  v_run_id := v_scope.run_id;
  if v_run_id is null then
    if v_scope.job_type <> 'agent.specialist' then
      raise exception 'invalid_job' using errcode = 'ZA422';
    end if;
    if (select c.status from public.campaigns c where c.id = v_scope.campaign_id) <> 'active' then
      raise exception 'campaign_not_active' using errcode = 'ZA409';
    end if;
    if exists (select 1 from public.opportunity_discovery_runs r
               where r.campaign_id = v_scope.campaign_id and r.status in ('queued', 'running')) then
      raise exception 'discovery_in_progress' using errcode = 'ZA409';
    end if;
    perform private.discovery_check_limits(v_scope.workspace_id, v_scope.requested_by);
    insert into public.opportunity_discovery_runs (
      workspace_id, campaign_id, requested_by, trigger, job_id, status, started_at
    ) values (
      v_scope.workspace_id, v_scope.campaign_id, v_scope.requested_by, 'agent', p_job_id,
      'running', now()
    ) returning id into v_run_id;
  end if;
  begin
    update public.opportunity_discovery_runs r set
      status = 'running', started_at = coalesce(r.started_at, now()),
      search_provider = p_provider, queries = coalesce(p_queries, '{}')
    where r.id = v_run_id and r.status in ('queued', 'running');
  exception when check_violation then
    raise exception 'invalid_job' using errcode = 'ZA422';
  end;
  if not found then
    raise exception 'lease_lost' using errcode = 'ZA409';
  end if;
  return v_run_id;
end;
$$;

-- Store one normalised listing. Duplicates (same canonical URL, or same title and
-- company in this campaign) are not stored twice: the URL is attached as another source
-- and the existing row's seen_count / last_seen_at move on. Returns
-- {"status": "new" | "duplicate", "id": <opportunity id>}.
create or replace function private.record_discovered_opportunity(
  p_job_id uuid,
  p_lease_token uuid,
  p_run_id uuid,
  p_listing jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_scope record;
  v_existing uuid;
  v_id uuid;
  v_url_key text := p_listing ->> 'urlKey';
  v_fingerprint text := nullif(p_listing ->> 'fingerprint', '');
  v_fetched timestamptz;
begin
  select * into v_scope from private.opportunity_job_scope(p_job_id, p_lease_token);
  if v_scope.run_id is distinct from p_run_id then
    raise exception 'invalid_job' using errcode = 'ZA422';
  end if;
  if jsonb_typeof(p_listing) <> 'object' or v_url_key is null then
    raise exception 'invalid_opportunity' using errcode = 'ZA422';
  end if;
  begin
    v_fetched := (p_listing ->> 'fetchedAt')::timestamptz;
  exception when others then
    raise exception 'invalid_opportunity' using errcode = 'ZA422';
  end;
  if v_fetched is null or v_fetched > now() + interval '5 minutes' then
    raise exception 'invalid_opportunity' using errcode = 'ZA422';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('zuilt.opportunities.' || v_scope.campaign_id::text, 0));
  select s.opportunity_id into v_existing from public.opportunity_sources s
  where s.campaign_id = v_scope.campaign_id and s.url_key = v_url_key;
  if v_existing is null and v_fingerprint is not null then
    select o.id into v_existing from public.opportunities o
    where o.campaign_id = v_scope.campaign_id and o.fingerprint = v_fingerprint;
  end if;

  begin
    if v_existing is not null then
      insert into public.opportunity_sources (
        opportunity_id, workspace_id, campaign_id, url, url_key, provider, search_query, fetched_at
      ) values (
        v_existing, v_scope.workspace_id, v_scope.campaign_id, p_listing ->> 'sourceUrl',
        v_url_key, p_listing ->> 'provider', p_listing ->> 'searchQuery', v_fetched
      ) on conflict (campaign_id, url_key) do nothing;
      update public.opportunities o set
        seen_count = o.seen_count + 1, last_seen_at = now()
      where o.id = v_existing;
      return jsonb_build_object('status', 'duplicate', 'id', v_existing);
    end if;

    insert into public.opportunities (
      workspace_id, campaign_id, discovery_run_id, title, company, description, location,
      work_arrangement, employment_type, salary_text, required_skills, deadline,
      application_url, source_url, source_host, source_provider, retrieved_via,
      verification, verification_note, fetched_at, url_key, fingerprint
    ) values (
      v_scope.workspace_id, v_scope.campaign_id, p_run_id,
      btrim(p_listing ->> 'title'),
      nullif(btrim(p_listing ->> 'company'), ''),
      nullif(btrim(p_listing ->> 'description'), ''),
      nullif(btrim(p_listing ->> 'location'), ''),
      p_listing ->> 'workArrangement',
      p_listing ->> 'employmentType',
      nullif(btrim(p_listing ->> 'salaryText'), ''),
      coalesce(array(select jsonb_array_elements_text(coalesce(p_listing -> 'requiredSkills', '[]'::jsonb))), '{}'),
      (p_listing ->> 'deadline')::date,
      p_listing ->> 'applicationUrl',
      p_listing ->> 'sourceUrl',
      p_listing ->> 'sourceHost',
      p_listing ->> 'provider',
      p_listing ->> 'retrievedVia',
      p_listing ->> 'verification',
      p_listing ->> 'verificationNote',
      v_fetched, v_url_key, v_fingerprint
    ) returning id into v_id;
    insert into public.opportunity_sources (
      opportunity_id, workspace_id, campaign_id, url, url_key, provider, search_query, fetched_at
    ) values (
      v_id, v_scope.workspace_id, v_scope.campaign_id, p_listing ->> 'sourceUrl', v_url_key,
      p_listing ->> 'provider', p_listing ->> 'searchQuery', v_fetched
    );
  exception when check_violation or not_null_violation or invalid_text_representation
         or invalid_datetime_format or datetime_field_overflow or string_data_right_truncation then
    raise exception 'invalid_opportunity' using errcode = 'ZA422';
  end;
  return jsonb_build_object('status', 'new', 'id', v_id);
end;
$$;

create or replace function private.finish_discovery_run(
  p_job_id uuid,
  p_lease_token uuid,
  p_run_id uuid,
  p_status text,
  p_counts jsonb,
  p_error_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_scope record;
  v_run public.opportunity_discovery_runs;
begin
  select * into v_scope from private.opportunity_job_scope(p_job_id, p_lease_token);
  if v_scope.run_id is distinct from p_run_id
     or p_status not in ('completed', 'failed', 'not_configured') then
    raise exception 'invalid_job' using errcode = 'ZA422';
  end if;
  begin
    update public.opportunity_discovery_runs r set
      status = p_status,
      started_at = coalesce(r.started_at, now()),
      results_found = coalesce((p_counts ->> 'resultsFound')::int, 0),
      new_count = coalesce((p_counts ->> 'new')::int, 0),
      duplicate_count = coalesce((p_counts ->> 'duplicates')::int, 0),
      invalid_count = coalesce((p_counts ->> 'invalid')::int, 0),
      excluded_count = coalesce((p_counts ->> 'excluded')::int, 0),
      invalid_reasons = coalesce(p_counts -> 'invalidReasons', '{}'::jsonb),
      error_reason = case when p_status = 'completed' then null else coalesce(p_error_reason, p_status) end,
      finished_at = now()
    where r.id = p_run_id and r.status in ('queued', 'running')
    returning * into v_run;
  exception when check_violation or invalid_text_representation then
    raise exception 'invalid_job' using errcode = 'ZA422';
  end;
  if not found then
    raise exception 'lease_lost' using errcode = 'ZA409';
  end if;
  perform private.write_audit_log(v_scope.workspace_id, 'opportunity.discovery_finished',
    'opportunity_discovery_run', p_run_id::text,
    jsonb_build_object('campaignId', v_scope.campaign_id, 'status', p_status,
      'new', v_run.new_count, 'duplicates', v_run.duplicate_count, 'invalid', v_run.invalid_count,
      'excluded', v_run.excluded_count, 'reason', v_run.error_reason,
      'requestedBy', v_scope.requested_by));
end;
$$;

-- Stop a manual run for good (the member who asked lost access): no membership check,
-- only the lease. Internal to the worker.
create or replace function private.abandon_discovery_run(
  p_job_id uuid,
  p_lease_token uuid,
  p_reason text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.opportunity_discovery_runs;
begin
  if not exists (select 1 from public.background_jobs j
                 where j.id = p_job_id and j.status = 'running' and j.lease_token = p_lease_token) then
    return false;
  end if;
  update public.opportunity_discovery_runs r set
    status = 'failed',
    error_reason = case when p_reason ~ '^[a-z0-9_]{1,64}$' then p_reason else 'run_abandoned' end,
    started_at = coalesce(r.started_at, now()), finished_at = now()
  where r.job_id = p_job_id and r.status in ('queued', 'running')
  returning * into v_run;
  if not found then
    return false;
  end if;
  perform private.write_audit_log(v_run.workspace_id, 'opportunity.discovery_finished',
    'opportunity_discovery_run', v_run.id::text,
    jsonb_build_object('campaignId', v_run.campaign_id, 'status', 'failed',
      'reason', v_run.error_reason, 'requestedBy', v_run.requested_by));
  return true;
end;
$$;

create or replace function private.record_opportunity_match(
  p_job_id uuid,
  p_lease_token uuid,
  p_opportunity_id uuid,
  p_score integer,
  p_method text,
  p_explanation jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_scope record;
begin
  select * into v_scope from private.opportunity_job_scope(p_job_id, p_lease_token);
  begin
    update public.opportunities o set
      match_score = p_score, match_method = p_method, match_explanation = p_explanation,
      matched_at = now()
    where o.id = p_opportunity_id and o.campaign_id = v_scope.campaign_id;
  exception when check_violation or not_null_violation or numeric_value_out_of_range then
    raise exception 'invalid_opportunity' using errcode = 'ZA422';
  end;
  if not found then
    raise exception 'opportunity_not_found' using errcode = 'ZA404';
  end if;
end;
$$;

create or replace function private.record_company_research(
  p_job_id uuid,
  p_lease_token uuid,
  p_company_key text,
  p_company_name text,
  p_notes jsonb,
  p_provider text,
  p_query text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_scope record;
  v_id uuid;
begin
  select * into v_scope from private.opportunity_job_scope(p_job_id, p_lease_token);
  begin
    insert into public.company_research (
      workspace_id, company_key, company_name, notes, provider, query, requested_by
    ) values (
      v_scope.workspace_id, p_company_key, btrim(p_company_name), p_notes, p_provider,
      btrim(p_query), v_scope.requested_by
    )
    on conflict (workspace_id, company_key) do update set
      company_name = excluded.company_name, notes = excluded.notes,
      provider = excluded.provider, query = excluded.query,
      requested_by = excluded.requested_by, researched_at = now()
    returning id into v_id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_opportunity' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(v_scope.workspace_id, 'opportunity.company_researched',
    'company_research', v_id::text,
    jsonb_build_object('company', btrim(p_company_name), 'campaignId', v_scope.campaign_id,
      'notes', jsonb_array_length(p_notes), 'requestedBy', v_scope.requested_by));
  return v_id;
end;
$$;

revoke execute on all functions in schema private from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function private.request_opportunity_discovery(uuid) to authenticated;
    grant execute on function private.set_opportunity_status(uuid, text) to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;
