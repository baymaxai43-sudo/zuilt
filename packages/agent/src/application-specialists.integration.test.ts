/**
 * M9 specialists against a real Postgres (TEST_DATABASE_URL, a THROWAWAY server). The AI
 * provider is the TEST-ONLY scripted stand-in. The Application specialist prepares
 * applications for shortlisted openings with grounded drafts; the Communication
 * specialist drafts outreach. Neither requests or grants an approval.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestOnlyScriptedAiProvider } from '@zuilt/ai/testing';
import { createCampaign, createCampaignInput } from '@zuilt/campaigns';
import type { Sql } from '@zuilt/db';
import { createTestDatabase, insertAuthUser, type TestDatabase } from '@zuilt/db/testing';
import { addFact } from '@zuilt/identity';
import { createWorkspace } from '@zuilt/workspaces';
import {
  createApplicationSpecialist,
  createCommunicationSpecialist,
} from './application-specialists';

const baseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!baseUrl)('application and communication specialists (TEST_DATABASE_URL)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let owner: { userId: string; email: string };
  let ws: string;
  let seq = 0;

  const ai = new TestOnlyScriptedAiProvider((request) => {
    const prompt = request.messages[1]!.content;
    const ref = /\[(S\d+)\] \(skill/.exec(prompt)?.[1] ?? 'S1';
    if (prompt.startsWith('TASK: Tailor')) {
      return {
        data: {
          summary: [{ text: 'Frontend developer working with React.', refs: [ref] }],
          highlights: [{ ref, reason: 'The listing asks for React.' }],
          skills: ['React'],
          recommendations: [],
        },
      };
    }
    return { data: { paragraphs: [{ text: 'I build interfaces with React.', refs: [ref] }] } };
  });

  async function insertOpportunity(campaignId: string, status: string) {
    const n = ++seq;
    const url = `https://jobs.acme.com/s${n}`;
    await sql`
      insert into public.opportunities (
        workspace_id, campaign_id, title, company, application_url, source_url, source_host,
        source_provider, retrieved_via, verification, fetched_at, url_key, fingerprint, status
      ) values (
        ${ws}, ${campaignId}, ${`Frontend Engineer ${n}`}, 'Acme', ${url}, ${url}, 'jobs.acme.com',
        'serper', 'listing_page', 'verified', now(), ${`s${n}`}, ${`fs${n}`}, ${status}
      )`;
  }

  beforeAll(async () => {
    db = await createTestDatabase(baseUrl!, 'm9specialists');
    sql = db.sql;
    const u = await insertAuthUser(sql, { email: 'spec@m9.test' });
    owner = { userId: u.id, email: u.email };
    ws = (await createWorkspace(sql, owner, { name: 'Spec' })).workspaceId;
    await addFact(sql, owner, ws, { category: 'skill', value: { name: 'React' } } as never);
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  it('needs a campaign', async () => {
    const r = await createApplicationSpecialist(ai)({
      sql,
      actor: owner,
      workspaceId: ws,
      conversationId: crypto.randomUUID(),
      campaignId: null,
    });
    expect(r.output).toMatchObject({ status: 'needs_campaign' });
  });

  it('prepares applications for shortlisted openings only, then drafts outreach', async () => {
    const c = await createCampaign(
      sql,
      owner,
      ws,
      createCampaignInput.parse({ name: 'Spec', targetRole: 'Frontend Developer' }),
    );
    const input = {
      sql,
      actor: owner,
      workspaceId: ws,
      conversationId: crypto.randomUUID(),
      campaignId: c.id,
    };
    const empty = await createApplicationSpecialist(ai)(input);
    expect(empty.summary).toContain('no opportunities');

    await insertOpportunity(c.id, 'shortlisted');
    await insertOpportunity(c.id, 'shortlisted');
    await insertOpportunity(c.id, 'shortlisted');
    await insertOpportunity(c.id, 'new');
    const r = await createApplicationSpecialist(ai)(input);
    const prepared = r.output.prepared as { drafts: { kind: string; status: string }[] }[];
    expect(prepared).toHaveLength(2);
    expect(prepared[0]!.drafts.map((d) => [d.kind, d.status])).toEqual([
      ['cv_tailoring', 'grounded'],
      ['cover_letter', 'grounded'],
    ]);
    expect(r.summary).toContain('Nothing was sent');
    const approvals = await sql`select id from public.approvals`;
    expect(approvals).toHaveLength(0);

    const again = await createApplicationSpecialist(null)(input);
    expect(again.output.prepared as unknown[]).toHaveLength(1);
    expect(again.summary).toContain('not configured');

    // Fresh per-minute draft limit (the application run used four calls).
    await sql`update public.ai_usage_events set created_at = now() - interval '2 hours'`;
    const comms = await createCommunicationSpecialist(ai)(input);
    expect((comms.output.drafted as { status: string }[]).map((d) => d.status)).toEqual([
      'grounded',
      'grounded',
    ]);
    const off = await createCommunicationSpecialist(null)(input);
    expect(off.summary).toContain('not configured');
  });
});
