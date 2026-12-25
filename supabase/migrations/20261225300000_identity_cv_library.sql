-- M4 — Professional identity and CV library.
--
-- Tables (all with RLS, readable by workspace members only, NO direct write grants):
--   professional_identities  one per workspace (the persona used for opportunity seeking)
--   professional_facts       every fact about that identity, with source, scope,
--                            confidence (AI only), evidence and verification status
--   cvs / cv_versions        CV library; every upload is a new immutable version
--                            whose file lives in the PRIVATE `cv-files` bucket
--   portfolio_sources        portfolio URLs, fetch/extraction state, reuse consent
--   portfolio_projects       projects extracted from a portfolio (suggested until a
--                            user confirms them)
--
-- Write path: private.* SECURITY DEFINER functions (empty search_path) that check
-- auth.uid(), workspace membership and role, keep state machines consistent and
-- write audit entries — the same pattern as M2/M3.
--
-- Fact verification (spec §3.3, §6.4):
--   user_provided            typed in by a user                (source = user)
--   ai_extracted_unverified  proposed by extraction, unreviewed (confidence required)
--   user_verified            AI-proposed, then accepted or corrected by a user
-- A rejected suggestion keeps verification_status = ai_extracted_unverified and gets
-- rejected_at, so it stays traceable but never counts as profile information.
--
-- Permission matrix (non-members: ZA404; wrong role: ZA403):
--   view profile, facts, CVs, portfolio                       all members
--   add/edit/review facts, upload CVs and versions, rename,
--   describe, extract, add portfolio sources, fetch, review    all members
--   delete a CV / portfolio source                            owner, admin, or its creator
--   authorise reuse of portfolio information across campaigns owner, admin
--
-- New error reasons: ZA404 cv_not_found / cv_version_not_found / fact_not_found /
--   portfolio_source_not_found / portfolio_project_not_found
--   ZA409 upload_not_pending / upload_expired / version_not_ready / extraction_in_progress /
--   extraction_not_running / fact_already_reviewed / portfolio_source_exists /
--   portfolio_fetch_in_progress / portfolio_project_duplicate / limit_reached
--   ZA422 invalid_fact / invalid_cv / invalid_upload / invalid_portfolio_url / invalid_extraction

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.professional_identities (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null unique references public.workspaces (id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id)
);

create table public.cvs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 120 and title = btrim(title)),
  description text check (description is null or char_length(description) between 1 and 2000),
  -- Professional roles this CV targets ("Backend engineer"). Campaign association is
  -- a separate join table added in M5 (campaign_cvs), not a column here.
  target_roles text[] not null default '{}'
    check (cardinality(target_roles) <= 10 and array_position(target_roles, null) is null),
  current_version_id uuid,
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, workspace_id)
);
create index cvs_workspace_idx on public.cvs (workspace_id, created_at desc);

create table public.cv_versions (
  id uuid primary key default gen_random_uuid(),
  cv_id uuid not null,
  workspace_id uuid not null,
  version_number integer not null check (version_number > 0),
  storage_bucket text not null default 'cv-files' check (storage_bucket = 'cv-files'),
  storage_path text not null unique check (char_length(storage_path) between 1 and 300),
  original_filename text not null check (char_length(original_filename) between 1 and 255),
  mime_type text not null check (mime_type in (
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  )),
  declared_size_bytes bigint not null check (declared_size_bytes between 1 and 10485760),
  size_bytes bigint check (size_bytes is null or size_bytes between 1 and 10485760),
  sha256 bytea check (sha256 is null or octet_length(sha256) = 32),
  upload_status text not null default 'pending_upload'
    check (upload_status in ('pending_upload', 'uploaded', 'rejected')),
  upload_error text check (upload_error is null or upload_error ~ '^[a-z_]{1,64}$'),
  upload_expires_at timestamptz not null,
  uploaded_at timestamptz,
  extraction_status text not null default 'not_started'
    check (extraction_status in ('not_started', 'text_extracted', 'text_failed', 'processing',
                                 'succeeded', 'failed')),
  extraction_error text check (extraction_error is null or extraction_error ~ '^[a-z_]{1,64}$'),
  extracted_text text check (extracted_text is null or char_length(extracted_text) <= 200000),
  extraction_started_at timestamptz,
  extracted_at timestamptz,
  extraction_model text check (extraction_model is null or char_length(extraction_model) <= 100),
  extracted_fact_count integer check (extracted_fact_count is null or extracted_fact_count >= 0),
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (cv_id, version_number),
  foreign key (cv_id, workspace_id) references public.cvs (id, workspace_id) on delete cascade,
  constraint cv_versions_uploaded_fields check (
    upload_status <> 'uploaded' or (size_bytes is not null and sha256 is not null and uploaded_at is not null)
  ),
  constraint cv_versions_extraction_needs_upload check (
    extraction_status = 'not_started' or upload_status = 'uploaded'
  )
);
create index cv_versions_cv_idx on public.cv_versions (cv_id, version_number desc);
create index cv_versions_workspace_idx on public.cv_versions (workspace_id);

alter table public.cvs
  add constraint cvs_current_version_fk foreign key (current_version_id)
  references public.cv_versions (id) on delete set null deferrable initially deferred;

create table public.portfolio_sources (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  url text not null check (char_length(url) between 8 and 2048 and url ~ '^https?://'),
  host text not null check (char_length(host) between 1 and 253),
  status text not null default 'added'
    check (status in ('added', 'fetching', 'fetched', 'extracted', 'failed', 'blocked')),
  last_error text check (last_error is null or last_error ~ '^[a-z_]{1,64}$'),
  final_url text check (final_url is null or char_length(final_url) <= 2048),
  -- Fetched page text. UNTRUSTED external content: only ever passed to the model as
  -- delimited data, never as instructions (see packages/identity/src/extraction).
  fetched_text text check (fetched_text is null or char_length(fetched_text) <= 100000),
  content_sha256 bytea check (content_sha256 is null or octet_length(content_sha256) = 32),
  fetch_started_at timestamptz,
  fetched_at timestamptz,
  extracted_at timestamptz,
  extraction_model text check (extraction_model is null or char_length(extraction_model) <= 100),
  -- Spec §7: reuse across campaigns only after explicit authorisation.
  reuse_authorized boolean not null default false,
  reuse_authorized_by uuid references public.users (id) on delete set null,
  reuse_authorized_at timestamptz,
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, url),
  unique (id, workspace_id)
);

create table public.portfolio_projects (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  source_id uuid not null,
  name text not null check (char_length(name) between 1 and 200 and name = btrim(name)),
  description text check (description is null or char_length(description) <= 2000),
  url text check (url is null or (char_length(url) <= 2048 and url ~ '^https?://')),
  technologies text[] not null default '{}' check (cardinality(technologies) <= 30),
  role text check (role is null or char_length(role) <= 200),
  evidence text check (evidence is null or char_length(evidence) <= 1000),
  confidence numeric(3, 2) check (confidence is null or confidence between 0 and 1),
  status text not null default 'suggested' check (status in ('suggested', 'confirmed', 'rejected')),
  duplicate_of uuid references public.portfolio_projects (id) on delete set null,
  reviewed_by uuid references public.users (id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (source_id, workspace_id)
    references public.portfolio_sources (id, workspace_id) on delete cascade
);
create index portfolio_projects_source_idx on public.portfolio_projects (source_id);
create unique index portfolio_projects_confirmed_name_idx
  on public.portfolio_projects (workspace_id, lower(name)) where status = 'confirmed';

create table public.professional_facts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  identity_id uuid not null,
  category text not null check (category in (
    'name', 'headline', 'summary', 'contact', 'skill', 'experience', 'education',
    'certification', 'project', 'achievement', 'link', 'career_preference',
    'employment_preference', 'experience_level', 'language'
  )),
  value jsonb not null check (jsonb_typeof(value) = 'object' and pg_column_size(value) <= 8192),
  source text not null check (source in ('user', 'cv', 'portfolio')),
  source_cv_version_id uuid references public.cv_versions (id) on delete set null,
  source_portfolio_source_id uuid references public.portfolio_sources (id) on delete set null,
  -- Human-readable snapshot of the source ("Backend CV · v2 · cv.pdf") that survives
  -- deletion of the source record, so facts stay traceable.
  source_label text check (source_label is null or char_length(source_label) <= 300),
  -- Spec §6.3. Campaign scope (with a campaign FK) arrives in M5; nothing here is
  -- ever promoted automatically from a campaign into the identity.
  scope text not null default 'professional_identity'
    check (scope in ('workspace', 'professional_identity')),
  verification_status text not null
    check (verification_status in ('user_provided', 'ai_extracted_unverified', 'user_verified')),
  confidence numeric(3, 2) check (confidence is null or confidence between 0 and 1),
  -- Verbatim quote from the source that supports an extracted fact.
  evidence text check (evidence is null or char_length(evidence) <= 1000),
  -- The value as originally extracted, kept when a user corrects it.
  original_value jsonb check (original_value is null or jsonb_typeof(original_value) = 'object'),
  review_after timestamptz,
  reviewed_by uuid references public.users (id) on delete set null,
  reviewed_at timestamptz,
  rejected_at timestamptz,
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (identity_id, workspace_id)
    references public.professional_identities (id, workspace_id) on delete cascade,
  constraint professional_facts_user_source check (
    (source = 'user') = (verification_status = 'user_provided')
  ),
  constraint professional_facts_user_no_confidence check (source <> 'user' or confidence is null),
  constraint professional_facts_unverified_confidence check (
    verification_status <> 'ai_extracted_unverified' or confidence is not null
  ),
  constraint professional_facts_reject_only_unverified check (
    rejected_at is null or verification_status = 'ai_extracted_unverified'
  ),
  constraint professional_facts_source_ref check (
    (source <> 'cv' or source_portfolio_source_id is null)
    and (source <> 'portfolio' or source_cv_version_id is null)
    and (source <> 'user' or (source_cv_version_id is null and source_portfolio_source_id is null))
  )
);
create index professional_facts_identity_idx
  on public.professional_facts (identity_id, category, created_at);
create index professional_facts_cv_version_idx
  on public.professional_facts (source_cv_version_id) where source_cv_version_id is not null;
create index professional_facts_portfolio_idx
  on public.professional_facts (source_portfolio_source_id) where source_portfolio_source_id is not null;

create trigger professional_identities_set_updated_at before update on public.professional_identities
  for each row execute function private.set_updated_at();
create trigger cvs_set_updated_at before update on public.cvs
  for each row execute function private.set_updated_at();
create trigger cv_versions_set_updated_at before update on public.cv_versions
  for each row execute function private.set_updated_at();
create trigger portfolio_sources_set_updated_at before update on public.portfolio_sources
  for each row execute function private.set_updated_at();
create trigger portfolio_projects_set_updated_at before update on public.portfolio_projects
  for each row execute function private.set_updated_at();
create trigger professional_facts_set_updated_at before update on public.professional_facts
  for each row execute function private.set_updated_at();

-- ---------------------------------------------------------------------------
-- Internal helpers (never granted to API roles)
-- ---------------------------------------------------------------------------

-- Caller's role in the workspace. ZA404 for non-members (and unknown ids), ZA403
-- when the role is not in p_allowed.
create or replace function private.require_workspace_role(
  p_workspace_id uuid,
  p_allowed public.workspace_role[] default array['owner', 'admin', 'member']::public.workspace_role[]
)
returns public.workspace_role
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_user();
  v_role public.workspace_role;
begin
  select m.role into v_role from public.workspace_members m
  where m.workspace_id = p_workspace_id and m.user_id = v_uid;
  if v_role is null then
    raise exception 'workspace_not_found' using errcode = 'ZA404';
  end if;
  if not (v_role = any (p_allowed)) then
    raise exception 'forbidden' using errcode = 'ZA403';
  end if;
  return v_role;
end;
$$;

create or replace function private.ensure_professional_identity(p_workspace_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  insert into public.professional_identities (workspace_id) values (p_workspace_id)
  on conflict (workspace_id) do nothing;
  select i.id into v_id from public.professional_identities i where i.workspace_id = p_workspace_id;
  return v_id;
end;
$$;

-- Facts arriving from extraction: [{category, value, confidence, evidence}, ...].
-- Inserts them as ai_extracted_unverified, skipping values the identity already has
-- (including rejected and corrected ones). Returns the number inserted.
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
    -- Skip values already known, already rejected by a user, or already corrected
    -- by a user (the corrected-from value is in original_value): no nagging.
    if exists (
      select 1 from public.professional_facts f
      where f.identity_id = v_identity and f.category = v_fact ->> 'category'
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

-- ---------------------------------------------------------------------------
-- Professional facts
-- ---------------------------------------------------------------------------

create or replace function private.add_professional_fact(
  p_workspace_id uuid,
  p_category text,
  p_value jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_identity uuid;
  v_id uuid;
begin
  perform private.require_workspace_role(p_workspace_id);
  if p_value is null or jsonb_typeof(p_value) <> 'object' then
    raise exception 'invalid_fact' using errcode = 'ZA422';
  end if;
  if (select count(*) from public.professional_facts f where f.workspace_id = p_workspace_id) >= 1000 then
    raise exception 'limit_reached' using errcode = 'ZA409';
  end if;
  v_identity := private.ensure_professional_identity(p_workspace_id);
  begin
    insert into public.professional_facts (
      workspace_id, identity_id, category, value, source, verification_status, created_by
    ) values (p_workspace_id, v_identity, p_category, p_value, 'user', 'user_provided', auth.uid())
    returning id into v_id;
  exception when check_violation then
    raise exception 'invalid_fact' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(p_workspace_id, 'profile.fact_added', 'professional_fact',
    v_id::text, jsonb_build_object('category', p_category));
  return v_id;
end;
$$;

-- Edit a fact. Editing an AI-extracted fact makes it user_verified and keeps the
-- extracted value in original_value.
create or replace function private.update_professional_fact(p_fact_id uuid, p_value jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_fact public.professional_facts;
begin
  select * into v_fact from public.professional_facts f where f.id = p_fact_id for update;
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

-- Accept or reject an AI-extracted, still unverified fact.
create or replace function private.review_professional_fact(p_fact_id uuid, p_decision text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_fact public.professional_facts;
begin
  select * into v_fact from public.professional_facts f where f.id = p_fact_id for update;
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
  select * into v_fact from public.professional_facts f where f.id = p_fact_id for update;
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
-- CV library
-- ---------------------------------------------------------------------------

-- Start an upload: creates the CV (when p_cv_id is null) and a pending version.
-- The object path is decided here, never by the client.
create or replace function private.create_cv_upload(
  p_workspace_id uuid,
  p_cv_id uuid,
  p_title text,
  p_filename text,
  p_mime_type text,
  p_declared_size bigint,
  p_expires_at timestamptz
)
returns table (cv_id uuid, version_id uuid, version_number integer, storage_path text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cv uuid := p_cv_id;
  v_version uuid := gen_random_uuid();
  v_number integer;
  v_ext text;
  v_path text;
  v_title text := btrim(coalesce(p_title, ''));
begin
  perform private.require_workspace_role(p_workspace_id);
  if p_mime_type = 'application/pdf' then
    v_ext := 'pdf';
  elsif p_mime_type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' then
    v_ext := 'docx';
  else
    raise exception 'invalid_upload' using errcode = 'ZA422';
  end if;
  if p_declared_size is null or p_declared_size < 1 or p_declared_size > 10485760
     or p_expires_at is null or p_expires_at <= now() or p_expires_at > now() + interval '1 hour'
     or char_length(coalesce(p_filename, '')) not between 1 and 255
     or p_filename ~ '[[:cntrl:]/\\]' then
    raise exception 'invalid_upload' using errcode = 'ZA422';
  end if;

  if v_cv is null then
    if char_length(v_title) not between 1 and 120 or v_title ~ '[[:cntrl:]]' then
      raise exception 'invalid_cv' using errcode = 'ZA422';
    end if;
    if (select count(*) from public.cvs c where c.workspace_id = p_workspace_id) >= 100 then
      raise exception 'limit_reached' using errcode = 'ZA409';
    end if;
    insert into public.cvs (workspace_id, title, created_by)
    values (p_workspace_id, v_title, auth.uid()) returning id into v_cv;
    v_number := 1;
  else
    -- Lock the CV so concurrent version uploads get distinct numbers.
    perform 1 from public.cvs c where c.id = v_cv and c.workspace_id = p_workspace_id for update;
    if not found then
      raise exception 'cv_not_found' using errcode = 'ZA404';
    end if;
    select coalesce(max(v.version_number), 0) + 1 into v_number
    from public.cv_versions v where v.cv_id = v_cv;
    if v_number > 50 then
      raise exception 'limit_reached' using errcode = 'ZA409';
    end if;
  end if;

  v_path := p_workspace_id::text || '/' || v_cv::text || '/' || v_version::text || '.' || v_ext;
  insert into public.cv_versions (
    id, cv_id, workspace_id, version_number, storage_path, original_filename, mime_type,
    declared_size_bytes, upload_expires_at, created_by
  ) values (
    v_version, v_cv, p_workspace_id, v_number, v_path, p_filename, p_mime_type,
    p_declared_size, p_expires_at, auth.uid()
  );
  perform private.write_audit_log(p_workspace_id, 'cv.upload_started', 'cv_version',
    v_version::text, jsonb_build_object('cv_id', v_cv, 'version', v_number, 'mime_type', p_mime_type));
  return query select v_cv, v_version, v_number, v_path;
end;
$$;

-- Internal: lock a version and check the caller may act on it.
create or replace function private.lock_cv_version(p_version_id uuid)
returns public.cv_versions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.cv_versions;
begin
  select * into v_row from public.cv_versions v where v.id = p_version_id for update;
  if not found or not private.is_workspace_member(v_row.workspace_id) then
    raise exception 'cv_version_not_found' using errcode = 'ZA404';
  end if;
  perform private.require_workspace_role(v_row.workspace_id);
  return v_row;
end;
$$;

-- The server verified the stored object (size, magic bytes, hash): mark it uploaded
-- and make it the CV's current version when it is the newest uploaded one.
create or replace function private.complete_cv_upload(
  p_version_id uuid,
  p_size_bytes bigint,
  p_sha256 bytea
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.cv_versions := private.lock_cv_version(p_version_id);
begin
  if v_row.upload_status <> 'pending_upload' then
    raise exception 'upload_not_pending' using errcode = 'ZA409';
  end if;
  if p_size_bytes is null or p_size_bytes < 1 or p_size_bytes > 10485760
     or p_sha256 is null or octet_length(p_sha256) <> 32 then
    raise exception 'invalid_upload' using errcode = 'ZA422';
  end if;
  update public.cv_versions v
  set upload_status = 'uploaded', size_bytes = p_size_bytes, sha256 = p_sha256,
      uploaded_at = now(), upload_error = null
  where v.id = p_version_id;
  update public.cvs c
  set current_version_id = p_version_id
  where c.id = v_row.cv_id
    and (c.current_version_id is null or v_row.version_number > (
      select cur.version_number from public.cv_versions cur where cur.id = c.current_version_id));
  perform private.write_audit_log(v_row.workspace_id, 'cv.version_uploaded', 'cv_version',
    p_version_id::text, jsonb_build_object('cv_id', v_row.cv_id, 'version', v_row.version_number));
  return p_version_id;
end;
$$;

create or replace function private.reject_cv_upload(p_version_id uuid, p_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.cv_versions := private.lock_cv_version(p_version_id);
begin
  if v_row.upload_status <> 'pending_upload' then
    raise exception 'upload_not_pending' using errcode = 'ZA409';
  end if;
  if p_reason is null or p_reason !~ '^[a-z_]{1,64}$' then
    raise exception 'invalid_upload' using errcode = 'ZA422';
  end if;
  update public.cv_versions v set upload_status = 'rejected', upload_error = p_reason
  where v.id = p_version_id;
  perform private.write_audit_log(v_row.workspace_id, 'cv.version_rejected', 'cv_version',
    p_version_id::text, jsonb_build_object('cv_id', v_row.cv_id, 'reason', p_reason));
  return p_version_id;
end;
$$;

-- Deterministic text extraction result (no AI): text, or a failure reason.
create or replace function private.record_cv_text(p_version_id uuid, p_text text, p_error text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.cv_versions := private.lock_cv_version(p_version_id);
begin
  if v_row.upload_status <> 'uploaded' or v_row.extraction_status not in ('not_started', 'text_failed') then
    raise exception 'version_not_ready' using errcode = 'ZA409';
  end if;
  if (p_text is null) = (p_error is null) or (p_error is not null and p_error !~ '^[a-z_]{1,64}$') then
    raise exception 'invalid_extraction' using errcode = 'ZA422';
  end if;
  update public.cv_versions v
  set extracted_text = p_text,
      extraction_status = case when p_text is null then 'text_failed' else 'text_extracted' end,
      extraction_error = p_error
  where v.id = p_version_id;
  return p_version_id;
end;
$$;

-- Claim a version for AI structuring. A run left in 'processing' longer than
-- p_stale_before may be reclaimed (crashed request).
create or replace function private.claim_cv_extraction(p_version_id uuid, p_stale_before timestamptz)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.cv_versions := private.lock_cv_version(p_version_id);
begin
  if v_row.extraction_status = 'processing' and v_row.extraction_started_at > p_stale_before then
    raise exception 'extraction_in_progress' using errcode = 'ZA409';
  end if;
  if v_row.extraction_status not in ('text_extracted', 'succeeded', 'failed', 'processing') then
    raise exception 'version_not_ready' using errcode = 'ZA409';
  end if;
  update public.cv_versions v
  set extraction_status = 'processing', extraction_started_at = now(), extraction_error = null
  where v.id = p_version_id;
  return p_version_id;
end;
$$;

-- Store a successful extraction atomically: earlier UNREVIEWED suggestions from this
-- version are replaced; accepted, corrected and rejected facts are never touched.
create or replace function private.record_cv_extraction(p_version_id uuid, p_facts jsonb, p_model text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.cv_versions := private.lock_cv_version(p_version_id);
  v_label text;
  v_count integer;
begin
  if v_row.extraction_status <> 'processing' then
    raise exception 'extraction_not_running' using errcode = 'ZA409';
  end if;
  select left(c.title || ' · v' || v_row.version_number || ' · ' || v_row.original_filename, 300)
  into v_label from public.cvs c where c.id = v_row.cv_id;
  delete from public.professional_facts f
  where f.source_cv_version_id = p_version_id
    and f.verification_status = 'ai_extracted_unverified' and f.rejected_at is null;
  begin
    v_count := private.insert_extracted_facts(v_row.workspace_id, 'cv', p_version_id, null, v_label, p_facts);
  exception when check_violation or not_null_violation or invalid_text_representation
                 or numeric_value_out_of_range then
    raise exception 'invalid_extraction' using errcode = 'ZA422';
  end;
  update public.cv_versions v
  set extraction_status = 'succeeded', extracted_at = now(), extraction_error = null,
      extraction_model = left(p_model, 100), extracted_fact_count = v_count
  where v.id = p_version_id;
  perform private.write_audit_log(v_row.workspace_id, 'cv.extraction_succeeded', 'cv_version',
    p_version_id::text, jsonb_build_object('cv_id', v_row.cv_id, 'facts', v_count));
  return v_count;
end;
$$;

create or replace function private.fail_cv_extraction(p_version_id uuid, p_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.cv_versions := private.lock_cv_version(p_version_id);
begin
  if v_row.extraction_status <> 'processing' then
    raise exception 'extraction_not_running' using errcode = 'ZA409';
  end if;
  if p_reason is null or p_reason !~ '^[a-z_]{1,64}$' then
    raise exception 'invalid_extraction' using errcode = 'ZA422';
  end if;
  update public.cv_versions v set extraction_status = 'failed', extraction_error = p_reason
  where v.id = p_version_id;
  perform private.write_audit_log(v_row.workspace_id, 'cv.extraction_failed', 'cv_version',
    p_version_id::text, jsonb_build_object('cv_id', v_row.cv_id, 'reason', p_reason));
  return p_version_id;
end;
$$;

-- Rename / describe / set roles. NULL keeps a field; an empty description clears it.
create or replace function private.update_cv(
  p_cv_id uuid,
  p_title text,
  p_description text,
  p_target_roles text[]
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cv public.cvs;
begin
  select * into v_cv from public.cvs c where c.id = p_cv_id for update;
  if not found or not private.is_workspace_member(v_cv.workspace_id) then
    raise exception 'cv_not_found' using errcode = 'ZA404';
  end if;
  perform private.require_workspace_role(v_cv.workspace_id);
  begin
    update public.cvs c
    set title = coalesce(btrim(p_title), c.title),
        description = case when p_description is null then c.description
                           else nullif(btrim(p_description), '') end,
        target_roles = coalesce(p_target_roles, c.target_roles)
    where c.id = p_cv_id;
  exception when check_violation then
    raise exception 'invalid_cv' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(v_cv.workspace_id, 'cv.updated', 'cv', p_cv_id::text,
    jsonb_build_object('title_changed', p_title is not null and btrim(p_title) <> v_cv.title));
  return p_cv_id;
end;
$$;

-- Delete a CV and all its versions. Returns the object paths for the caller to
-- remove from storage afterwards (the storage DELETE policy only allows removing
-- objects no cv_versions row references any more). Unreviewed suggestions extracted
-- from it are removed; accepted or corrected facts stay, with their source label.
create or replace function private.delete_cv(p_cv_id uuid)
returns table (storage_path text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cv public.cvs;
  v_role public.workspace_role;
  v_paths text[];
begin
  select * into v_cv from public.cvs c where c.id = p_cv_id for update;
  if not found or not private.is_workspace_member(v_cv.workspace_id) then
    raise exception 'cv_not_found' using errcode = 'ZA404';
  end if;
  v_role := private.require_workspace_role(v_cv.workspace_id);
  if v_role = 'member' and v_cv.created_by is distinct from auth.uid() then
    raise exception 'forbidden' using errcode = 'ZA403';
  end if;
  select coalesce(array_agg(v.storage_path), '{}') into v_paths
  from public.cv_versions v where v.cv_id = p_cv_id;
  delete from public.professional_facts f
  using public.cv_versions v
  where v.cv_id = p_cv_id and f.source_cv_version_id = v.id
    and f.verification_status = 'ai_extracted_unverified';
  delete from public.cvs c where c.id = p_cv_id;
  perform private.write_audit_log(v_cv.workspace_id, 'cv.deleted', 'cv', p_cv_id::text,
    jsonb_build_object('title', v_cv.title, 'versions', cardinality(v_paths)));
  return query select unnest(v_paths);
end;
$$;

-- ---------------------------------------------------------------------------
-- Portfolio
-- ---------------------------------------------------------------------------

-- The URL was validated and normalised by the server (scheme allowlist, no
-- credentials, public hostname); DNS is re-checked at fetch time.
create or replace function private.add_portfolio_source(p_workspace_id uuid, p_url text, p_host text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  perform private.require_workspace_role(p_workspace_id);
  if (select count(*) from public.portfolio_sources s where s.workspace_id = p_workspace_id) >= 20 then
    raise exception 'limit_reached' using errcode = 'ZA409';
  end if;
  begin
    insert into public.portfolio_sources (workspace_id, url, host, created_by)
    values (p_workspace_id, p_url, lower(p_host), auth.uid()) returning id into v_id;
  exception
    when unique_violation then
      raise exception 'portfolio_source_exists' using errcode = 'ZA409';
    when check_violation or not_null_violation then
      raise exception 'invalid_portfolio_url' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(p_workspace_id, 'portfolio.source_added', 'portfolio_source',
    v_id::text, jsonb_build_object('host', lower(p_host)));
  return v_id;
end;
$$;

create or replace function private.lock_portfolio_source(p_source_id uuid)
returns public.portfolio_sources
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.portfolio_sources;
begin
  select * into v_row from public.portfolio_sources s where s.id = p_source_id for update;
  if not found or not private.is_workspace_member(v_row.workspace_id) then
    raise exception 'portfolio_source_not_found' using errcode = 'ZA404';
  end if;
  perform private.require_workspace_role(v_row.workspace_id);
  return v_row;
end;
$$;

create or replace function private.claim_portfolio_source(p_source_id uuid, p_stale_before timestamptz)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.portfolio_sources := private.lock_portfolio_source(p_source_id);
begin
  if v_row.status = 'fetching' and v_row.fetch_started_at > p_stale_before then
    raise exception 'portfolio_fetch_in_progress' using errcode = 'ZA409';
  end if;
  update public.portfolio_sources s
  set status = 'fetching', fetch_started_at = now(), last_error = null
  where s.id = p_source_id;
  return p_source_id;
end;
$$;

-- Fetched content stored (extraction not run, e.g. AI not configured).
create or replace function private.record_portfolio_fetch(
  p_source_id uuid,
  p_final_url text,
  p_text text,
  p_sha256 bytea
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.portfolio_sources := private.lock_portfolio_source(p_source_id);
begin
  if v_row.status <> 'fetching' then
    raise exception 'extraction_not_running' using errcode = 'ZA409';
  end if;
  begin
    update public.portfolio_sources s
    set status = 'fetched', final_url = p_final_url, fetched_text = p_text,
        content_sha256 = p_sha256, fetched_at = now(), last_error = null
    where s.id = p_source_id;
  exception when check_violation then
    raise exception 'invalid_extraction' using errcode = 'ZA422';
  end;
  perform private.write_audit_log(v_row.workspace_id, 'portfolio.fetched', 'portfolio_source',
    p_source_id::text, jsonb_build_object('host', v_row.host));
  return p_source_id;
end;
$$;

-- Store extracted suggestions atomically (projects stay 'suggested' and facts stay
-- ai_extracted_unverified until a user confirms them). Earlier unreviewed
-- suggestions from this source are replaced.
create or replace function private.record_portfolio_extraction(
  p_source_id uuid,
  p_projects jsonb,
  p_facts jsonb,
  p_model text
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.portfolio_sources := private.lock_portfolio_source(p_source_id);
  v_project jsonb;
  v_count integer := 0;
begin
  if v_row.status <> 'fetching' then
    raise exception 'extraction_not_running' using errcode = 'ZA409';
  end if;
  if p_projects is null or jsonb_typeof(p_projects) <> 'array' or jsonb_array_length(p_projects) > 50 then
    raise exception 'invalid_extraction' using errcode = 'ZA422';
  end if;
  delete from public.portfolio_projects p where p.source_id = p_source_id and p.status = 'suggested';
  delete from public.professional_facts f
  where f.source_portfolio_source_id = p_source_id
    and f.verification_status = 'ai_extracted_unverified' and f.rejected_at is null;
  begin
    for v_project in select * from jsonb_array_elements(p_projects) loop
      insert into public.portfolio_projects (
        workspace_id, source_id, name, description, url, technologies, role, evidence, confidence,
        duplicate_of
      ) values (
        v_row.workspace_id, p_source_id, btrim(v_project ->> 'name'),
        nullif(v_project ->> 'description', ''), nullif(v_project ->> 'url', ''),
        coalesce(array(select jsonb_array_elements_text(coalesce(v_project -> 'technologies', '[]'::jsonb))), '{}'),
        nullif(v_project ->> 'role', ''), nullif(v_project ->> 'evidence', ''),
        (v_project ->> 'confidence')::numeric(3, 2),
        (select p.id from public.portfolio_projects p
         where p.workspace_id = v_row.workspace_id and p.status = 'confirmed'
           and lower(p.name) = lower(btrim(v_project ->> 'name')) limit 1)
      );
      v_count := v_count + 1;
    end loop;
    v_count := v_count + private.insert_extracted_facts(v_row.workspace_id, 'portfolio', null,
      p_source_id, left('Portfolio · ' || v_row.url, 300), coalesce(p_facts, '[]'::jsonb));
  exception when check_violation or not_null_violation or invalid_text_representation
                 or numeric_value_out_of_range then
    raise exception 'invalid_extraction' using errcode = 'ZA422';
  end;
  update public.portfolio_sources s
  set status = 'extracted', extracted_at = now(), extraction_model = left(p_model, 100), last_error = null
  where s.id = p_source_id;
  perform private.write_audit_log(v_row.workspace_id, 'portfolio.extracted', 'portfolio_source',
    p_source_id::text, jsonb_build_object('suggestions', v_count));
  return v_count;
end;
$$;

create or replace function private.fail_portfolio_source(p_source_id uuid, p_status text, p_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.portfolio_sources := private.lock_portfolio_source(p_source_id);
begin
  if v_row.status <> 'fetching' then
    raise exception 'extraction_not_running' using errcode = 'ZA409';
  end if;
  if p_status not in ('failed', 'blocked') or p_reason is null or p_reason !~ '^[a-z_]{1,64}$' then
    raise exception 'invalid_extraction' using errcode = 'ZA422';
  end if;
  -- Previously fetched content and confirmed information are kept.
  update public.portfolio_sources s
  set status = p_status, last_error = p_reason
  where s.id = p_source_id;
  perform private.write_audit_log(v_row.workspace_id, 'portfolio.fetch_failed', 'portfolio_source',
    p_source_id::text, jsonb_build_object('reason', p_reason, 'status', p_status));
  return p_source_id;
end;
$$;

-- Confirm (optionally with corrections) or reject a suggested project.
create or replace function private.review_portfolio_project(
  p_project_id uuid,
  p_decision text,
  p_edits jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.portfolio_projects;
begin
  select * into v_row from public.portfolio_projects p where p.id = p_project_id for update;
  if not found or not private.is_workspace_member(v_row.workspace_id) then
    raise exception 'portfolio_project_not_found' using errcode = 'ZA404';
  end if;
  perform private.require_workspace_role(v_row.workspace_id);
  if v_row.status <> 'suggested' then
    raise exception 'fact_already_reviewed' using errcode = 'ZA409';
  end if;
  if p_decision = 'reject' then
    update public.portfolio_projects p
    set status = 'rejected', reviewed_by = auth.uid(), reviewed_at = now()
    where p.id = p_project_id;
  elsif p_decision = 'confirm' then
    if p_edits is not null and jsonb_typeof(p_edits) <> 'object' then
      raise exception 'invalid_extraction' using errcode = 'ZA422';
    end if;
    begin
      update public.portfolio_projects p
      set status = 'confirmed', reviewed_by = auth.uid(), reviewed_at = now(), duplicate_of = null,
          name = coalesce(btrim(p_edits ->> 'name'), p.name),
          description = case when p_edits ? 'description' then nullif(p_edits ->> 'description', '') else p.description end,
          url = case when p_edits ? 'url' then nullif(p_edits ->> 'url', '') else p.url end,
          role = case when p_edits ? 'role' then nullif(p_edits ->> 'role', '') else p.role end,
          technologies = case when p_edits ? 'technologies'
            then array(select jsonb_array_elements_text(p_edits -> 'technologies')) else p.technologies end
      where p.id = p_project_id;
    exception
      when unique_violation then
        raise exception 'portfolio_project_duplicate' using errcode = 'ZA409';
      when check_violation or not_null_violation or invalid_parameter_value then
        raise exception 'invalid_extraction' using errcode = 'ZA422';
    end;
  else
    raise exception 'invalid_extraction' using errcode = 'ZA422';
  end if;
  perform private.write_audit_log(v_row.workspace_id,
    case p_decision when 'confirm' then 'portfolio.project_confirmed' else 'portfolio.project_rejected' end,
    'portfolio_project', p_project_id::text, '{}'::jsonb);
  return p_project_id;
end;
$$;

create or replace function private.set_portfolio_reuse(p_source_id uuid, p_authorized boolean)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.portfolio_sources := private.lock_portfolio_source(p_source_id);
begin
  perform private.require_workspace_role(v_row.workspace_id, array['owner', 'admin']::public.workspace_role[]);
  if p_authorized is null then
    raise exception 'invalid_portfolio_url' using errcode = 'ZA422';
  end if;
  update public.portfolio_sources s
  set reuse_authorized = p_authorized,
      reuse_authorized_by = case when p_authorized then auth.uid() end,
      reuse_authorized_at = case when p_authorized then now() end
  where s.id = p_source_id;
  if v_row.reuse_authorized is distinct from p_authorized then
    perform private.write_audit_log(v_row.workspace_id,
      case when p_authorized then 'portfolio.reuse_authorized' else 'portfolio.reuse_revoked' end,
      'portfolio_source', p_source_id::text, '{}'::jsonb);
  end if;
  return p_source_id;
end;
$$;

create or replace function private.delete_portfolio_source(p_source_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.portfolio_sources := private.lock_portfolio_source(p_source_id);
  v_role public.workspace_role := private.require_workspace_role(v_row.workspace_id);
begin
  if v_role = 'member' and v_row.created_by is distinct from auth.uid() then
    raise exception 'forbidden' using errcode = 'ZA403';
  end if;
  delete from public.professional_facts f
  where f.source_portfolio_source_id = p_source_id
    and f.verification_status = 'ai_extracted_unverified';
  delete from public.portfolio_sources s where s.id = p_source_id;
  perform private.write_audit_log(v_row.workspace_id, 'portfolio.source_deleted', 'portfolio_source',
    p_source_id::text, jsonb_build_object('host', v_row.host));
end;
$$;

-- ---------------------------------------------------------------------------
-- Storage policy helpers (object path: <workspace>/<cv>/<version>.<ext>)
-- ---------------------------------------------------------------------------

create or replace function private.cv_object_workspace(p_name text)
returns uuid
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_first text := split_part(coalesce(p_name, ''), '/', 1);
begin
  if v_first ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return v_first::uuid;
  end if;
  return null;
end;
$$;

-- Read: members of the workspace in the path. (Storage DELETE also evaluates the
-- SELECT policy, so this must cover unreferenced objects of the workspace too.)
create or replace function private.can_read_cv_object(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.is_workspace_member(private.cv_object_workspace(p_name));
$$;

-- Upload: only to the exact path of an unexpired pending version the caller started.
create or replace function private.can_upload_cv_object(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.is_workspace_member(private.cv_object_workspace(p_name))
    and exists (select 1 from public.cv_versions v
                where v.storage_path = p_name and v.upload_status = 'pending_upload'
                  and v.upload_expires_at > now() and v.created_by = (select auth.uid()));
$$;

-- Delete: a member of the workspace, and no live version references the object
-- (its CV was deleted, or the upload was rejected).
create or replace function private.can_delete_cv_object(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.is_workspace_member(private.cv_object_workspace(p_name))
    and not exists (select 1 from public.cv_versions v
                    where v.storage_path = p_name and v.upload_status <> 'rejected');
$$;

-- ---------------------------------------------------------------------------
-- RLS (read-only for members; every write goes through the functions above)
-- ---------------------------------------------------------------------------

alter table public.professional_identities enable row level security;
alter table public.professional_facts enable row level security;
alter table public.cvs enable row level security;
alter table public.cv_versions enable row level security;
alter table public.portfolio_sources enable row level security;
alter table public.portfolio_projects enable row level security;

create policy professional_identities_select_member on public.professional_identities
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy professional_facts_select_member on public.professional_facts
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy cvs_select_member on public.cvs
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy cv_versions_select_member on public.cv_versions
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy portfolio_sources_select_member on public.portfolio_sources
  for select to authenticated using (private.is_workspace_member(workspace_id));
create policy portfolio_projects_select_member on public.portfolio_projects
  for select to authenticated using (private.is_workspace_member(workspace_id));

do $$
declare
  t text;
begin
  foreach t in array array['professional_identities', 'professional_facts', 'cvs', 'cv_versions',
                           'portfolio_sources', 'portfolio_projects']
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
      private.add_professional_fact(uuid, text, jsonb),
      private.update_professional_fact(uuid, jsonb),
      private.review_professional_fact(uuid, text),
      private.delete_professional_fact(uuid),
      private.create_cv_upload(uuid, uuid, text, text, text, bigint, timestamptz),
      private.complete_cv_upload(uuid, bigint, bytea),
      private.reject_cv_upload(uuid, text),
      private.record_cv_text(uuid, text, text),
      private.claim_cv_extraction(uuid, timestamptz),
      private.record_cv_extraction(uuid, jsonb, text),
      private.fail_cv_extraction(uuid, text),
      private.update_cv(uuid, text, text, text[]),
      private.delete_cv(uuid),
      private.add_portfolio_source(uuid, text, text),
      private.claim_portfolio_source(uuid, timestamptz),
      private.record_portfolio_fetch(uuid, text, text, bytea),
      private.record_portfolio_extraction(uuid, jsonb, jsonb, text),
      private.fail_portfolio_source(uuid, text, text),
      private.review_portfolio_project(uuid, text, jsonb),
      private.set_portfolio_reuse(uuid, boolean),
      private.delete_portfolio_source(uuid),
      private.cv_object_workspace(text),
      private.can_read_cv_object(text),
      private.can_upload_cv_object(text),
      private.can_delete_cv_object(text)
    to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- Private storage bucket + policies (Supabase Storage; the CI shim mimics it)
-- ---------------------------------------------------------------------------

do $$
begin
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null then
    raise notice 'storage schema not present; CV bucket and policies skipped';
    return;
  end if;

  insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('cv-files', 'cv-files', false, 10485760, array[
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ])
  on conflict (id) do update
    set public = false, file_size_limit = excluded.file_size_limit,
        allowed_mime_types = excluded.allowed_mime_types;

  execute $p$
    create policy zuilt_cv_files_select on storage.objects for select to authenticated
    using (bucket_id = 'cv-files' and private.can_read_cv_object(name))
  $p$;
  execute $p$
    create policy zuilt_cv_files_insert on storage.objects for insert to authenticated
    with check (bucket_id = 'cv-files' and private.can_upload_cv_object(name))
  $p$;
  execute $p$
    create policy zuilt_cv_files_delete on storage.objects for delete to authenticated
    using (bucket_id = 'cv-files' and private.can_delete_cv_object(name))
  $p$;
  -- No UPDATE policy: stored versions are immutable (no overwrite / upsert).
end
$$;
