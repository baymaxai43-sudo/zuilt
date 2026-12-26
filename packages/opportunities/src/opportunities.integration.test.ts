/**
 * M8 database integration tests against a real Postgres (TEST_DATABASE_URL, a
 * THROWAWAY server; the suite creates and drops its own database). External providers
 * are TEST-ONLY simulated stand-ins. Covers grants and RLS for the new tables, the
 * manual discovery flow through the Postgres queue (claimed with the worker's own SQL
 * functions), deduplication, invalid listings, lease safety, rate limits, triage and
 * audit, campaign card counters, failure sync and access revocation.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createCampaign,
  createCampaignInput,
  getCampaign,
  setCampaignStatus,
} from '@zuilt/campaigns';
import { withUserContext, type Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import {
  acceptInvitation,
  createInvitation,
  createWorkspace,
  removeMember,
} from '@zuilt/workspaces';
import {
  UnconfiguredSearchProvider,
  type SearchError,
  type SearchProvider,
  type SearchResult,
} from './search';
import {
  listCampaignOpportunities,
  requestOpportunityDiscovery,
  setOpportunityStatus,
} from './service';
import {
  NO_PAGES,
  simulatedResult,
  TestOnlyPageFetcher,
  TestOnlySimulatedSearchProvider,
} from './testing';
import { createDiscoveryJobHandler, type OpportunityDeps } from './worker';
import type { ListingPageFetcher } from './pipeline';

const baseUrl = process.env.TEST_DATABASE_URL;
type Actor = { userId: string; email: string };

interface Claimed {
  id: string;
  type: string;
  payload: unknown;
  attempt: number;
  lease_token: string;
}

const RESULTS = [
  simulatedResult({ url: 'https://jobs.acme.com/1' }),
  simulatedResult({
    url: 'https://careers.globex.com/frontend-77',
    title: 'Frontend Developer - Globex - Lagos',
    snippet: 'Onsite in Lagos. Contract. Vue.',
  }),
  simulatedResult({
    url: 'https://www.indeed.com/q-frontend-jobs',
    title: '1,200 Frontend Developer jobs',
  }),
  simulatedResult({ url: 'https://badcorp.com/jobs/9', title: 'Frontend Developer at BadCorp' }),
  simulatedResult({ url: 'https://jobs.gone.com/2', title: 'Frontend Developer at Gone' }),
];

describe.skipIf(!baseUrl)('opportunity discovery (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let owner: Actor;
  let member: Actor;
  let outsider: Actor;
  let ws: string;
  let otherWs: string;
  let seq = 0;

  const actor = (u: { id: string; email: string }): Actor => ({ userId: u.id, email: u.email });
  const search = (answer: () => SearchResult[] | SearchError) =>
    new TestOnlySimulatedSearchProvider(answer);
  const pages = (): ListingPageFetcher =>
    new TestOnlyPageFetcher({
      'https://jobs.acme.com/1': {
        finalUrl: 'https://jobs.acme.com/1',
        title: 'Frontend Developer at Acme',
        text: 'Remote, full-time. React and TypeScript. Salary ₦700,000 per month.',
      },
      'https://jobs.gone.com/2': 'page_not_found',
    });
  const newCampaign = (a: Actor, over: Record<string, unknown> = {}) =>
    createCampaign(
      sql,
      a,
      ws,
      createCampaignInput.parse({
        name: `Campaign ${++seq}`,
        targetRole: 'Frontend Developer',
        targetLocation: 'Lagos',
        workArrangements: ['remote'],
        employmentTypes: ['full_time'],
        requiredSkills: ['React'],
        excludedCompanies: ['BadCorp'],
        ...over,
      }),
    );

  /** Claim with the worker's SQL, run the handler, report like PostgresJobSource does. */
  async function drain(deps: OpportunityDeps) {
    const handler = createDiscoveryJobHandler({ sql, deps: { ...deps, limits: { hostGapMs: 0 } } });
    const jobs = await sql<Claimed[]>`
      select * from private.claim_background_jobs('test-worker', 20, 60)`;
    const outcomes: string[] = [];
    for (const job of jobs) {
      const claimed = { ...job, leaseToken: job.lease_token };
      try {
        await handler.handle(claimed, { signal: new AbortController().signal, log: () => {} });
        await sql`select private.complete_background_job(${job.id}, ${job.lease_token})`;
        outcomes.push('ok');
      } catch {
        const [r] = await sql<{ s: string }[]>`
          select private.fail_background_job(${job.id}, ${job.lease_token}, 'job_failed', 1) as s`;
        outcomes.push(`fail:${r!.s}`);
      }
    }
    return { jobs, outcomes };
  }

  const resetLimits = () =>
    sql`update public.opportunity_discovery_runs set created_at = now() - interval '2 days'`;

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'opportunities');
    sql = db.sql;
    owner = actor(await insertAuthUser(sql, { email: 'owner@m8.test' }));
    member = actor(await insertAuthUser(sql, { email: 'member@m8.test' }));
    outsider = actor(await insertAuthUser(sql, { email: 'outsider@m8.test' }));
    ws = (await createWorkspace(sql, owner, { name: 'Ada' })).workspaceId;
    otherWs = (await createWorkspace(sql, outsider, { name: 'Other' })).workspaceId;
    const inv = await createInvitation(sql, owner, ws, { email: member.email, role: 'member' });
    await acceptInvitation(sql, member, { token: inv.token });
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('grants: tables are read-only for members, RLS on, worker functions not granted', async () => {
    const tables = [
      'opportunities',
      'opportunity_sources',
      'opportunity_discovery_runs',
      'company_research',
    ];
    for (const table of tables) {
      for (const stmt of [
        `delete from public.${table}`,
        `update public.${table} set workspace_id = workspace_id`,
      ]) {
        await expect(withUserContext(sql, owner, (tx) => tx.unsafe(stmt))).rejects.toMatchObject({
          code: '42501',
        });
      }
    }
    const rls = await sql<{ relrowsecurity: boolean }[]>`
      select relrowsecurity from pg_class
      where relnamespace = 'public'::regnamespace and relname in ${sql(tables)}`;
    expect(rls).toHaveLength(4);
    expect(rls.every((r) => r.relrowsecurity)).toBe(true);
    const privs = await sql<{ fn: string; anon: boolean; authenticated: boolean }[]>`
      select p.oid::regprocedure::text as fn,
             has_function_privilege('anon', p.oid, 'execute') as anon,
             has_function_privilege('authenticated', p.oid, 'execute') as authenticated
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private'`;
    const byName = new Map(privs.map((r) => [r.fn.split('(')[0], r]));
    for (const granted of ['request_opportunity_discovery', 'set_opportunity_status']) {
      expect(byName.get(`private.${granted}`), granted).toMatchObject({
        anon: false,
        authenticated: true,
      });
    }
    for (const internal of [
      'begin_discovery_run',
      'record_discovered_opportunity',
      'finish_discovery_run',
      'abandon_discovery_run',
      'record_opportunity_match',
      'record_company_research',
      'opportunity_job_scope',
      'discovery_check_limits',
    ]) {
      expect(byName.get(`private.${internal}`), internal).toMatchObject({
        anon: false,
        authenticated: false,
      });
    }
  });

  it('discovers real listings through the queue, with sources, matches and counters', async () => {
    const campaign = await newCampaign(member);
    const run = await requestOpportunityDiscovery(sql, member, ws, campaign.id);
    expect(run).toMatchObject({ status: 'queued', trigger: 'manual', campaignId: campaign.id });
    await expect(requestOpportunityDiscovery(sql, owner, ws, campaign.id)).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'discovery_in_progress' },
    });

    const provider = search(() => RESULTS);
    const { outcomes } = await drain({ search: provider, pages: pages() });
    expect(outcomes).toEqual(['ok']);
    expect(provider.queries).toHaveLength(3);

    const list = await listCampaignOpportunities(sql, owner, ws, campaign.id);
    expect(list.latestRun).toMatchObject({
      id: run.id,
      status: 'completed',
      searchProvider: 'serper',
      counts: { new: 2, excluded: 1, invalid: 2 },
      invalidReasons: { not_a_listing: 1, page_not_found: 1 },
    });
    // Each of the 3 queries returned the same listings: the repeats are duplicates.
    expect(list.latestRun!.counts.duplicates).toBe(10);
    expect(list.opportunities.map((o) => o.company)).toEqual(['Acme', 'Globex']);
    const [acme, globex] = list.opportunities;
    expect(acme).toMatchObject({
      title: 'Frontend Developer',
      sourceUrl: 'https://jobs.acme.com/1',
      sourceHost: 'jobs.acme.com',
      sourceProvider: 'serper',
      retrievedVia: 'listing_page',
      verification: 'verified',
      salaryText: '₦700,000 per month',
      status: 'new',
      seenCount: 1,
      sources: [{ url: 'https://jobs.acme.com/1', provider: 'serper' }],
      match: { method: 'rules', explanation: { label: 'Rule-based estimate' } },
    });
    expect(Date.parse(acme!.fetchedAt)).toBeLessThanOrEqual(Date.now());
    // Globex's page was not in the fetcher → kept as an unverified search result.
    expect(globex).toMatchObject({
      verification: 'unverified',
      verificationNote: 'fetch_failed',
      workArrangement: 'onsite',
      employmentType: 'contract',
    });
    expect(acme!.match!.score).toBeGreaterThan(globex!.match!.score);

    const card = await getCampaign(sql, owner, ws, campaign.id);
    expect(card.progress.opportunitiesDiscovered).toBe(2);
    expect(card.progress.lastExecutionAt).not.toBeNull();
    const audit = await sql<{ action: string }[]>`
      select action from public.audit_logs
      where action like 'opportunity.%' and (target_id = ${campaign.id} or target_id = ${run.id})
      order by created_at`;
    expect(audit.map((a) => a.action)).toEqual([
      'opportunity.discovery_requested',
      'opportunity.discovery_finished',
    ]);

    // A second run finds the same listings again: duplicates, nothing stored twice.
    await requestOpportunityDiscovery(sql, member, ws, campaign.id);
    await drain({
      search: search(() => [
        simulatedResult({ url: 'https://jobs.acme.com/1?utm_source=x' }),
        simulatedResult({
          url: 'https://mirror.jobs.net/acme-frontend',
          title: 'Frontend Developer at Acme Ltd',
        }),
      ]),
      pages: NO_PAGES,
    });
    const again = await listCampaignOpportunities(sql, owner, ws, campaign.id);
    expect(again.latestRun!.counts).toMatchObject({ new: 0 });
    expect(again.opportunities).toHaveLength(2);
    const acmeAgain = again.opportunities.find((o) => o.company === 'Acme')!;
    expect(acmeAgain.seenCount).toBeGreaterThan(1);
    expect(acmeAgain.sources.map((s) => s.url)).toContain('https://mirror.jobs.net/acme-frontend');

    // Workspace isolation.
    await expect(listCampaignOpportunities(sql, outsider, ws, campaign.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      listCampaignOpportunities(sql, outsider, otherWs, campaign.id),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const leaked = await withUserContext(
      sql,
      outsider,
      (tx) => tx`select id from public.opportunities`,
    );
    expect(leaked).toEqual([]);
  });

  it('without a search provider the run says "not configured" and stores nothing', async () => {
    await resetLimits();
    const campaign = await newCampaign(owner);
    await requestOpportunityDiscovery(sql, owner, ws, campaign.id);
    await drain({ search: new UnconfiguredSearchProvider(), pages: NO_PAGES });
    const list = await listCampaignOpportunities(sql, owner, ws, campaign.id);
    expect(list.latestRun).toMatchObject({
      status: 'not_configured',
      errorReason: 'search_not_configured',
      searchProvider: 'none',
    });
    expect(list.opportunities).toEqual([]);
  });

  it('triage: members shortlist and dismiss; changes are audited and checked', async () => {
    await resetLimits();
    const campaign = await newCampaign(owner);
    await requestOpportunityDiscovery(sql, owner, ws, campaign.id);
    await drain({ search: search(() => RESULTS.slice(0, 1)), pages: NO_PAGES });
    const [opp] = (await listCampaignOpportunities(sql, owner, ws, campaign.id)).opportunities;
    const shortlisted = await setOpportunityStatus(sql, member, ws, opp!.id, 'shortlisted');
    expect(shortlisted.status).toBe('shortlisted');
    await setOpportunityStatus(sql, member, ws, opp!.id, 'dismissed');
    expect((await listCampaignOpportunities(sql, owner, ws, campaign.id)).opportunities).toEqual(
      [],
    );
    expect(
      (await listCampaignOpportunities(sql, owner, ws, campaign.id, { filter: 'dismissed' }))
        .opportunities,
    ).toHaveLength(1);
    const audit = await sql`
      select 1 from public.audit_logs where action = 'opportunity.status_changed' and target_id = ${opp!.id}`;
    expect(audit).toHaveLength(2);
    await expect(
      setOpportunityStatus(sql, outsider, otherWs, opp!.id, 'new'),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      withUserContext(
        sql,
        owner,
        (tx) => tx`select private.set_opportunity_status(${opp!.id}, 'applied')`,
      ),
    ).rejects.toMatchObject({ message: 'invalid_opportunity' });
    await setCampaignStatus(sql, owner, ws, campaign.id, 'archive');
    await expect(setOpportunityStatus(sql, owner, ws, opp!.id, 'new')).rejects.toMatchObject({
      details: { reason: 'campaign_archived' },
    });
  });

  it('rate limits discovery requests and refuses paused campaigns', async () => {
    await resetLimits();
    const campaign = await newCampaign(owner);
    await setCampaignStatus(sql, owner, ws, campaign.id, 'pause');
    await expect(requestOpportunityDiscovery(sql, owner, ws, campaign.id)).rejects.toMatchObject({
      details: { reason: 'campaign_not_active' },
    });
    await setCampaignStatus(sql, owner, ws, campaign.id, 'resume');
    for (let i = 0; i < 10; i++) {
      await sql`
        insert into public.opportunity_discovery_runs (workspace_id, campaign_id, requested_by, trigger, status, finished_at)
        values (${ws}, ${campaign.id}, ${owner.userId}, 'manual', 'completed', now())`;
    }
    await expect(requestOpportunityDiscovery(sql, owner, ws, campaign.id)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      details: { reason: 'discovery_rate_limited' },
    });
    for (let i = 0; i < 20; i++) {
      await sql`
        insert into public.opportunity_discovery_runs (workspace_id, campaign_id, requested_by, trigger, status, finished_at)
        values (${ws}, ${campaign.id}, ${null}, 'manual', 'completed', now())`;
    }
    await expect(requestOpportunityDiscovery(sql, member, ws, campaign.id)).rejects.toMatchObject({
      details: { reason: 'workspace_discovery_rate_limited' },
    });
    await expect(requestOpportunityDiscovery(sql, outsider, ws, campaign.id)).rejects.toMatchObject(
      {
        code: 'NOT_FOUND',
      },
    );
  });

  it('results are written only under the job lease; members cannot forge them', async () => {
    await resetLimits();
    const campaign = await newCampaign(owner);
    const run = await requestOpportunityDiscovery(sql, owner, ws, campaign.id);
    const [job] = await sql<Claimed[]>`select * from private.claim_background_jobs('w', 1, 60)`;
    const listing = {
      title: 'Frontend Developer',
      urlKey: 'x.com/1',
      sourceUrl: 'https://x.com/1',
      applicationUrl: 'https://x.com/1',
      sourceHost: 'x.com',
      provider: 'serper',
      retrievedVia: 'search_result',
      verification: 'unverified',
      fetchedAt: new Date().toISOString(),
    };
    await expect(
      sql`select private.record_discovered_opportunity(${job!.id}, ${crypto.randomUUID()}, ${run.id}, ${sql.json(listing)})`,
    ).rejects.toMatchObject({ message: 'lease_lost' });
    await expect(
      withUserContext(
        sql,
        owner,
        (tx) =>
          tx`select private.record_discovered_opportunity(${job!.id}, ${job!.lease_token}, ${run.id}, ${tx.json(listing)})`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
    // Fields the database refuses (bad URL, future fetch time) are rejected, not stored.
    for (const bad of [
      { ...listing, sourceUrl: 'javascript:alert(1)' },
      { ...listing, fetchedAt: '2999-01-01T00:00:00Z' },
      { ...listing, workArrangement: 'moon' },
    ]) {
      await expect(
        sql`select private.record_discovered_opportunity(${job!.id}, ${job!.lease_token}, ${run.id}, ${sql.json(bad)})`,
      ).rejects.toMatchObject({ message: 'invalid_opportunity' });
    }
    await sql`select private.fail_background_job(${job!.id}, ${job!.lease_token}, 'job_failed', 1)`;
  });

  it('a job that keeps failing fails its run; a requester who lost access stops it', async () => {
    await resetLimits();
    await sql`update public.background_jobs set status = 'cancelled', finished_at = now(), lease_token = null, locked_until = null where status in ('queued', 'running')`;
    const campaign = await newCampaign(owner);
    const run = await requestOpportunityDiscovery(sql, owner, ws, campaign.id);
    const broken: SearchProvider = {
      name: 'serper',
      isConfigured: () => true,
      search: () => Promise.reject(new Error('provider exploded')),
    };
    expect((await drain({ search: broken, pages: NO_PAGES })).outcomes).toEqual(['fail:queued']);
    let [row] = await sql<
      { status: string }[]
    >`select status from public.opportunity_discovery_runs where id = ${run.id}`;
    expect(row!.status).toBe('queued');
    await sql`update public.background_jobs set run_after = now() where status = 'queued'`;
    expect((await drain({ search: broken, pages: NO_PAGES })).outcomes).toEqual(['fail:failed']);
    [row] = await sql<{ status: string; error_reason: string }[]>`
      select status, error_reason from public.opportunity_discovery_runs where id = ${run.id}`;
    expect(row).toMatchObject({ status: 'failed', error_reason: 'job_failed' });

    // The member who asked is removed before the worker gets to the job.
    await resetLimits();
    const mine = await newCampaign(member);
    const run2 = await requestOpportunityDiscovery(sql, member, ws, mine.id);
    await removeMember(sql, owner, ws, member.userId);
    const provider = search(() => RESULTS);
    expect((await drain({ search: provider, pages: NO_PAGES })).outcomes).toEqual(['ok']);
    expect(provider.queries).toEqual([]);
    const [r2] = await sql<{ status: string; error_reason: string }[]>`
      select status, error_reason from public.opportunity_discovery_runs where id = ${run2.id}`;
    expect(r2).toMatchObject({ status: 'failed', error_reason: 'access_revoked' });
  });
});
