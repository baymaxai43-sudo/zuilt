-- One-flow upgrade, phase 4 — Find and email.
--
-- ZUILT finds jobs, gigs and local businesses for a chat's search (Serper web + places,
-- company pages through the guarded fetcher / Firecrawl), keeps the public contact email a
-- company shows on its own pages, ranks targets by fit, and writes a tailored email per target
-- (grounded M9 outreach draft) that is sent from the member's Gmail through the M10 queue.
--
-- Changes:
--   opportunities   + target_kind ('job' | 'gig' | 'business', default 'job'), contact_email
--                   (an email address seen on a page ZUILT opened, lower-cased), and
--                   contact_source_url (where it was seen). record_discovered_opportunity is
--                   re-created to store them (a duplicate keeps a newly found email).
--   workspaces      + daily_email_cap (default 20, 1..100), email_cap_set_by, email_cap_set_at.
--                   set_workspace_email_cap(workspace, cap): owners only; audited
--                   'workspace.email_cap_changed'.
--   approvals       guardrails, enforced for every new email approval (send_email, or
--                   submit_application to an email address), whoever or whatever asks:
--                     * no repeats: an address already emailed (or waiting) from this workspace
--                       is refused (ZA409 recipient_already_contacted);
--                     * one per company: a company (same name, or same company email domain)
--                       already emailed for another application is refused (ZA409
--                       company_already_contacted);
--                     * the workspace's daily cap: at most daily_email_cap applications get an
--                       email approval (incl. follow-ups) in 24 hours (ZA429
--                       daily_email_cap_reached).
--                   Follow-ups (send_followup) to the same person are exempt from the first two.
--   record_outreach_run(campaign, summary)   member: audits one find-and-email run
--                   ('campaign.outreach_run' with its counts).
--   request_due_campaign_runs(limit)   worker only: queues a daily search run (as the chat's
--                   owner) for every active campaign that belongs to a chat and has not run in
--                   20 hours, within the M8 discovery limits.
--
-- The opt-out line is added to every outreach email by the sender (packages/integrations
-- compose), outside the approved draft, so it can never be edited away.

-- ---------------------------------------------------------------------------
-- Opportunities: target kind and contact email
-- ---------------------------------------------------------------------------

alter table public.opportunities
  add column if not exists target_kind text not null default 'job'
    check (target_kind in ('job', 'gig', 'business')),
  add column if not exists contact_email text
    check (contact_email is null or (private.is_email_address(contact_email) and contact_email = lower(contact_email))),
  add column if not exists contact_source_url text
    check (contact_source_url is null or (contact_source_url ~ '^https?://' and char_length(contact_source_url) <= 2048));
create index if not exists opportunities_contact_idx
  on public.opportunities (campaign_id, match_score desc) where contact_email is not null;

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
  v_kind text := coalesce(nullif(p_listing ->> 'targetKind', ''), 'job');
  v_contact text := lower(nullif(btrim(p_listing ->> 'contactEmail'), ''));
  v_contact_source text := nullif(btrim(p_listing ->> 'contactSourceUrl'), '');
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
  if v_kind not in ('job', 'gig', 'business') then
    raise exception 'invalid_opportunity' using errcode = 'ZA422';
  end if;
  -- An address that is not an email, or a source that is not a web page, is dropped (never stored).
  if v_contact is not null and not private.is_email_address(v_contact) then
    v_contact := null;
  end if;
  if v_contact is null or v_contact_source is null or v_contact_source !~ '^https?://'
     or char_length(v_contact_source) > 2048 then
    v_contact_source := null;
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
        seen_count = o.seen_count + 1, last_seen_at = now(),
        -- A contact email found later (on a page opened this time) is kept.
        contact_email = coalesce(o.contact_email, v_contact),
        contact_source_url = case when o.contact_email is null and v_contact is not null
                                  then v_contact_source else o.contact_source_url end
      where o.id = v_existing;
      return jsonb_build_object('status', 'duplicate', 'id', v_existing);
    end if;

    insert into public.opportunities (
      workspace_id, campaign_id, discovery_run_id, title, company, description, location,
      work_arrangement, employment_type, salary_text, required_skills, deadline,
      application_url, source_url, source_host, source_provider, retrieved_via,
      verification, verification_note, fetched_at, url_key, fingerprint,
      target_kind, contact_email, contact_source_url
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
      v_fetched, v_url_key, v_fingerprint,
      v_kind, v_contact, v_contact_source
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


-- ---------------------------------------------------------------------------
-- Workspace email cap
-- ---------------------------------------------------------------------------

alter table public.workspaces
  add column if not exists daily_email_cap integer not null default 20
    check (daily_email_cap between 1 and 100),
  add column if not exists email_cap_set_by uuid references public.users (id) on delete set null,
  add column if not exists email_cap_set_at timestamptz;

create or replace function private.set_workspace_email_cap(p_workspace_id uuid, p_cap integer)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old integer;
begin
  perform private.require_workspace_role(p_workspace_id, array['owner']::public.workspace_role[]);
  if p_cap is null or p_cap < 1 or p_cap > 100 then
    raise exception 'invalid_email_cap' using errcode = 'ZA422';
  end if;
  select w.daily_email_cap into v_old from public.workspaces w where w.id = p_workspace_id for update;
  if v_old = p_cap then
    return;
  end if;
  update public.workspaces w set
    daily_email_cap = p_cap, email_cap_set_by = auth.uid(), email_cap_set_at = now()
  where w.id = p_workspace_id;
  perform private.write_audit_log(p_workspace_id, 'workspace.email_cap_changed', 'workspace',
    p_workspace_id::text, jsonb_build_object('from', v_old, 'to', p_cap));
end;
$$;

-- ---------------------------------------------------------------------------
-- Email guardrails on approvals
-- ---------------------------------------------------------------------------

-- A company name reduced for comparison ("Acme Ltd." → "acme").
create or replace function private.company_compare_key(p_name text)
returns text
language sql
immutable
set search_path = ''
as $$
  select nullif(regexp_replace(regexp_replace(
    regexp_replace(lower(coalesce(p_name, '')), '[^a-z0-9]+', ' ', 'g'),
    '(^| )(the|ltd|limited|inc|incorporated|llc|plc|co|corp|corporation|company|gmbh|sa|nig|nigeria)( |$)', ' ', 'g'),
    '\s+', '', 'g'), '');
$$;

-- The company part of an email address, or null for personal mail providers.
create or replace function private.company_email_domain(p_email text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_email is null or position('@' in p_email) = 0 then null
    when lower(split_part(p_email, '@', 2)) ~ '^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|aol|proton|protonmail|gmx|mail|zoho|yandex)\.' then null
    else lower(split_part(p_email, '@', 2))
  end;
$$;

create or replace function private.enforce_email_guardrails()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cap integer;
  v_used integer;
  v_company text;
  v_domain text;
begin
  if not (new.action_type = 'send_email'
          or (new.action_type = 'submit_application' and private.is_email_address(new.destination))
          or new.action_type = 'send_followup') then
    return new;
  end if;
  -- Serialise email approvals per workspace so the cap and the checks hold under concurrency.
  perform pg_advisory_xact_lock(hashtextextended('zuilt.email_guardrails.' || new.workspace_id::text, 0));

  if new.action_type <> 'send_followup' then
    -- No repeats: never the same address twice from this workspace.
    if exists (
      select 1 from public.approvals p
      where p.workspace_id = new.workspace_id and p.application_id <> new.application_id
        and p.action_type in ('send_email', 'submit_application')
        and p.status in ('pending', 'approved')
        and lower(p.destination) = lower(new.destination)
    ) then
      raise exception 'recipient_already_contacted' using errcode = 'ZA409';
    end if;
    -- One per company: the same company (name or company email domain) for another application.
    select private.company_compare_key(o.company) into v_company
    from public.applications a join public.opportunities o on o.id = a.opportunity_id
    where a.id = new.application_id;
    v_domain := private.company_email_domain(new.destination);
    if exists (
      select 1 from public.approvals p
      join public.applications a on a.id = p.application_id
      join public.opportunities o on o.id = a.opportunity_id
      where p.workspace_id = new.workspace_id and p.application_id <> new.application_id
        and p.action_type in ('send_email', 'submit_application')
        and p.status in ('pending', 'approved')
        and private.is_email_address(p.destination)
        and ((v_company is not null and private.company_compare_key(o.company) = v_company)
             or (v_domain is not null and private.company_email_domain(p.destination) = v_domain))
    ) then
      raise exception 'company_already_contacted' using errcode = 'ZA409';
    end if;
  end if;

  -- Daily cap: applications that got an email approval in the last 24 hours.
  select w.daily_email_cap into v_cap from public.workspaces w where w.id = new.workspace_id;
  select count(distinct p.application_id) into v_used
  from public.approvals p
  where p.workspace_id = new.workspace_id and p.application_id <> new.application_id
    and p.created_at > now() - interval '24 hours'
    and p.status not in ('rejected', 'cancelled', 'superseded')
    and (p.action_type in ('send_email', 'send_followup')
         or (p.action_type = 'submit_application' and private.is_email_address(p.destination)));
  if v_used >= coalesce(v_cap, 20) and not exists (
    select 1 from public.approvals p
    where p.application_id = new.application_id
      and p.created_at > now() - interval '24 hours'
      and p.status not in ('rejected', 'cancelled', 'superseded')
  ) then
    raise exception 'daily_email_cap_reached' using errcode = 'ZA429';
  end if;
  return new;
end;
$$;

drop trigger if exists approvals_email_guardrails on public.approvals;
create trigger approvals_email_guardrails
  before insert on public.approvals
  for each row execute function private.enforce_email_guardrails();

-- ---------------------------------------------------------------------------
-- Outreach runs: audit, daily scheduling
-- ---------------------------------------------------------------------------

create or replace function private.record_outreach_run(p_campaign_id uuid, p_summary jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_campaign public.campaigns;
begin
  select * into v_campaign from public.campaigns c where c.id = p_campaign_id;
  if not found or not private.is_workspace_member(v_campaign.workspace_id) then
    raise exception 'campaign_not_found' using errcode = 'ZA404';
  end if;
  if p_summary is null or jsonb_typeof(p_summary) <> 'object' or pg_column_size(p_summary) > 4096 then
    raise exception 'invalid_outreach' using errcode = 'ZA422';
  end if;
  perform private.write_audit_log(v_campaign.workspace_id, 'campaign.outreach_run', 'campaign',
    p_campaign_id::text, p_summary);
end;
$$;

-- Worker: queue today's search for every active chat campaign that has not run for 20 hours.
-- Runs as the chat's owner (who must still be a member). Returns how many were queued.
create or replace function private.request_due_campaign_runs(p_limit integer default 50)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row record;
  v_run_id uuid;
  v_job_id uuid;
  v_count integer := 0;
begin
  for v_row in
    select c.id as campaign_id, c.workspace_id, conv.owner_id
    from public.campaigns c
    join lateral (
      select x.owner_id from public.agent_conversations x
      where x.campaign_id = c.id order by x.created_at desc limit 1
    ) conv on true
    where c.status = 'active'
      and exists (select 1 from public.workspace_members m
                  where m.workspace_id = c.workspace_id and m.user_id = conv.owner_id)
      and not exists (select 1 from public.opportunity_discovery_runs r
                      where r.campaign_id = c.id
                        and (r.status in ('queued', 'running') or r.created_at > now() - interval '20 hours'))
    order by c.updated_at
    limit greatest(least(coalesce(p_limit, 50), 200), 1)
  loop
    begin
      perform private.discovery_check_limits(v_row.workspace_id, v_row.owner_id);
      insert into public.opportunity_discovery_runs (workspace_id, campaign_id, requested_by, trigger)
      values (v_row.workspace_id, v_row.campaign_id, v_row.owner_id, 'agent')
      returning id into v_run_id;
      insert into public.background_jobs (workspace_id, type, payload, idempotency_key, max_attempts)
      values (v_row.workspace_id, 'opportunity.discovery',
        jsonb_build_object('runId', v_run_id, 'campaignId', v_row.campaign_id),
        'opportunity.discovery:' || v_run_id::text, 2)
      returning id into v_job_id;
      update public.opportunity_discovery_runs r set job_id = v_job_id where r.id = v_run_id;
      perform private.write_audit_log(v_row.workspace_id, 'opportunity.discovery_scheduled',
        'campaign', v_row.campaign_id::text, jsonb_build_object('runId', v_run_id,
          'requestedBy', v_row.owner_id));
      v_count := v_count + 1;
    exception when sqlstate 'ZA429' or unique_violation then
      -- Over the discovery limits (or a run started meanwhile): try again next hour.
      null;
    end;
  end loop;
  return v_count;
end;
$$;

revoke execute on all functions in schema private from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function private.set_workspace_email_cap(uuid, integer) to authenticated;
    grant execute on function private.record_outreach_run(uuid, jsonb) to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on all functions in schema private to service_role;
  end if;
end
$$;
