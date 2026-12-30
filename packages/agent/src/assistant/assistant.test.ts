import { describe, expect, it } from 'vitest';
import type { ApplicationSummary } from '@zuilt/applications';
import type { CampaignView } from '@zuilt/campaigns';
import { toActionView } from './actions';
import { cvLocation, discoveryReport, resolveSearchLocation } from './chat-campaign';
import { composeBriefing, renderBriefingForPrompt } from './briefing';
import { ASSISTANT_LIMITS, needsSummary } from './engine';
import { renderMemoriesForPrompt, addMemoryInput, type MemoryView } from './memory';
import { assistantSystemPrompt } from './prompt';
import { isClaimAboutMember, reviewReply } from './reply';
import {
  ASSISTANT_TOOLS,
  assistantDeclarations,
  assistantToolsFor,
  toolFailureReason,
  ToolRefusal,
  runLine,
} from './tools';
import { TurnRegistry } from './turns';
import { AppError } from '@zuilt/errors';

describe('reply grounding', () => {
  const pool = 'Frontend Developer at Paystack. Built the merchant dashboard in React. 3 years.';

  it('keeps supported claims, advice and questions; removes unsupported member claims', () => {
    const reply = [
      'You built the merchant dashboard at Paystack in React.',
      'You have 3 years of experience.',
      'You led a team of 12 engineers at Flutterwave.',
      'Consider roles at Google.',
      'Have you worked with Kubernetes for 5 years?',
    ].join(' ');
    const r = reviewReply(reply, pool);
    expect(r.text).toContain('Paystack');
    expect(r.text).toContain('3 years');
    expect(r.text).toContain('Consider roles at Google.'); // advice, not a claim about the member
    expect(r.text).toContain('Kubernetes for 5 years?'); // a question
    expect(r.text).not.toContain('Flutterwave');
    expect(r.removed).toEqual([
      {
        text: 'You led a team of 12 engineers at Flutterwave.',
        unsupported: ['12', 'Flutterwave'],
      },
    ]);
  });

  it('drops emptied list items and ignores ids and timestamps as evidence', () => {
    const reply = '- You spent 7 years at Acme.\n- You built the merchant dashboard.';
    const r = reviewReply(
      reply,
      `${pool} 3f7c1d2e-7a7b-4c7d-8e7f-77777777a777 2026-12-07T07:07:07Z`,
    );
    expect(r.text).toBe('- You built the merchant dashboard.');
    expect(r.removed[0]!.unsupported).toEqual(['7', 'Acme']);
  });

  it('recognises claims about the member', () => {
    expect(isClaimAboutMember('Your 5 years at Andela stand out.')).toBe(true);
    expect(isClaimAboutMember('You hold a degree in physics.')).toBe(true);
    expect(isClaimAboutMember('Do you have a degree?')).toBe(false);
    expect(isClaimAboutMember('This role needs 5 years of React.')).toBe(false);
  });
});

const app = (over: Partial<ApplicationSummary>): ApplicationSummary =>
  ({
    id: 'a1',
    campaignId: 'c1',
    campaignName: 'Frontend',
    opportunity: {
      id: 'o1',
      title: 'Frontend Engineer',
      company: 'Acme',
      location: null,
      applicationUrl: 'https://x',
      sourceHost: 'x',
      matchScore: null,
    },
    stage: 'draft',
    stageChangedAt: '2026-12-01T00:00:00Z',
    cvLabel: null,
    appliedAt: null,
    appliedVia: null,
    documents: [],
    pendingApprovals: 0,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...over,
  }) as ApplicationSummary;

const campaign = (over: Partial<CampaignView>): CampaignView =>
  ({
    id: 'c1',
    name: 'Frontend',
    status: 'active',
    automation: { mode: 'approval_required' },
    progress: { opportunitiesDiscovered: 0, applicationsPrepared: 0, lastExecutionAt: null },
    ...over,
  }) as CampaignView;

describe('briefing', () => {
  const now = new Date('2026-12-28T10:00:00Z');

  it('finds follow-ups due, drafts, approved applications and suggests next steps', () => {
    const b = composeBriefing({
      now,
      campaignId: null,
      approvals: [
        {
          id: 'p1',
          applicationId: 'a9',
          actionType: 'submit_application',
          opportunityTitle: 'Designer',
          company: 'Beta',
          campaignName: 'Frontend',
          requestedAt: now.toISOString(),
        },
      ],
      applications: [
        app({ id: 'due', stage: 'applied', appliedAt: '2026-12-18T10:00:00Z' }),
        app({ id: 'recent', stage: 'applied', appliedAt: '2026-12-26T10:00:00Z' }),
        app({
          id: 'has-followup',
          stage: 'applied',
          appliedAt: '2026-12-01T10:00:00Z',
          documents: [
            {
              id: 'd',
              kind: 'follow_up_message',
              version: 1,
              generatedBy: 'ai',
              groundingStatus: 'grounded',
              createdAt: '',
            },
          ],
        }),
        app({ id: 'draft', stage: 'draft' }),
        app({ id: 'ok', stage: 'approved' }),
      ],
      campaigns: [campaign({ automation: { mode: 'full' } as CampaignView['automation'] })],
      cvCount: 0,
    });
    expect(b.followUps.map((a) => [a.id, a.days])).toEqual([['due', 10]]);
    expect(b.draftsToFinish.map((a) => a.id)).toEqual(['draft']);
    expect(b.readyToApply.map((a) => a.id)).toEqual(['ok']);
    expect(b.campaigns[0]).toMatchObject({ autopilot: true, automation: 'Autopilot' });
    expect(b.nextSteps.map((s) => s.label)).toEqual([
      'Review 1 approval',
      'Follow up on Frontend Engineer at Acme',
      '1 application is approved',
      'Finish 1 draft',
    ]);
    const text = renderBriefingForPrompt(b);
    expect(text).toContain('[application due]');
    expect(text).toContain('Autopilot');
  });

  it('suggests getting started when there is nothing yet, and scopes to one campaign', () => {
    const empty = composeBriefing({
      now,
      campaignId: null,
      approvals: [],
      applications: [],
      campaigns: [],
      cvCount: 0,
    });
    expect(empty.nextSteps.map((s) => s.label)).toEqual(['Add your CV', 'Start a campaign']);
    const scoped = composeBriefing({
      now,
      campaignId: 'c2',
      approvals: [],
      applications: [app({ campaignId: 'c1', stage: 'draft' })],
      campaigns: [campaign({ id: 'c1' }), campaign({ id: 'c2', name: 'Other' })],
      cvCount: 1,
    });
    expect(scoped.draftsToFinish).toEqual([]);
    expect(scoped.campaigns.map((c) => c.id)).toEqual(['c2']);
    expect(scoped.nextSteps).toEqual([
      { label: 'Find roles for Other', prompt: 'Find opportunities for my Other campaign.' },
    ]);
  });
});

describe('turn registry (server-side cancel)', () => {
  it('cancels only the member’s own running turn, once', () => {
    const r = new TurnRegistry();
    const c = r.start('conv', 'u1');
    expect(r.isRunning('conv')).toBe(true);
    expect(r.cancel('conv', 'u2')).toBe(false);
    expect(c.signal.aborted).toBe(false);
    expect(r.cancel('conv', 'u1')).toBe(true);
    expect(c.signal.aborted).toBe(true);
    expect(r.cancel('conv', 'u1')).toBe(false);
  });

  it('a new turn replaces (and aborts) an old one; ending a stale turn changes nothing', () => {
    const r = new TurnRegistry();
    const first = r.start('conv', 'u1');
    const second = r.start('conv', 'u1');
    expect(first.signal.aborted).toBe(true);
    r.end('conv', first);
    expect(r.isRunning('conv')).toBe(true);
    r.end('conv', second);
    expect(r.isRunning('conv')).toBe(false);
  });
});

describe('tools and prompt', () => {
  it('campaign = chat: a chat without a search can create one; a chat with one tweaks, runs and pauses it', () => {
    const ws = assistantToolsFor('workspace').map((t) => t.name);
    const campaignScope = assistantToolsFor('campaign').map((t) => t.name);
    expect(ws).toContain('create_campaign');
    expect(ws).not.toContain('run_campaign');
    expect(campaignScope).not.toContain('create_campaign');
    expect(campaignScope).toEqual(
      expect.arrayContaining([
        'get_profile',
        'update_campaign',
        'run_campaign',
        'set_campaign_status',
      ]),
    );
    expect(assistantDeclarations('campaign').map((d) => d.name)).toContain('remember');
  });

  it('never lets the assistant set automation; data changes are confirm-first except the chat’s own search', () => {
    for (const tool of ASSISTANT_TOOLS) {
      expect(JSON.stringify(tool.parameters)).not.toMatch(/automation|status/i);
    }
    const decl = [...assistantDeclarations('workspace'), ...assistantDeclarations('campaign')];
    for (const d of decl) {
      const tool = ASSISTANT_TOOLS.find((t) => t.name === d.name);
      if (tool?.kind !== 'action') continue;
      if (
        ['create_campaign', 'update_campaign', 'run_campaign', 'set_campaign_status'].includes(
          tool.name,
        )
      ) {
        expect(tool.chatCampaign, tool.name).toBe(true);
        expect(d.description).toContain('runs at once');
      } else {
        expect(tool.chatCampaign, tool.name).toBeFalsy();
        expect(d.description).toContain('confirms it first');
      }
    }
    const names = assistantDeclarations('workspace').map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[a-z_]+$/);
  });

  it('create_campaign drops fields the assistant may not set', () => {
    const tool = ASSISTANT_TOOLS.find((t) => t.name === 'create_campaign')!;
    const parsed = tool.input.parse({
      name: 'X',
      targetRole: 'Y',
      automation: { mode: 'full' },
      status: 'archived',
    }) as Record<string, unknown>;
    expect(parsed.automation).toBeUndefined();
    expect(parsed.status).toBeUndefined();
  });

  it('the system prompt states the rules and never names the model company', () => {
    const p = assistantSystemPrompt({
      scope: 'campaign',
      campaignName: 'Frontend',
      today: '2026-12-28',
      newConversation: true,
    });
    expect(p).toContain('Ask first');
    expect(p).toContain('Never invent');
    expect(p).toContain('ONE sharp clarifying question');
    expect(p).toContain('"Frontend"');
    expect(p).not.toMatch(/google|gemini|openai|anthropic/i);
  });

  it('an attached CV gets a short summary and plan, never a confirmation step', () => {
    const p = assistantSystemPrompt({
      scope: 'workspace',
      today: '2026-12-29',
      newConversation: true,
    });
    expect(p).toContain('WHEN THE MEMBER ATTACHES A CV');
    expect(p).toContain('never ask them to confirm, review or verify it');
    expect(p).toContain('2–3 bullets');
    expect(p).toMatch(/what they said in this chat wins/);
    expect(p).toContain('ACTING FOR THE MEMBER');
  });

  it('maps failures to stable reasons', () => {
    expect(toolFailureReason(new ToolRefusal('outside_context', 'x'))).toBe('outside_context');
    expect(
      toolFailureReason(new AppError('CONFLICT', 'x', { details: { reason: 'approval_exists' } })),
    ).toBe('approval_exists');
    expect(toolFailureReason(new AppError('NOT_FOUND', 'x'))).toBe('not_found');
    expect(toolFailureReason(new Error('boom'))).toBe('tool_failed');
  });
});

describe('memory, summaries, actions', () => {
  it('validates memories and renders them as data within a budget', () => {
    expect(addMemoryInput.parse({ body: '  Remote only ' })).toEqual({
      kind: 'preference',
      body: 'Remote only',
    });
    expect(addMemoryInput.safeParse({ body: '' }).success).toBe(false);
    expect(addMemoryInput.safeParse({ body: 'x', extra: 1 }).success).toBe(false);
    const memories: MemoryView[] = Array.from({ length: 50 }, (_, i) => ({
      id: `m${i}`,
      kind: 'fact',
      body: `Fact number ${i} `.repeat(5),
      evidence: null,
      source: 'settings',
      conversationId: null,
      createdAt: '',
    }));
    const text = renderMemoriesForPrompt(memories, 1000);
    expect(text.length).toBeLessThan(1200);
    expect(text).toContain('older memories omitted');
    expect(renderMemoriesForPrompt([])).toContain('none yet');
  });

  it('summarises only once enough older messages are unsummarised', () => {
    expect(needsSummary(ASSISTANT_LIMITS.summarizeAfter - 1)).toBe(false);
    expect(needsSummary(ASSISTANT_LIMITS.summarizeAfter)).toBe(true);
  });

  it('shows stale proposals as expired and describes them from their arguments', () => {
    const row = {
      id: 'a',
      conversation_id: 'c',
      workspace_id: 'w',
      tool: 'update_campaign',
      args: { campaignId: '3f7c1d2e-7a7b-4c7d-8e7f-777777777777', targetLocation: 'Abuja' },
      summary: 'Update the campaign',
      status: 'proposed' as const,
      authorization_kind: null,
      automation_mode: 'approval_required' as const,
      campaign_id: null,
      application_id: null,
      result: null,
      error_reason: null,
      created_at: new Date(Date.now() - 25 * 3600 * 1000),
    };
    const v = toActionView(row);
    expect(v.status).toBe('expired');
    expect(v.details).toEqual(['target location: Abuja']);
    expect(toActionView({ ...row, created_at: new Date() }).status).toBe('proposed');
  });
});

describe('campaign = chat helpers', () => {
  const fact = (category: string, value: Record<string, unknown>, rejected = false) =>
    ({ category, value, rejected }) as never;

  it('cvLocation: contact location, then preferred location, then the current job', () => {
    expect(cvLocation([])).toBeNull();
    expect(
      cvLocation([
        fact('experience', { title: 'Dev', organization: 'A', location: 'Abuja', current: true }),
        fact('employment_preference', { kind: 'location', value: 'Remote' }),
        fact('contact', { kind: 'location', value: 'Lagos, Nigeria' }),
      ]),
    ).toBe('Lagos, Nigeria');
    expect(
      cvLocation([
        fact('contact', { kind: 'location', value: 'Ibadan' }, true),
        fact('experience', { title: 'Dev', organization: 'A', location: 'Abuja', current: true }),
      ]),
    ).toBe('Abuja');
  });

  it('resolveSearchLocation: the chat wins, then the CV city; remote needs none; else ask', () => {
    const c = (targetLocation: string | null, workArrangements: string[] = []) =>
      ({ targetLocation, workArrangements }) as never;
    expect(resolveSearchLocation(c('London'), 'Lagos')).toEqual({
      kind: 'chat',
      location: 'London',
    });
    expect(resolveSearchLocation(c(null), 'Lagos')).toEqual({ kind: 'cv', location: 'Lagos' });
    expect(resolveSearchLocation(c(null, ['remote']), null)).toEqual({
      kind: 'remote',
      location: null,
    });
    expect(resolveSearchLocation(c('Remote'), 'Lagos').kind).toBe('remote');
    expect(resolveSearchLocation(c(null), null)).toEqual({ kind: 'unknown', location: null });
  });

  it('runLine and discoveryReport say plainly what happened', () => {
    expect(runLine(null)).toContain('where do you want to work');
    expect(runLine({ status: 'started', runId: 'x' })).toContain('searching now');
    expect(runLine({ status: 'not_active' })).toContain('paused');
    const counts = {
      resultsFound: 5,
      new: 2,
      duplicates: 0,
      invalid: 0,
      excluded: 0,
      invalidReasons: {},
    };
    expect(
      discoveryReport({
        status: 'completed',
        reason: null,
        counts,
        top: [
          {
            id: '1',
            title: 'Frontend Engineer',
            company: 'Acme',
            score: 80,
            verification: 'verified',
          },
        ],
      }),
    ).toBe('Found 2 new openings. Best matches: Frontend Engineer at Acme.');
    expect(
      discoveryReport({
        status: 'not_configured',
        reason: 'search_not_configured',
        counts,
        top: [],
      }),
    ).toContain('isn’t set up');
    expect(
      discoveryReport({
        status: 'completed',
        reason: null,
        counts: { ...counts, new: 0 },
        top: [],
      }),
    ).toContain('no openings matched');
  });
});
