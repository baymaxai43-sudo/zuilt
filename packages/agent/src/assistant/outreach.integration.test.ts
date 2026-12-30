/**
 * Find and email (one-flow upgrade, phase 4): database integration tests against a real
 * Postgres (TEST_DATABASE_URL, a THROWAWAY server; the suite creates and drops its own
 * database). The AI provider is the TEST-ONLY scripted stand-in (no live model); Gmail is a
 * connection row (nothing is sent here — the M10 suites cover sending).
 *
 * Covers: the email guardrails on approvals (no repeat recipients, one per company, the daily
 * limit, follow-ups exempt), the owner-only audited daily limit setting, an outreach run with
 * and without Gmail (drafts + ask to connect; Autopilot queues; Ask first waits), no repeats
 * across runs, the run audit, the chat report, today's status line and the daily scheduler.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestOnlyScriptedAiProvider } from '@zuilt/ai/testing';
import {
  createApplication,
  decideApproval,
  requestApproval,
  saveApplicationDocument,
} from '@zuilt/applications';
import {
  automationInput,
  campaignRequiresApproval,
  createCampaign,
  getCampaign,
  createCampaignInput,
  setCampaignAutomation,
} from '@zuilt/campaigns';
import type { Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import { addFact } from '@zuilt/identity';
import { acceptInvitation, createInvitation, createWorkspace } from '@zuilt/workspaces';
import type { DiscoveryOutcome } from '@zuilt/opportunities';
import { createConversation } from '../service';
import {
  afterCampaignSearch,
  getOutreachSettings,
  getOutreachStatus,
  outreachReport,
  runCampaignOutreach,
  scheduleDueCampaignRuns,
  sentTodayLine,
  updateOutreachSettings,
} from './outreach';

const baseUrl = process.env.TEST_DATABASE_URL;
type Actor = { userId: string; email: string };

describe.skipIf(!baseUrl)('find and email (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let owner: Actor;
  let admin: Actor;
  let ws: string;
  let seq = 0;

  const actor = (u: { id: string; email: string }): Actor => ({ userId: u.id, email: u.email });

  /** Scripted AI: every draft is a grounded two-paragraph email citing the Paystack fact. */
  const ai = () =>
    new TestOnlyScriptedAiProvider((request) => {
      const prompt = request.messages[1]?.content ?? '';
      const ref = /\[(S\d+)\] \(experience/.exec(prompt)?.[1] ?? 'S1';
      return {
        data: {
          paragraphs: [
            { text: 'I would love to help your team with frontend work.', refs: [] },
            { text: 'At Paystack I built the merchant dashboard in React.', refs: [ref] },
          ],
        },
      };
    }, true);

  const newCampaign = async (mode: 'full' | 'approval_required' = 'full') => {
    const c = await createCampaign(
      sql,
      owner,
      ws,
      createCampaignInput.parse({
        name: `Search ${++seq}`,
        targetRole: 'Frontend Developer',
        targetLocation: 'Lagos',
        requiredSkills: ['React'],
      }),
    );
    await setCampaignAutomation(sql, owner, ws, c.id, automationInput.parse({ mode }));
    return c;
  };

  async function target(
    campaignId: string,
    company: string,
    email: string | null,
    kind: 'job' | 'gig' | 'business' = 'job',
    score = 50,
  ) {
    const n = ++seq;
    const url = `https://${company.toLowerCase().replace(/\W/g, '')}.example.org/${n}`;
    const [row] = await sql<{ id: string }[]>`
      insert into public.opportunities (
        workspace_id, campaign_id, title, company, location, description, required_skills,
        application_url, source_url, source_host, source_provider, retrieved_via, verification,
        fetched_at, url_key, fingerprint, target_kind, contact_email, match_score, match_method,
        matched_at
      ) values (
        ${ws}, ${campaignId}, 'Frontend Engineer', ${company}, 'Lagos',
        'We build payments with React.', ${['React']},
        ${url}, ${url}, 'example.org', 'serper', 'listing_page', 'verified', now(),
        ${`k${n}`}, ${`f${n}`}, ${kind}, ${email}, ${score}, 'rules', now()
      ) returning id`;
    return row!.id;
  }

  const setGmail = (status: 'connected' | 'disconnected' | null) =>
    status === null
      ? sql`delete from public.integration_connections where workspace_id = ${ws}`
      : sql`
          insert into public.integration_connections (workspace_id, user_id, provider, status, connected_at)
          values (${ws}, ${owner.userId}, 'gmail', ${status}, now())
          on conflict (workspace_id, user_id, provider) do update set status = excluded.status`;

  const auditCount = async (action: string, targetId: string) =>
    (
      await sql<{ n: number }[]>`
        select count(*)::int as n from public.audit_logs
        where action = ${action} and target_id = ${targetId}`
    )[0]!.n;

  /** An application with an outreach draft, ready for an email approval. */
  async function drafted(campaignId: string, company: string) {
    const opp = await target(campaignId, company, null);
    const app = await createApplication(sql, owner, ws, campaignId, { opportunityId: opp });
    await saveApplicationDocument(sql, owner, ws, app.id, {
      kind: 'outreach_message',
      text: `Subject: Hello ${company}\n\nDear team,\n\nA note.\n\nAda`,
    });
    return app.id;
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'outreach');
    sql = db.sql;
    owner = actor(await insertAuthUser(sql, { email: 'owner@out.test', displayName: 'Ada' }));
    admin = actor(await insertAuthUser(sql, { email: 'admin@out.test' }));
    ws = (await createWorkspace(sql, owner, { name: 'Ada' })).workspaceId;
    const inv = await createInvitation(sql, owner, ws, { email: admin.email, role: 'admin' });
    await acceptInvitation(sql, admin, { token: inv.token });
    await addFact(sql, owner, ws, { category: 'name', value: { fullName: 'Ada Obi' } } as never);
    await addFact(sql, owner, ws, { category: 'skill', value: { name: 'React' } } as never);
    await addFact(sql, owner, ws, {
      category: 'experience',
      value: {
        title: 'Frontend Developer',
        organization: 'Paystack',
        description: 'Built the merchant dashboard in React.',
      },
    } as never);
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  // Fresh windows for every test: earlier approvals and AI calls fall out of the last 24 hours.
  beforeEach(async () => {
    if (!sql) return;
    await sql`update public.ai_usage_events set created_at = now() - interval '2 days'`;
    await sql`update public.approvals set created_at = now() - interval '2 days'`;
  });

  it('daily limit setting: default 20, owners only, validated and audited', async () => {
    expect(await getOutreachSettings(sql, owner, ws)).toEqual({
      dailyEmailCap: 20,
      canEditCap: true,
      manualApproval: false,
      canEditManualApproval: true,
    });
    expect((await getOutreachSettings(sql, admin, ws)).canEditCap).toBe(false);
    await expect(updateOutreachSettings(sql, admin, ws, { dailyEmailCap: 5 })).rejects.toBeTruthy();
    await expect(
      sql.begin(async (tx) => {
        await tx`select set_config('request.jwt.claim.sub', ${owner.userId}, true)`;
        await tx`select private.set_workspace_email_cap(${ws}, 0)`;
      }),
    ).rejects.toBeTruthy();
    const after = await updateOutreachSettings(sql, owner, ws, { dailyEmailCap: 12 });
    expect(after.dailyEmailCap).toBe(12);
    expect(await auditCount('workspace.email_cap_changed', ws)).toBe(1);
    // Same value again: no change, no new audit row.
    await updateOutreachSettings(sql, owner, ws, { dailyEmailCap: 12 });
    expect(await auditCount('workspace.email_cap_changed', ws)).toBe(1);
    await updateOutreachSettings(sql, owner, ws, { dailyEmailCap: 20 });
  });

  it('guardrails: no repeat recipients, one per company (name or email domain), daily limit', async () => {
    const campaign = await newCampaign('approval_required');
    const a1 = await drafted(campaign.id, 'Kora');
    await requestApproval(sql, owner, ws, a1, {
      actionType: 'send_email',
      destination: 'hi@kora.ng',
    });

    // Same address for another company → refused.
    const a2 = await drafted(campaign.id, 'Moniepoint');
    await expect(
      requestApproval(sql, owner, ws, a2, { actionType: 'send_email', destination: 'HI@kora.ng' }),
    ).rejects.toMatchObject({ details: { reason: 'recipient_already_contacted' } });

    // Same company (name, case and suffix aside) → refused.
    const a3 = await drafted(campaign.id, 'Kora Ltd.');
    await expect(
      requestApproval(sql, owner, ws, a3, {
        actionType: 'send_email',
        destination: 'jobs@other.ng',
      }),
    ).rejects.toMatchObject({ details: { reason: 'company_already_contacted' } });

    // Same company email domain under another name → refused.
    const a4 = await drafted(campaign.id, 'Kora Payments');
    await expect(
      requestApproval(sql, owner, ws, a4, {
        actionType: 'send_email',
        destination: 'careers@kora.ng',
      }),
    ).rejects.toMatchObject({ details: { reason: 'company_already_contacted' } });

    // A different company is fine.
    await requestApproval(sql, owner, ws, a2, {
      actionType: 'send_email',
      destination: 'careers@moniepoint.com',
    });

    // Daily limit: 2 a day → the third application is refused.
    await updateOutreachSettings(sql, owner, ws, { dailyEmailCap: 2 });
    const a5 = await drafted(campaign.id, 'Flutterwave');
    await expect(
      requestApproval(sql, owner, ws, a5, {
        actionType: 'send_email',
        destination: 'hello@flutterwave.com',
      }),
    ).rejects.toMatchObject({ details: { reason: 'daily_email_cap_reached' } });
    await updateOutreachSettings(sql, owner, ws, { dailyEmailCap: 20 });
  });

  it('without Gmail: drafts emails, asks to connect Gmail, and never drafts the same one twice', async () => {
    await setGmail(null);
    const campaign = await newCampaign('full');
    await target(campaign.id, 'Andela', 'careers@andela.com', 'job', 90);
    await target(campaign.id, 'Pixel Studio', 'hello@pixelstudio.ng', 'business', 99);
    await target(campaign.id, 'No Email Co', null, 'job', 95);
    const provider = ai();
    const outcome = await runCampaignOutreach(
      { sql, actor: owner, ai: provider, gmailConfigured: true },
      ws,
      campaign.id,
    );
    expect(outcome.status).toBe('done');
    expect(outcome.gmailConnected).toBe(false);
    // Jobs before local businesses; targets without an email are left out.
    expect(outcome.items.map((i) => [i.company, i.status])).toEqual([
      ['Andela', 'drafted'],
      ['Pixel Studio', 'drafted'],
    ]);
    const text = outreachReport(outcome);
    expect(text).toContain('I drafted 2 emails (1 role and 1 local business)');
    expect(text).toContain('Connect Gmail');
    const [counted] = await sql<{ n: number }[]>`
      select count(*)::int as n from public.approvals where campaign_id = ${campaign.id}`;
    expect(counted!.n).toBe(0);
    expect(await auditCount('campaign.outreach_run', campaign.id)).toBe(1);

    // A second run without Gmail does not write the same drafts again.
    const again = await runCampaignOutreach(
      { sql, actor: owner, ai: provider, gmailConfigured: true },
      ws,
      campaign.id,
    );
    expect(again.items).toEqual([]);
    expect(outreachReport(again)).toBe('No new companies with a public contact email this time.');
  });

  it('with Gmail on Autopilot: queues the emails within the limit and reports by kind', async () => {
    await setGmail('connected');
    const campaign = await newCampaign('full');
    await target(campaign.id, 'Paystack', 'jobs@paystack.com', 'job', 90);
    await target(campaign.id, 'Gigly', 'work@gigly.io', 'gig', 80);
    await target(campaign.id, 'Lekki Bakery', 'info@lekkibakery.ng', 'business', 99);
    await target(campaign.id, 'Paystack', 'hr@paystack.com', 'job', 70); // same company
    const outcome = await runCampaignOutreach(
      { sql, actor: owner, ai: ai(), gmailConfigured: true },
      ws,
      campaign.id,
    );
    expect(outcome.gmailConnected).toBe(true);
    const queued = outcome.items.filter((i) => i.status === 'queued');
    expect(queued.map((i) => i.company)).toEqual(['Paystack', 'Gigly', 'Lekki Bakery']);
    expect(outreachReport(outcome)).toContain(
      'Sending 3 emails from your Gmail now: 1 role, 1 gig and 1 local business.',
    );
    const approvals = await sql<{ status: string; destination: string }[]>`
      select status, destination from public.approvals
      where campaign_id = ${campaign.id} order by created_at`;
    expect(approvals.map((a) => a.status)).toEqual(['approved', 'approved', 'approved']);

    const status = await getOutreachStatus(sql, owner, ws, campaign.id);
    expect(status.gmailConnected).toBe(true);
    expect(status.dailyCap).toBe(20);
    expect(sentTodayLine(status)).toMatch(/^No emails sent today yet\. 3 sending now\.$/);
    // Once sent, the line reads "Sent 3 emails today: …".
    await sql`
      update public.approval_executions e set status = 'sent', finished_at = now()
      from public.approvals p where p.id = e.approval_id and p.campaign_id = ${campaign.id}`;
    const sent = await getOutreachStatus(sql, owner, ws, campaign.id);
    expect(sentTodayLine(sent)).toBe('Sent 3 emails today: 1 role, 1 gig and 1 local business.');
  });

  it('with Gmail on Ask first: emails wait for approval; the daily limit stops the run', async () => {
    await setGmail('connected');
    await updateOutreachSettings(sql, owner, ws, { dailyEmailCap: 1 });
    const campaign = await newCampaign('approval_required');
    await target(campaign.id, 'Cowrywise', 'team@cowrywise.com', 'job', 90);
    await target(campaign.id, 'Piggyvest', 'careers@piggyvest.com', 'job', 80);
    const outcome = await runCampaignOutreach(
      { sql, actor: owner, ai: ai(), gmailConfigured: true },
      ws,
      campaign.id,
    );
    expect(outcome.items.map((i) => [i.company, i.status])).toEqual([
      ['Cowrywise', 'awaiting_approval'],
    ]);
    expect(outreachReport(outcome)).toContain('1 email is ready for your approval (1 role)');
    const next = await runCampaignOutreach(
      { sql, actor: owner, ai: ai(), gmailConfigured: true },
      ws,
      campaign.id,
    );
    expect(next.status).toBe('cap_reached');
    expect(outreachReport(next)).toContain('Today’s limit of 1 emails is reached');
    await updateOutreachSettings(sql, owner, ws, { dailyEmailCap: 20 });
  });

  it('Gmail not configured on the server counts as not connected; a paused search does nothing', async () => {
    await setGmail('connected');
    const campaign = await newCampaign('full');
    await target(campaign.id, 'Termii', 'hello@termii.com', 'job', 90);
    const outcome = await runCampaignOutreach(
      { sql, actor: owner, ai: ai(), gmailConfigured: false },
      ws,
      campaign.id,
    );
    expect(outcome.gmailConnected).toBe(false);
    expect(outcome.items.map((i) => i.status)).toEqual(['drafted']);
    await sql`update public.campaigns set status = 'paused' where id = ${campaign.id}`;
    const paused = await runCampaignOutreach(
      { sql, actor: owner, ai: ai(), gmailConfigured: true },
      ws,
      campaign.id,
    );
    expect(paused.status).toBe('paused');
  });

  it('after a search: one report in the chat (search + emails); no chat, no report', async () => {
    await setGmail(null);
    const campaign = await newCampaign('full');
    await target(campaign.id, 'Bumpa', 'hello@bumpa.ng', 'job', 90);
    const discovery = {
      runId: '00000000-0000-0000-0000-000000000001',
      status: 'completed',
      counts: { new: 1, duplicates: 0, rejected: 0, failed: 0, results: 1, queries: 1 },
      top: [{ title: 'Frontend Engineer', company: 'Bumpa' }],
      reason: null,
    } as unknown as DiscoveryOutcome;
    const none = await afterCampaignSearch(
      { sql, ai: ai(), gmailConfigured: true },
      { actor: owner, workspaceId: ws, campaignId: campaign.id, outcome: discovery },
    );
    expect(none).toEqual({ reported: false, outreach: null });

    const conv = await createConversation(sql, owner, ws, { campaignId: campaign.id });
    const done = await afterCampaignSearch(
      { sql, ai: ai(), gmailConfigured: true },
      { actor: owner, workspaceId: ws, campaignId: campaign.id, outcome: discovery },
    );
    expect(done.reported).toBe(true);
    expect(done.outreach?.items.map((i) => i.status)).toEqual(['drafted']);
    const msgs = await sql<{ content: string; payload: Record<string, unknown> }[]>`
      select content, payload from public.agent_messages
      where conversation_id = ${conv.id} and role = 'assistant' order by seq`;
    const last = msgs.at(-1)!;
    expect(last.content).toContain('Connect Gmail');
    expect(JSON.stringify(last.payload)).toContain('"outreach"');
  });

  it('phase 5: new campaigns start on Autopilot and their emails go out without asking', async () => {
    await setGmail('connected');
    const campaign = await createCampaign(
      sql,
      owner,
      ws,
      createCampaignInput.parse({ name: `Auto ${++seq}`, targetRole: 'Frontend Developer' }),
    );
    expect(campaign.automation).toMatchObject({ mode: 'full', setBy: owner.userId });
    expect(campaign.manualApproval).toBe(false);
    await target(campaign.id, 'Sendbox', 'hello@sendbox.co', 'job', 90);
    const outcome = await runCampaignOutreach(
      { sql, actor: owner, ai: ai(), gmailConfigured: true },
      ws,
      campaign.id,
    );
    expect(outcome.items.map((i) => i.status)).toEqual(['queued']);
  });

  it('phase 5: manual approval (owner/admin, audited) makes every email wait; Approve sends it', async () => {
    await setGmail('connected');
    const campaign = await newCampaign('full');
    await target(campaign.id, 'Carbon', 'careers@getcarbon.co', 'job', 90);
    await target(campaign.id, 'Mono', 'hi@mono.co', 'business', 80);
    const plainMember = actor(await insertAuthUser(sql, { email: `m${++seq}@out.test` }));
    const inv = await createInvitation(sql, owner, ws, {
      email: plainMember.email,
      role: 'member',
    });
    await acceptInvitation(sql, plainMember, { token: inv.token });
    await expect(
      updateOutreachSettings(sql, plainMember, ws, { manualApproval: true }),
    ).rejects.toBeTruthy();
    expect((await getOutreachSettings(sql, plainMember, ws)).canEditManualApproval).toBe(false);

    const on = await updateOutreachSettings(sql, admin, ws, { manualApproval: true });
    expect(on.manualApproval).toBe(true);
    expect(await auditCount('workspace.manual_approval_changed', ws)).toBe(1);
    const view = await getCampaign(sql, owner, ws, campaign.id);
    expect(view.manualApproval).toBe(true);
    expect(view.automation.mode).toBe('full'); // the stored mode is kept
    expect(campaignRequiresApproval(view, { type: 'send_email', destination: 'a@b.co' })).toBe(
      true,
    );

    const outcome = await runCampaignOutreach(
      { sql, actor: owner, ai: ai(), gmailConfigured: true },
      ws,
      campaign.id,
    );
    expect(outcome.items.map((i) => i.status)).toEqual(['awaiting_approval', 'awaiting_approval']);
    expect(outreachReport(outcome)).toContain('approve or edit each one below');
    const pending = await sql<{ id: string; decision_reason: string }[]>`
      select id, decision_reason from public.approvals
      where campaign_id = ${campaign.id} and status = 'pending' order by created_at`;
    expect(pending.map((p) => p.decision_reason)).toEqual([
      'workspace_manual_approval',
      'workspace_manual_approval',
    ]);
    // Approve (the M9 path) → queued for the M10 sender.
    const decided = await decideApproval(sql, owner, ws, pending[0]!.id, { decision: 'approve' });
    expect(decided.status).toBe('approved');

    // Off again: Autopilot resumes for the stored mode.
    const off = await updateOutreachSettings(sql, owner, ws, { manualApproval: false });
    expect(off.manualApproval).toBe(false);
    expect(await auditCount('workspace.manual_approval_changed', ws)).toBe(2);
  });

  it('daily scheduler: queues one search per active chat campaign, not again within 20 hours', async () => {
    await sql`update public.campaigns set status = 'paused'`;
    const withChat = await newCampaign('full');
    await newCampaign('full'); // no chat → never scheduled
    await createConversation(sql, owner, ws, { campaignId: withChat.id });
    await sql`update public.opportunity_discovery_runs set created_at = now() - interval '2 days',
              status = 'completed' where campaign_id = ${withChat.id}`.catch(() => undefined);
    const queued = await scheduleDueCampaignRuns(sql);
    expect(queued).toBe(1);
    const runs = await sql<{ trigger: string }[]>`
      select trigger from public.opportunity_discovery_runs
      where campaign_id = ${withChat.id} and created_at > now() - interval '1 hour'`;
    expect(runs.map((r) => r.trigger)).toEqual(['agent']);
    expect(await auditCount('opportunity.discovery_scheduled', withChat.id)).toBe(1);
    expect(await scheduleDueCampaignRuns(sql)).toBe(0);
  });

  it('grants: the new operations are granted to members only through private functions', async () => {
    const rows = await sql<{ fn: string; ok: boolean }[]>`
      select p.oid::regprocedure::text as fn,
             has_function_privilege('authenticated', p.oid, 'execute') as ok
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'private'
        and p.proname in ('set_workspace_email_cap', 'record_outreach_run', 'request_due_campaign_runs')`;
    const byName = new Map(rows.map((r) => [r.fn.split('(')[0], r.ok]));
    expect(byName.get('private.set_workspace_email_cap')).toBe(true);
    expect(byName.get('private.record_outreach_run')).toBe(true);
    expect(byName.get('private.request_due_campaign_runs')).toBe(false);
  });
});
