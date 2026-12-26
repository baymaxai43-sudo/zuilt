-- M5 — Campaign management.
--
-- Tables (all with RLS, readable by workspace members only, NO direct write grants):
--   campaigns          one opportunity-seeking objective each: a clear target (role,
--                      location, arrangement...), preferences, instructions, status and
--                      execution settings (persisted now, acted on from M7/M8/M10)
--   campaign_cvs       which CVs a campaign uses (spec §3.4 "Selected CV"), at most 5,
--                      exactly one primary while any are selected
--   campaign_context   campaign-scoped context records (notes, preferences, constraints)
--                      with source / verification / confidence / review policy (§6.4)
-- And on professional_facts (M4): scope 'campaign' with a campaign FK. Campaign facts
-- never appear in the profile, are never read by another campaign and are never
-- promoted automatically; promotion is an explicit, audited user action that copies
-- the value into the identity (spec §6.3).
--
-- Write path: private.* SECURITY DEFINER functions (empty search_path) that check
-- auth.uid(), membership, role and campaign state, and write audit entries — the same
-- pattern as M2–M4.
--
-- Permission matrix (non-members: ZA404; wrong role: ZA403):
--   view campaigns, their CVs, context and facts                        all members
--   create; edit target/preferences/settings; select CVs; add/edit/delete
--   context and campaign facts; promote a campaign fact; pause; resume   all members
--   archive, restore, delete                         owner, admin, or the campaign's creator
--   set automation to limited or full                owner, admin
--   set automation back to approval_required         all members
--
-- Lifecycle (execution safety): active <-> paused; active|paused -> archived;
-- archived -> paused (restore, never straight back to active). An archived campaign is
-- read-only. Deleting requires the campaign NOT to be active (pause or archive it first,
-- so nothing can be working on it) and the exact name as confirmation.
--
-- New error reasons: ZA404 campaign_not_found / campaign_context_not_found
--   ZA409 campaign_name_taken / campaign_archived / campaign_active / invalid_transition /
--   cv_not_ready / fact_exists   (limit_reached, cv_not_found, fact_not_found reused)
--   ZA422 invalid_campaign / invalid_campaign_cvs / invalid_context / invalid_automation /
--   invalid_fact

-- ---------------------------------------------------------------------------
-- Validation helpers (immutable; used by CHECK constraints)
-- ---------------------------------------------------------------------------

-- A clean list of short labels: no nulls, trimmed, 1..max_len chars, no control
-- characters, at most max_items, no case-insensitive duplicates.
create or replace function private.valid_label_list(p_items text[], p_max_items integer, p_max_len integer)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(cardinality(p_items), 0) <= p_max_items
    and not exists (
      select 1 from unnest(coalesce(p_items, '{}'::text[])) as x(v)
      where v is null or v <> btrim(v) or char_length(v) < 1 or char_length(v) > p_max_len
         or v ~ '[[:cntrl:]]'
    )
    and (select count(distinct lower(v)) from unnest(coalesce(p_items, '{}'::text[])) as x(v))
        = coalesce(cardinality(p_items), 0);
$$;

-- Lower-case host names (example.com, jobs.example.co.uk); no schemes, ports, paths or
-- IP addresses (the last label must start with a letter).
create or replace function private.valid_host_list(p_items text[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  select not exists (
    select 1 from unnest(coalesce(p_items, '{}'::text[])) as x(v)
    where v is null
       or v !~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
  );
$$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.campaigns (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120 and name = btrim(name)),
  -- The target (spec §3.4): a campaign always has a role it is aiming for.
  target_role text not null
    check (char_length(target_role) between 1 and 120 and target_role = btrim(target_role)),
  target_industry text
    check (target_industry is null or (char_length(target_industry) between 1 and 120
           and target_industry = btrim(target_industry))),
  target_location text
    check (target_location is null or (char_length(target_location) between 1 and 200
           and target_location = btrim(target_location))),
  work_arrangements text[] not null default '{}'
    check (work_arrangements <@ array['remote', 'hybrid', 'onsite']
           and private.valid_label_list(work_arrangements, 3, 10)),
  employment_types text[] not null default '{}'
    check (employment_types <@ array['full_time', 'part_time', 'contract', 'freelance',
                                     'internship', 'temporary']
           and private.valid_label_list(employment_types, 6, 20)),
  experience_level text
    check (experience_level is null or experience_level in
           ('student', 'entry', 'junior', 'mid', 'senior', 'lead', 'executive')),
  salary_min integer check (salary_min is null or salary_min between 0 and 100000000),
  salary_max integer check (salary_max is null or salary_max between 0 and 100000000),
  salary_currency text check (salary_currency is null or salary_currency ~ '^[A-Z]{3}$'),
  salary_period text
    check (salary_period is null or salary_period in ('year', 'month', 'week', 'day', 'hour')),
  target_companies text[] not null default '{}'
    check (private.valid_label_list(target_companies, 50, 120)),
  excluded_companies text[] not null default '{}'
    check (private.valid_label_list(excluded_companies, 50, 120)),
  excluded_industries text[] not null default '{}'
    check (private.valid_label_list(excluded_industries, 50, 120)),
  required_skills text[] not null default '{}'
    check (private.valid_label_list(required_skills, 50, 80)),
  preferred_skills text[] not null default '{}'
    check (private.valid_label_list(preferred_skills, 50, 80)),
  instructions text check (instructions is null or char_length(instructions) between 1 and 4000),
  status text not null default 'active' check (status in ('active', 'paused', 'archived')),
  status_changed_at timestamptz not null default now(),
  archived_at timestamptz,
  -- Execution settings. Stored and validated now; discovery (M8) and the durable
  -- queue (M10) read them.
  discovery_frequency text not null default 'manual'
    check (discovery_frequency in ('manual', 'daily', 'weekly')),
  -- Automation permission (spec §11: external execution needs explicit authorisation
  -- "unless the user has configured a clearly defined and safe automation permission").
  --   approval_required  ask before every external action (default)
  --   limited            act without asking only for the allowed action types, only to
  --                      the allowed destinations (empty = any), at most daily_cap per day
  --   full               act without asking (send emails, submit applications)
  -- Only owners/admins may set limited or full; anyone may lower it back to
  -- approval_required. Recorded here (who/when) and audited; ENFORCED from M9/M10.
  automation_mode text not null default 'approval_required'
    check (automation_mode in ('approval_required', 'limited', 'full')),
  automation_daily_cap integer
    check (automation_daily_cap is null or automation_daily_cap between 1 and 100),
  automation_allowed_actions text[] not null default '{}'
    check (automation_allowed_actions <@ array['send_email', 'submit_application',
                                               'send_message', 'send_followup']
           and private.valid_label_list(automation_allowed_actions, 4, 30)),
  automation_allowed_destinations text[] not null default '{}'
    check (private.valid_label_list(automation_allowed_destinations, 50, 253)
           and private.valid_host_list(automation_allowed_destinations)),
  automation_set_by uuid references public.users (id) on delete set null,
  automation_set_at timestamptz,
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id),
  constraint campaigns_salary_complete check (
    ((salary_min is not null or salary_max is not null) = (salary_currency is not null))
    and ((salary_currency is null) = (salary_period is null))
  ),
  constraint campaigns_salary_range check (
    salary_min is null or salary_max is null or salary_min <= salary_max
  ),
  constraint campaigns_archived_at check ((status = 'archived') = (archived_at is not null)),
  constraint campaigns_automation_limits check (
    ((automation_mode = 'limited') = (automation_daily_cap is not null))
    and (automation_mode <> 'limited' or cardinality(automation_allowed_actions) >= 1)
    and (automation_mode = 'limited'
         or (cardinality(automation_allowed_actions) = 0
             and cardinality(automation_allowed_destinations) = 0))
  ),
  constraint campaigns_excluded_not_targeted check (
    not (target_companies && excluded_companies)
  )
);
create unique index campaigns_workspace_name_idx on public.campaigns (workspace_id, lower(name));
create index campaigns_workspace_idx on public.campaigns (workspace_id, status, created_at desc);

create table public.campaign_cvs (
  campaign_id uuid not null,
  cv_id uuid not null,
  workspace_id uuid not null,
  is_primary boolean not null default false,
  added_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (campaign_id, cv_id),
  -- Composite FKs keep both sides in the same workspace.
  foreign key (campaign_id, workspace_id)
    references public.campaigns (id, workspace_id) on delete cascade,
  foreign key (cv_id, workspace_id) references public.cvs (id, workspace_id) on delete cascade
);
create unique index campaign_cvs_one_primary_idx on public.campaign_cvs (campaign_id) where is_primary;
create index campaign_cvs_cv_idx on public.campaign_cvs (cv_id);

create table public.campaign_context (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  campaign_id uuid not null,
  kind text not null check (kind in ('note', 'preference', 'constraint')),
  body text not null check (char_length(body) between 1 and 4000 and body = btrim(body)),
  -- Spec §6.4. Only users write context in M5; the agent (M6) will add
  -- 'agent' records that stay unverified until a person confirms them.
  source text not null default 'user' check (source in ('user', 'agent')),
  verification_status text not null default 'user_provided'
    check (verification_status in ('user_provided', 'ai_inferred_unverified', 'user_verified')),
  confidence numeric(3, 2) check (confidence is null or confidence between 0 and 1),
  review_after timestamptz,
  created_by uuid references public.users (id) on delete set null,
  updated_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (campaign_id, workspace_id)
    references public.campaigns (id, workspace_id) on delete cascade,
  constraint campaign_context_user_source check (
    (source = 'user') = (verification_status = 'user_provided')
  ),
  constraint campaign_context_user_no_confidence check (source <> 'user' or confidence is null),
  constraint campaign_context_unverified_confidence check (
    verification_status <> 'ai_inferred_unverified' or confidence is not null
  )
);
create index campaign_context_campaign_idx on public.campaign_context (campaign_id, created_at);

-- Campaign-scoped facts on the M4 facts table.
alter table public.professional_facts add column campaign_id uuid;
alter table public.professional_facts drop constraint professional_facts_scope_check;
alter table public.professional_facts add constraint professional_facts_scope_check
  check (scope in ('workspace', 'professional_identity', 'campaign'));
alter table public.professional_facts add constraint professional_facts_campaign_scope
  check ((scope = 'campaign') = (campaign_id is not null));
alter table public.professional_facts add constraint professional_facts_campaign_fk
  foreign key (campaign_id, workspace_id)
  references public.campaigns (id, workspace_id) on delete cascade;
create index professional_facts_campaign_idx
  on public.professional_facts (campaign_id, category, created_at) where campaign_id is not null;

create trigger campaigns_set_updated_at before update on public.campaigns
  for each row execute function private.set_updated_at();
create trigger campaign_context_set_updated_at before update on public.campaign_context
  for each row execute function private.set_updated_at();

-- When the primary CV of a campaign goes away (CV deleted, or deselected), the oldest
-- remaining selected CV becomes primary, so "exactly one primary while any are
-- selected" always holds.
create or replace function private.campaign_cvs_keep_primary()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.is_primary
     and exists (select 1 from public.campaigns c where c.id = old.campaign_id)
     and not exists (select 1 from public.campaign_cvs x
                     where x.campaign_id = old.campaign_id and x.is_primary) then
    update public.campaign_cvs x set is_primary = true
    where x.campaign_id = old.campaign_id
      and x.cv_id = (select y.cv_id from public.campaign_cvs y
                     where y.campaign_id = old.campaign_id
                     order by y.created_at, y.cv_id limit 1);
  end if;
  return null;
end;
$$;

create trigger campaign_cvs_keep_primary after delete on public.campaign_cvs
  for each row execute function private.campaign_cvs_keep_primary();

-- ---------------------------------------------------------------------------
-- Internal helpers (never granted to API roles)
-- ---------------------------------------------------------------------------

create or replace function private.jsonb_text_list(p_value jsonb)
returns text[]
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_value is null or jsonb_typeof(p_value) = 'null' then
    return '{}'::text[];
  end if;
  if jsonb_typeof(p_value) <> 'array' then
    raise exception 'invalid_campaign' using errcode = 'ZA422';
  end if;
  if exists (select 1 from jsonb_array_elements(p_value) e where jsonb_typeof(e) <> 'string') then
    raise exception 'invalid_campaign' using errcode = 'ZA422';
  end if;
  return array(select jsonb_array_elements_text(p_value));
end;
$$;

-- Nullable text from a JSON field ('' and null clear).
create or replace function private.jsonb_text_or_null(p_value jsonb)
returns text
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_value is null or jsonb_typeof(p_value) = 'null' then
    return null;
  end if;
  if jsonb_typeof(p_value) <> 'string' then
    raise exception 'invalid_campaign' using errcode = 'ZA422';
  end if;
  return nullif(p_value #>> '{}', '');
end;
$$;

create or replace function private.jsonb_int_or_null(p_value jsonb)
returns integer
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_value is null or jsonb_typeof(p_value) = 'null' then
    return null;
  end if;
  if jsonb_typeof(p_value) <> 'number' or (p_value #>> '{}') !~ '^[0-9]{1,9}$' then
    raise exception 'invalid_campaign' using errcode = 'ZA422';
  end if;
  return (p_value #>> '{}')::integer;
end;
$$;

-- Lock a campaign for a change. ZA404 for unknown ids and non-members; ZA403 when the
-- caller's role is not allowed (the creator always passes p_creator_ok checks);
-- ZA409 campaign_archived when the campaign is archived and p_allow_archived is false.
create or replace function private.lock_campaign(
  p_campaign_id uuid,
  p_owner_admin_or_creator boolean default false,
  p_allow_archived boolean default false
)
returns public.campaigns
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.campaigns;
  v_role public.workspace_role;
begin
  select * into v_row from public.campaigns c where c.id = p_campaign_id for update;
  if not found or not private.is_workspace_member(v_row.workspace_id) then
    raise exception 'campaign_not_found' using errcode = 'ZA404';
  end if;
  v_role := private.require_workspace_role(v_row.workspace_id);
  if p_owner_admin_or_creator and v_role = 'member'
     and v_row.created_by is distinct from auth.uid() then
    raise exception 'forbidden' using errcode = 'ZA403';
  end if;
  if not p_allow_archived and v_row.status = 'archived' then
    raise exception 'campaign_archived' using errcode = 'ZA409';
  end if;
  return v_row;
end;
$$;

-- Applies the allow-listed fields of p_fields to a campaign row (create or update).
-- Unknown keys are refused; type errors and constraint violations become ZA422.
create or replace function private.campaign_field_keys()
returns text[]
language sql
immutable
set search_path = ''
as $$
  select array['name', 'target_role', 'target_industry', 'target_location', 'work_arrangements',
               'employment_types', 'experience_level', 'salary_min', 'salary_max',
               'salary_currency', 'salary_period', 'target_companies', 'excluded_companies',
               'excluded_industries', 'required_skills', 'preferred_skills', 'instructions',
               'discovery_frequency'];
$$;

create or replace function private.check_campaign_fields(p_fields jsonb)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_fields is null or jsonb_typeof(p_fields) <> 'object'
     or exists (select 1 from jsonb_object_keys(p_fields) k
                where not (k = any (private.campaign_field_keys()))) then
    raise exception 'invalid_campaign' using errcode = 'ZA422';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Campaign operations
-- ---------------------------------------------------------------------------

create or replace function private.create_campaign(p_workspace_id uuid, p_fields jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  perform private.require_workspace_role(p_workspace_id);
  perform private.check_campaign_fields(p_fields);
  -- Serialise creations per workspace so the limit holds under concurrency.
  perform 1 from public.workspaces w where w.id = p_workspace_id for update;
  if (select count(*) from public.campaigns c where c.workspace_id = p_workspace_id) >= 100 then
    raise exception 'limit_reached' using errcode = 'ZA409';
  end if;
  begin
    insert into public.campaigns (
      workspace_id, name, target_role, target_industry, target_location, work_arrangements,
      employment_types, experience_level, salary_min, salary_max, salary_currency, salary_period,
      target_companies, excluded_companies, excluded_industries, required_skills,
      preferred_skills, instructions, discovery_frequency, created_by
    ) values (
      p_workspace_id,
      private.jsonb_text_or_null(p_fields -> 'name'),
      private.jsonb_text_or_null(p_fields -> 'target_role'),
      private.jsonb_text_or_null(p_fields -> 'target_industry'),
      private.jsonb_text_or_null(p_fields -> 'target_location'),
      private.jsonb_text_list(p_fields -> 'work_arrangements'),
      private.jsonb_text_list(p_fields -> 'employment_types'),
      private.jsonb_text_or_null(p_fields -> 'experience_level'),
      private.jsonb_int_or_null(p_fields -> 'salary_min'),
      private.jsonb_int_or_null(p_fields -> 'salary_max'),
      private.jsonb_text_or_null(p_fields -> 'salary_currency'),
      private.jsonb_text_or_null(p_fields -> 'salary_period'),
      private.jsonb_text_list(p_fields -> 'target_companies'),
      private.jsonb_text_list(p_fields -> 'excluded_companies'),
      private.jsonb_text_list(p_fields -> 'excluded_industries'),
      private.jsonb_text_list(p_fields -> 'required_skills'),
      private.jsonb_text_list(p_fields -> 'preferred_skills'),
      private.jsonb_text_or_null(p_fields -> 'instructions'),
      coalesce(private.jsonb_text_or_null(p_fields -> 'discovery_frequency'), 'manual'),
      auth.uid()
    ) returning id into v_id;
  exception
    when unique_violation then
      raise exception 'campaign_name_taken' using errcode = 'ZA409';
    when check_violation or not_null_violation or invalid_text_representation
         or numeric_value_out_of_range then
      raise exception 'invalid_campaign' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(p_workspace_id, 'campaign.created', 'campaign', v_id::text,
    jsonb_build_object('name', p_fields ->> 'name', 'targetRole', p_fields ->> 'target_role'));
  return v_id;
end;
$$;

create or replace function private.update_campaign(p_campaign_id uuid, p_fields jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.campaigns := private.lock_campaign(p_campaign_id);
  v_new public.campaigns;
  v_changed text[];
begin
  perform private.check_campaign_fields(p_fields);
  begin
    update public.campaigns c set
      name = case when p_fields ? 'name' then private.jsonb_text_or_null(p_fields -> 'name') else c.name end,
      target_role = case when p_fields ? 'target_role'
        then private.jsonb_text_or_null(p_fields -> 'target_role') else c.target_role end,
      target_industry = case when p_fields ? 'target_industry'
        then private.jsonb_text_or_null(p_fields -> 'target_industry') else c.target_industry end,
      target_location = case when p_fields ? 'target_location'
        then private.jsonb_text_or_null(p_fields -> 'target_location') else c.target_location end,
      work_arrangements = case when p_fields ? 'work_arrangements'
        then private.jsonb_text_list(p_fields -> 'work_arrangements') else c.work_arrangements end,
      employment_types = case when p_fields ? 'employment_types'
        then private.jsonb_text_list(p_fields -> 'employment_types') else c.employment_types end,
      experience_level = case when p_fields ? 'experience_level'
        then private.jsonb_text_or_null(p_fields -> 'experience_level') else c.experience_level end,
      salary_min = case when p_fields ? 'salary_min'
        then private.jsonb_int_or_null(p_fields -> 'salary_min') else c.salary_min end,
      salary_max = case when p_fields ? 'salary_max'
        then private.jsonb_int_or_null(p_fields -> 'salary_max') else c.salary_max end,
      salary_currency = case when p_fields ? 'salary_currency'
        then private.jsonb_text_or_null(p_fields -> 'salary_currency') else c.salary_currency end,
      salary_period = case when p_fields ? 'salary_period'
        then private.jsonb_text_or_null(p_fields -> 'salary_period') else c.salary_period end,
      target_companies = case when p_fields ? 'target_companies'
        then private.jsonb_text_list(p_fields -> 'target_companies') else c.target_companies end,
      excluded_companies = case when p_fields ? 'excluded_companies'
        then private.jsonb_text_list(p_fields -> 'excluded_companies') else c.excluded_companies end,
      excluded_industries = case when p_fields ? 'excluded_industries'
        then private.jsonb_text_list(p_fields -> 'excluded_industries') else c.excluded_industries end,
      required_skills = case when p_fields ? 'required_skills'
        then private.jsonb_text_list(p_fields -> 'required_skills') else c.required_skills end,
      preferred_skills = case when p_fields ? 'preferred_skills'
        then private.jsonb_text_list(p_fields -> 'preferred_skills') else c.preferred_skills end,
      instructions = case when p_fields ? 'instructions'
        then private.jsonb_text_or_null(p_fields -> 'instructions') else c.instructions end,
      discovery_frequency = case when p_fields ? 'discovery_frequency'
        then coalesce(private.jsonb_text_or_null(p_fields -> 'discovery_frequency'), 'manual')
        else c.discovery_frequency end
    where c.id = p_campaign_id
    returning * into v_new;
  exception
    when unique_violation then
      raise exception 'campaign_name_taken' using errcode = 'ZA409';
    when check_violation or not_null_violation or invalid_text_representation
         or numeric_value_out_of_range then
      raise exception 'invalid_campaign' using errcode = 'ZA422';
  end;
  select coalesce(array_agg(k order by k), '{}') into v_changed
  from jsonb_each(to_jsonb(v_row)) o(k, v)
  where k = any (private.campaign_field_keys()) and to_jsonb(v_new) -> k is distinct from v;
  if cardinality(v_changed) > 0 then
    perform private.write_audit_log(v_row.workspace_id, 'campaign.updated', 'campaign',
      p_campaign_id::text, jsonb_build_object('fields', to_jsonb(v_changed)));
  end if;
  return p_campaign_id;
end;
$$;

-- pause: active -> paused; resume: paused -> active; archive: active|paused -> archived;
-- restore: archived -> paused. Anything else: ZA409 invalid_transition.
create or replace function private.set_campaign_status(p_campaign_id uuid, p_action text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.campaigns := private.lock_campaign(
    p_campaign_id,
    p_owner_admin_or_creator => p_action in ('archive', 'restore'),
    p_allow_archived => true
  );
  v_to text;
begin
  v_to := case
    when p_action = 'pause' and v_row.status = 'active' then 'paused'
    when p_action = 'resume' and v_row.status = 'paused' then 'active'
    when p_action = 'archive' and v_row.status in ('active', 'paused') then 'archived'
    when p_action = 'restore' and v_row.status = 'archived' then 'paused'
  end;
  if p_action not in ('pause', 'resume', 'archive', 'restore') then
    raise exception 'invalid_campaign' using errcode = 'ZA422';
  end if;
  if v_to is null then
    if v_row.status = 'archived' then
      raise exception 'campaign_archived' using errcode = 'ZA409';
    end if;
    raise exception 'invalid_transition' using errcode = 'ZA409';
  end if;
  update public.campaigns c
  set status = v_to, status_changed_at = now(),
      archived_at = case when v_to = 'archived' then now() end
  where c.id = p_campaign_id;
  perform private.write_audit_log(v_row.workspace_id,
    'campaign.' || case p_action when 'pause' then 'paused' when 'resume' then 'resumed'
                                 when 'archive' then 'archived' else 'restored' end,
    'campaign', p_campaign_id::text, jsonb_build_object('from', v_row.status, 'to', v_to));
  return v_to;
end;
$$;

-- Set the automation permission. limited/full: owner or admin only (the creator gets
-- no exception here); approval_required: any member (lowering is always allowed).
create or replace function private.set_campaign_automation(
  p_campaign_id uuid,
  p_mode text,
  p_daily_cap integer,
  p_allowed_actions text[],
  p_allowed_destinations text[]
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.campaigns := private.lock_campaign(p_campaign_id);
  v_new public.campaigns;
begin
  if p_mode is null or p_mode not in ('approval_required', 'limited', 'full') then
    raise exception 'invalid_automation' using errcode = 'ZA422';
  end if;
  if p_mode <> 'approval_required' then
    perform private.require_workspace_role(v_row.workspace_id,
      array['owner', 'admin']::public.workspace_role[]);
  end if;
  begin
    update public.campaigns c set
      automation_mode = p_mode,
      automation_daily_cap = case when p_mode = 'limited' then p_daily_cap end,
      automation_allowed_actions = case when p_mode = 'limited'
        then coalesce(p_allowed_actions, '{}') else '{}' end,
      automation_allowed_destinations = case when p_mode = 'limited'
        then coalesce(p_allowed_destinations, '{}') else '{}' end
    where c.id = p_campaign_id
    returning * into v_new;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_automation' using errcode = 'ZA422';
  end;
  if (v_row.automation_mode, v_row.automation_daily_cap, v_row.automation_allowed_actions,
      v_row.automation_allowed_destinations)
     is distinct from
     (v_new.automation_mode, v_new.automation_daily_cap, v_new.automation_allowed_actions,
      v_new.automation_allowed_destinations) then
    update public.campaigns c set automation_set_by = auth.uid(), automation_set_at = now()
    where c.id = p_campaign_id;
    perform private.write_audit_log(v_row.workspace_id, 'campaign.automation_changed', 'campaign',
      p_campaign_id::text, jsonb_build_object(
        'from', v_row.automation_mode, 'to', p_mode,
        'dailyCap', v_new.automation_daily_cap,
        'allowedActions', to_jsonb(v_new.automation_allowed_actions),
        'allowedDestinations', to_jsonb(v_new.automation_allowed_destinations)));
  end if;
  return p_mode;
end;
$$;

create or replace function private.delete_campaign(p_campaign_id uuid, p_confirm_name text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.campaigns := private.lock_campaign(
    p_campaign_id, p_owner_admin_or_creator => true, p_allow_archived => true
  );
begin
  if v_row.status = 'active' then
    raise exception 'campaign_active' using errcode = 'ZA409';
  end if;
  if p_confirm_name is null or p_confirm_name <> v_row.name then
    raise exception 'invalid_campaign' using errcode = 'ZA422';
  end if;
  perform private.write_audit_log(v_row.workspace_id, 'campaign.deleted', 'campaign',
    p_campaign_id::text, jsonb_build_object('name', v_row.name, 'status', v_row.status));
  -- campaign_cvs, campaign_context and campaign-scoped facts go with it (FK cascade).
  delete from public.campaigns c where c.id = p_campaign_id;
end;
$$;

-- Replace the campaign's CV selection atomically. p_primary must be one of p_cv_ids
-- (null only when the list is empty). Each CV must be in the same workspace and have
-- an uploaded current version.
create or replace function private.set_campaign_cvs(
  p_campaign_id uuid,
  p_cv_ids uuid[],
  p_primary uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.campaigns := private.lock_campaign(p_campaign_id);
  v_ids uuid[] := coalesce(p_cv_ids, '{}');
  v_before jsonb;
  v_after jsonb;
  v_found integer;
begin
  if cardinality(v_ids) > 5
     or array_position(v_ids, null) is not null
     or (select count(distinct x) from unnest(v_ids) x) <> cardinality(v_ids)
     or (cardinality(v_ids) = 0) <> (p_primary is null)
     or (p_primary is not null and not (p_primary = any (v_ids))) then
    raise exception 'invalid_campaign_cvs' using errcode = 'ZA422';
  end if;
  select count(*) into v_found from public.cvs c
  where c.id = any (v_ids) and c.workspace_id = v_row.workspace_id;
  if v_found <> cardinality(v_ids) then
    raise exception 'cv_not_found' using errcode = 'ZA404';
  end if;
  if exists (select 1 from public.cvs c where c.id = any (v_ids) and c.current_version_id is null) then
    raise exception 'cv_not_ready' using errcode = 'ZA409';
  end if;
  select coalesce(jsonb_agg(jsonb_build_array(x.cv_id, x.is_primary) order by x.cv_id), '[]')
    into v_before from public.campaign_cvs x where x.campaign_id = p_campaign_id;

  update public.campaign_cvs x set is_primary = false
  where x.campaign_id = p_campaign_id and x.is_primary and x.cv_id <> p_primary;
  delete from public.campaign_cvs x
  where x.campaign_id = p_campaign_id and not (x.cv_id = any (v_ids));
  insert into public.campaign_cvs (campaign_id, cv_id, workspace_id, is_primary, added_by)
  select p_campaign_id, x, v_row.workspace_id, x = p_primary, auth.uid() from unnest(v_ids) x
  on conflict (campaign_id, cv_id) do update set is_primary = excluded.is_primary;

  select coalesce(jsonb_agg(jsonb_build_array(x.cv_id, x.is_primary) order by x.cv_id), '[]')
    into v_after from public.campaign_cvs x where x.campaign_id = p_campaign_id;
  if v_before is distinct from v_after then
    perform private.write_audit_log(v_row.workspace_id, 'campaign.cvs_changed', 'campaign',
      p_campaign_id::text, jsonb_build_object('cvIds', to_jsonb(v_ids), 'primaryCvId', p_primary));
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Campaign context
-- ---------------------------------------------------------------------------

create or replace function private.add_campaign_context(
  p_campaign_id uuid,
  p_kind text,
  p_body text,
  p_review_after timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.campaigns := private.lock_campaign(p_campaign_id);
  v_id uuid;
begin
  if (select count(*) from public.campaign_context x where x.campaign_id = p_campaign_id) >= 200 then
    raise exception 'limit_reached' using errcode = 'ZA409';
  end if;
  begin
    insert into public.campaign_context (
      workspace_id, campaign_id, kind, body, source, verification_status, review_after,
      created_by, updated_by
    ) values (
      v_row.workspace_id, p_campaign_id, p_kind, p_body, 'user', 'user_provided', p_review_after,
      auth.uid(), auth.uid()
    ) returning id into v_id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_context' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(v_row.workspace_id, 'campaign.context_added', 'campaign_context',
    v_id::text, jsonb_build_object('campaignId', p_campaign_id, 'kind', p_kind));
  return v_id;
end;
$$;

-- Null arguments keep the current value; p_clear_review_after removes the review date.
create or replace function private.update_campaign_context(
  p_entry_id uuid,
  p_kind text,
  p_body text,
  p_review_after timestamptz,
  p_clear_review_after boolean
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_entry public.campaign_context;
begin
  select * into v_entry from public.campaign_context x where x.id = p_entry_id;
  if not found or not private.is_workspace_member(v_entry.workspace_id) then
    raise exception 'campaign_context_not_found' using errcode = 'ZA404';
  end if;
  perform private.lock_campaign(v_entry.campaign_id);
  begin
    update public.campaign_context x set
      kind = coalesce(p_kind, x.kind),
      body = coalesce(p_body, x.body),
      review_after = case when coalesce(p_clear_review_after, false) then null
                          else coalesce(p_review_after, x.review_after) end,
      -- A person editing an agent record confirms it.
      verification_status = case when x.source = 'agent' then 'user_verified'
                                 else x.verification_status end,
      updated_by = auth.uid()
    where x.id = p_entry_id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_context' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(v_entry.workspace_id, 'campaign.context_edited',
    'campaign_context', p_entry_id::text, jsonb_build_object('campaignId', v_entry.campaign_id));
  return p_entry_id;
end;
$$;

create or replace function private.delete_campaign_context(p_entry_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_entry public.campaign_context;
begin
  select * into v_entry from public.campaign_context x where x.id = p_entry_id;
  if not found or not private.is_workspace_member(v_entry.workspace_id) then
    raise exception 'campaign_context_not_found' using errcode = 'ZA404';
  end if;
  perform private.lock_campaign(v_entry.campaign_id);
  delete from public.campaign_context x where x.id = p_entry_id;
  perform private.write_audit_log(v_entry.workspace_id, 'campaign.context_deleted',
    'campaign_context', p_entry_id::text,
    jsonb_build_object('campaignId', v_entry.campaign_id, 'kind', v_entry.kind));
end;
$$;

-- ---------------------------------------------------------------------------
-- Campaign-scoped facts
-- ---------------------------------------------------------------------------

create or replace function private.lock_campaign_fact(p_fact_id uuid)
returns public.professional_facts
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_fact public.professional_facts;
begin
  select * into v_fact from public.professional_facts f
  where f.id = p_fact_id and f.scope = 'campaign' for update;
  if not found or not private.is_workspace_member(v_fact.workspace_id) then
    raise exception 'fact_not_found' using errcode = 'ZA404';
  end if;
  perform private.lock_campaign(v_fact.campaign_id);
  return v_fact;
end;
$$;

create or replace function private.add_campaign_fact(
  p_campaign_id uuid,
  p_category text,
  p_value jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.campaigns := private.lock_campaign(p_campaign_id);
  v_identity uuid;
  v_id uuid;
begin
  if p_value is null or jsonb_typeof(p_value) <> 'object' then
    raise exception 'invalid_fact' using errcode = 'ZA422';
  end if;
  if (select count(*) from public.professional_facts f where f.campaign_id = p_campaign_id) >= 200
     or (select count(*) from public.professional_facts f
         where f.workspace_id = v_row.workspace_id) >= 1000 then
    raise exception 'limit_reached' using errcode = 'ZA409';
  end if;
  v_identity := private.ensure_professional_identity(v_row.workspace_id);
  begin
    insert into public.professional_facts (
      workspace_id, identity_id, category, value, source, scope, campaign_id,
      verification_status, created_by
    ) values (
      v_row.workspace_id, v_identity, p_category, p_value, 'user', 'campaign', p_campaign_id,
      'user_provided', auth.uid()
    ) returning id into v_id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_fact' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(v_row.workspace_id, 'campaign.fact_added', 'professional_fact',
    v_id::text, jsonb_build_object('campaignId', p_campaign_id, 'category', p_category));
  return v_id;
end;
$$;

create or replace function private.update_campaign_fact(p_fact_id uuid, p_value jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_fact public.professional_facts := private.lock_campaign_fact(p_fact_id);
begin
  if p_value is null or jsonb_typeof(p_value) <> 'object' then
    raise exception 'invalid_fact' using errcode = 'ZA422';
  end if;
  begin
    update public.professional_facts f set value = p_value where f.id = p_fact_id;
  exception when check_violation then
    raise exception 'invalid_fact' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(v_fact.workspace_id, 'campaign.fact_edited', 'professional_fact',
    p_fact_id::text, jsonb_build_object('campaignId', v_fact.campaign_id, 'category', v_fact.category));
  return p_fact_id;
end;
$$;

create or replace function private.delete_campaign_fact(p_fact_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_fact public.professional_facts := private.lock_campaign_fact(p_fact_id);
begin
  delete from public.professional_facts f where f.id = p_fact_id;
  perform private.write_audit_log(v_fact.workspace_id, 'campaign.fact_deleted', 'professional_fact',
    p_fact_id::text, jsonb_build_object('campaignId', v_fact.campaign_id, 'category', v_fact.category));
end;
$$;

-- Explicit promotion (spec §6.3: never automatic): copies the campaign fact's value
-- into the professional identity as a user-provided fact. The campaign fact stays.
create or replace function private.promote_campaign_fact(p_fact_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_fact public.professional_facts := private.lock_campaign_fact(p_fact_id);
  v_id uuid;
begin
  if exists (
    select 1 from public.professional_facts f
    where f.identity_id = v_fact.identity_id and f.scope <> 'campaign'
      and f.category = v_fact.category and f.value = v_fact.value and f.rejected_at is null
  ) then
    raise exception 'fact_exists' using errcode = 'ZA409';
  end if;
  if (select count(*) from public.professional_facts f
      where f.workspace_id = v_fact.workspace_id) >= 1000 then
    raise exception 'limit_reached' using errcode = 'ZA409';
  end if;
  insert into public.professional_facts (
    workspace_id, identity_id, category, value, source, scope, verification_status, created_by
  ) values (
    v_fact.workspace_id, v_fact.identity_id, v_fact.category, v_fact.value, 'user',
    'professional_identity', 'user_provided', auth.uid()
  ) returning id into v_id;
  perform private.write_audit_log(v_fact.workspace_id, 'campaign.fact_promoted', 'professional_fact',
    v_id::text, jsonb_build_object('campaignId', v_fact.campaign_id, 'fromFactId', p_fact_id,
                                   'category', v_fact.category));
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- M4 functions: keep campaign-scoped facts out of the identity paths
-- ---------------------------------------------------------------------------

-- Extraction de-duplication only looks at identity facts (a campaign fact must not
-- stop a value reaching the identity's review queue).
create or replace function private.insert_extracted_facts(
  p_workspace_id uuid,
  p_source text,
  p_cv_version_id uuid,
  p_portfolio_source_id uuid,
  p_source_label text,
  p_facts jsonb
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_identity uuid := private.ensure_professional_identity(p_workspace_id);
  v_fact jsonb;
  v_count integer := 0;
begin
  if p_facts is null or jsonb_typeof(p_facts) <> 'array' or jsonb_array_length(p_facts) > 300 then
    raise exception 'invalid_extraction' using errcode = 'ZA422';
  end if;
  for v_fact in select * from jsonb_array_elements(p_facts) loop
    if jsonb_typeof(v_fact) <> 'object' or jsonb_typeof(v_fact -> 'value') <> 'object'
       or jsonb_typeof(v_fact -> 'confidence') <> 'number' then
      raise exception 'invalid_extraction' using errcode = 'ZA422';
    end if;
    if exists (
      select 1 from public.professional_facts f
      where f.identity_id = v_identity and f.scope <> 'campaign'
        and f.category = v_fact ->> 'category'
        and (f.value = v_fact -> 'value' or f.original_value = v_fact -> 'value')
    ) then
      continue;
    end if;
    insert into public.professional_facts (
      workspace_id, identity_id, category, value, source, source_cv_version_id,
      source_portfolio_source_id, source_label, verification_status, confidence, evidence,
      created_by
    ) values (
      p_workspace_id, v_identity, v_fact ->> 'category', v_fact -> 'value', p_source,
      p_cv_version_id, p_portfolio_source_id, p_source_label, 'ai_extracted_unverified',
      (v_fact ->> 'confidence')::numeric(3, 2), nullif(v_fact ->> 'evidence', ''), auth.uid()
    );
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

create or replace function private.update_professional_fact(p_fact_id uuid, p_value jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_fact public.professional_facts;
begin
  select * into v_fact from public.professional_facts f
  where f.id = p_fact_id and f.scope <> 'campaign' for update;
  if not found or not private.is_workspace_member(v_fact.workspace_id) then
    raise exception 'fact_not_found' using errcode = 'ZA404';
  end if;
  perform private.require_workspace_role(v_fact.workspace_id);
  if v_fact.rejected_at is not null then
    raise exception 'fact_already_reviewed' using errcode = 'ZA409';
  end if;
  if p_value is null or jsonb_typeof(p_value) <> 'object' then
    raise exception 'invalid_fact' using errcode = 'ZA422';
  end if;
  begin
    if v_fact.source = 'user' then
      update public.professional_facts f set value = p_value where f.id = p_fact_id;
    else
      update public.professional_facts f
      set value = p_value,
          original_value = coalesce(f.original_value, case when f.value <> p_value then f.value end),
          verification_status = 'user_verified',
          reviewed_by = auth.uid(),
          reviewed_at = now()
      where f.id = p_fact_id;
    end if;
  exception when check_violation then
    raise exception 'invalid_fact' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(v_fact.workspace_id, 'profile.fact_edited', 'professional_fact',
    p_fact_id::text, jsonb_build_object('category', v_fact.category, 'source', v_fact.source));
  return p_fact_id;
end;
$$;

create or replace function private.review_professional_fact(p_fact_id uuid, p_decision text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_fact public.professional_facts;
begin
  select * into v_fact from public.professional_facts f
  where f.id = p_fact_id and f.scope <> 'campaign' for update;
  if not found or not private.is_workspace_member(v_fact.workspace_id) then
    raise exception 'fact_not_found' using errcode = 'ZA404';
  end if;
  perform private.require_workspace_role(v_fact.workspace_id);
  if p_decision not in ('accept', 'reject') then
    raise exception 'invalid_fact' using errcode = 'ZA422';
  end if;
  if v_fact.verification_status <> 'ai_extracted_unverified' or v_fact.rejected_at is not null then
    raise exception 'fact_already_reviewed' using errcode = 'ZA409';
  end if;
  if p_decision = 'accept' then
    update public.professional_facts f
    set verification_status = 'user_verified', reviewed_by = auth.uid(), reviewed_at = now()
    where f.id = p_fact_id;
  else
    update public.professional_facts f
    set rejected_at = now(), reviewed_by = auth.uid(), reviewed_at = now()
    where f.id = p_fact_id;
  end if;
  perform private.write_audit_log(v_fact.workspace_id,
    case p_decision when 'accept' then 'profile.fact_accepted' else 'profile.fact_rejected' end,
    'professional_fact', p_fact_id::text, jsonb_build_object('category', v_fact.category));
  return p_fact_id;
end;
$$;

create or replace function private.delete_professional_fact(p_fact_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_fact public.professional_facts;
begin
  select * into v_fact from public.professional_facts f
  where f.id = p_fact_id and f.scope <> 'campaign' for update;
  if not found or not private.is_workspace_member(v_fact.workspace_id) then
    raise exception 'fact_not_found' using errcode = 'ZA404';
  end if;
  perform private.require_workspace_role(v_fact.workspace_id);
  delete from public.professional_facts f where f.id = p_fact_id;
  perform private.write_audit_log(v_fact.workspace_id, 'profile.fact_deleted', 'professional_fact',
    p_fact_id::text, jsonb_build_object('category', v_fact.category, 'source', v_fact.source));
end;
$$;

-- ---------------------------------------------------------------------------
-- RLS (read-only for members; every write goes through the functions above)
-- ---------------------------------------------------------------------------

alter table public.campaigns enable row level security;
alter table public.campaign_cvs enable row level security;
alter table public.campaign_context enable row level security;

create policy campaigns_select_member on public.campaigns
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy campaign_cvs_select_member on public.campaign_cvs
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy campaign_context_select_member on public.campaign_context
  for select to authenticated using (private.is_workspace_member(workspace_id));

do $$
declare
  t text;
begin
  foreach t in array array['campaigns', 'campaign_cvs', 'campaign_context']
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
      private.create_campaign(uuid, jsonb),
      private.update_campaign(uuid, jsonb),
      private.set_campaign_status(uuid, text),
      private.set_campaign_automation(uuid, text, integer, text[], text[]),
      private.delete_campaign(uuid, text),
      private.set_campaign_cvs(uuid, uuid[], uuid),
      private.add_campaign_context(uuid, text, text, timestamptz),
      private.update_campaign_context(uuid, text, text, timestamptz, boolean),
      private.delete_campaign_context(uuid),
      private.add_campaign_fact(uuid, text, jsonb),
      private.update_campaign_fact(uuid, jsonb),
      private.delete_campaign_fact(uuid),
      private.promote_campaign_fact(uuid),
      -- Re-created M4 operations keep their grants (create or replace keeps ACLs);
      -- granted again explicitly for clarity.
      private.update_professional_fact(uuid, jsonb),
      private.review_professional_fact(uuid, text),
      private.delete_professional_fact(uuid)
    to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;
