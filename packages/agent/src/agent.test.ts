import { describe, expect, it } from 'vitest';
import {
  campaignPermissions,
  type CampaignContextBundle,
  type CampaignView,
} from '@zuilt/campaigns';
import { factLabel, type FactView } from '@zuilt/identity';
import { assessContext, selectQuestions, type ClarificationDraft } from './assessment';
import { referenceableIds, renderContextForPrompt, type AgentContext } from './context';
import { agentError, fromAgentDbError } from './errors';
import { sanitizeTurn, toKey } from './output';
import { systemPrompt } from './prompt';
import { answerClarificationInput, createConversationInput, postMessageInput } from './schemas';
import {
  authorizeToolCall,
  DEFAULT_AGENT_TOOLS,
  EXTERNAL_ACTIONS_ENABLED,
  toolsForScope,
} from './tools';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = '2026-12-26T00:00:00.000Z';

function campaign(over: Partial<CampaignView> = {}): CampaignView {
  return {
    id: ID(1),
    name: 'Frontend',
    targetRole: 'Frontend Developer',
    targetIndustry: null,
    targetLocation: null,
    workArrangements: [],
    employmentTypes: [],
    experienceLevel: null,
    salary: null,
    targetCompanies: [],
    excludedCompanies: [],
    excludedIndustries: [],
    requiredSkills: [],
    preferredSkills: [],
    instructions: null,
    status: 'active',
    statusChangedAt: NOW,
    archivedAt: null,
    executionSettings: { discoveryFrequency: 'manual' },
    automation: {
      mode: 'approval_required',
      dailyCap: null,
      allowedActions: [],
      allowedDestinations: [],
      setBy: null,
      setAt: null,
    },
    manualApproval: false,
    createdBy: null,
    createdAt: NOW,
    updatedAt: NOW,
    cvs: [],
    primaryCv: null,
    progress: { opportunitiesDiscovered: null, applicationsPrepared: null, lastExecutionAt: null },
    counts: { context: 0, facts: 0 },
    permissions: campaignPermissions('owner', { status: 'active', createdBy: null }, ID(99)),
    ...over,
  };
}

function fact(
  n: number,
  category: FactView['category'],
  value: Record<string, unknown>,
  over: Partial<FactView> = {},
): FactView {
  return {
    id: ID(100 + n),
    category,
    value,
    label: factLabel(category, value),
    source: 'user',
    sourceLabel: null,
    sourceCvVersionId: null,
    sourcePortfolioSourceId: null,
    scope: 'professional_identity',
    campaignId: null,
    verificationStatus: 'user_provided',
    confidence: null,
    evidence: null,
    originalValue: null,
    rejected: false,
    reviewedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

function campaignCtx(
  c: CampaignView,
  bundle: Partial<CampaignContextBundle> = {},
  cvs: AgentContext['cvs'] = [],
): AgentContext {
  return {
    scope: 'campaign',
    workspaceId: ID(50),
    campaign: {
      campaign: c,
      context: [],
      campaignFacts: [],
      identityFacts: [],
      portfolioProjects: [],
      ...bundle,
    },
    cvs,
  };
}

const none = { answeredKeys: new Set<string>() };
const status = (ctx: AgentContext, key: string, memory = none) =>
  assessContext(ctx, memory).requirements.find((r) => r.key === key);

describe('assessment: campaign scope (rules, no AI)', () => {
  it('asks to choose a CV when the campaign has none but the library has ready ones (spec §6.2)', () => {
    const ctx = campaignCtx(campaign(), {}, [
      { id: ID(10), title: 'Backend CV', ready: true, version: 'v1 · cv.pdf' },
      { id: ID(11), title: 'Draft', ready: false, version: null },
      { id: ID(12), title: 'Frontend CV', ready: true, version: 'v2 · f.pdf' },
    ]);
    const a = assessContext(ctx, none);
    expect(status(ctx, 'campaign_cv')).toMatchObject({ status: 'missing', blocking: true });
    const q = a.questions.find((x) => x.key === 'campaign_cv')!;
    expect(q).toMatchObject({
      answerType: 'choice',
      saveTarget: 'campaign_cv',
      saveKind: 'cv',
      blocking: true,
    });
    expect(q.options).toEqual([
      { value: ID(10), label: 'Backend CV' },
      { value: ID(12), label: 'Frontend CV' },
    ]);
    expect(a.blocked).toBe(true);
  });

  it('uses the campaign CV when one is selected; says to upload when none exist', () => {
    const cv = { cvId: ID(10), title: 'Backend CV', isPrimary: true, currentVersion: null };
    expect(
      status(campaignCtx(campaign({ cvs: [cv], primaryCv: cv })), 'campaign_cv'),
    ).toMatchObject({
      status: 'satisfied',
      detail: 'Primary CV: Backend CV',
    });
    const empty = campaignCtx(campaign());
    expect(status(empty, 'campaign_cv')).toMatchObject({ status: 'missing' });
    expect(assessContext(empty, none).questions.some((q) => q.key === 'campaign_cv')).toBe(false);
  });

  it('asks for salary only when it is not set and was not answered before', () => {
    const ctx = campaignCtx(campaign());
    expect(status(ctx, 'salary_expectation')?.status).toBe('missing');
    expect(
      assessContext(ctx, none).questions.find((q) => q.key === 'salary_expectation'),
    ).toMatchObject({
      saveTarget: 'campaign_context',
      saveKind: 'preference',
      blocking: false,
    });
    const answered = { answeredKeys: new Set(['salary_expectation']) };
    expect(status(ctx, 'salary_expectation', answered)?.status).toBe('satisfied');
    expect(assessContext(ctx, answered).questions.some((q) => q.key === 'salary_expectation')).toBe(
      false,
    );
    const withSalary = campaignCtx(
      campaign({ salary: { min: 50000, max: null, currency: 'GBP', period: 'year' } }),
    );
    expect(status(withSalary, 'salary_expectation')?.status).toBe('satisfied');
  });

  it('remote-only campaigns do not need a location', () => {
    expect(
      status(campaignCtx(campaign({ workArrangements: ['remote'] })), 'target_location')?.status,
    ).toBe('satisfied');
    expect(
      status(campaignCtx(campaign({ workArrangements: ['remote', 'hybrid'] })), 'target_location')
        ?.status,
    ).toBe('missing');
  });

  it('flags a contradiction between target and excluded industry as blocking', () => {
    const ctx = campaignCtx(
      campaign({ targetIndustry: 'Fintech', excludedIndustries: ['fintech'] }),
    );
    expect(status(ctx, 'industry_conflict')).toMatchObject({
      status: 'contradictory',
      blocking: true,
    });
    expect(
      status(ctx, 'industry_conflict', { answeredKeys: new Set(['industry_conflict']) }),
    ).toMatchObject({
      status: 'satisfied',
      blocking: false,
    });
  });

  it('never assumes required skills the profile does not show', () => {
    const ctx = campaignCtx(campaign({ requiredSkills: ['TypeScript', 'Rust'] }), {
      identityFacts: [fact(1, 'skill', { name: 'typescript' })],
    });
    const r = status(ctx, 'required_skills_evidence')!;
    expect(r.status).toBe('missing');
    expect(r.detail).toContain('Rust');
    expect(r.detail).not.toContain('TypeScript');
    const q = assessContext(ctx, none).questions.find((x) => x.key === 'required_skills_evidence')!;
    expect(q.question).toContain('Rust');
    expect(q.saveKind).toBe('note');
  });

  it('blocks when there is no verified profile information', () => {
    expect(status(campaignCtx(campaign()), 'profile_evidence')).toMatchObject({
      status: 'missing',
      blocking: true,
    });
    expect(
      status(
        campaignCtx(campaign(), {
          campaignFacts: [fact(2, 'skill', { name: 'Go' }, { scope: 'campaign' })],
        }),
        'profile_evidence',
      )?.status,
    ).toBe('satisfied');
  });
});

describe('assessment: workspace scope', () => {
  const ws = (over: Partial<Extract<AgentContext, { scope: 'workspace' }>> = {}): AgentContext => ({
    scope: 'workspace',
    workspaceId: ID(50),
    facts: [],
    pendingSuggestions: 0,
    cvs: [],
    campaigns: [],
    ...over,
  });

  it('asks profile questions that save to the professional identity', () => {
    const a = assessContext(ws(), none);
    expect(a.questions.map((q) => [q.key, q.saveTarget, q.saveKind])).toEqual([
      ['profile_name', 'profile_fact', 'name'],
      ['career_goal', 'profile_fact', 'career_preference'],
    ]);
    expect(a.requirements.find((r) => r.key === 'cv_library')).toMatchObject({
      status: 'missing',
      blocking: true,
    });
  });

  it('is satisfied by existing facts and reports pending suggestions honestly', () => {
    const a = assessContext(
      ws({
        facts: [
          fact(1, 'name', { fullName: 'Ada' }),
          fact(2, 'career_preference', { text: 'Frontend' }),
          fact(3, 'skill', { name: 'TS' }),
        ],
        pendingSuggestions: 4,
        cvs: [{ id: ID(10), title: 'CV', ready: true, version: 'v1' }],
      }),
      none,
    );
    expect(a.questions).toEqual([]);
    expect(a.blocked).toBe(false);
    expect(a.requirements.find((r) => r.key === 'pending_review')?.detail).toContain(
      '4 unverified',
    );
  });
});

describe('selectQuestions', () => {
  const q = (key: string, over: Partial<ClarificationDraft> = {}): ClarificationDraft => ({
    key,
    label: key,
    question: `${key}?`,
    reason: '',
    answerType: 'text',
    options: [],
    saveTarget: 'campaign_context',
    saveKind: 'note',
    blocking: false,
    generatedBy: 'rules',
    ...over,
  });

  it('orders blocking first, rules before AI, drops duplicates and caps at 3', () => {
    const picked = selectQuestions([
      q('ai_one', { generatedBy: 'ai' }),
      q('salary'),
      q('cv', { blocking: true }),
      q('salary', { generatedBy: 'ai' }),
      q('location'),
    ]);
    expect(picked.map((x) => x.key)).toEqual(['cv', 'salary', 'location']);
  });
});

describe('sanitizeTurn: the guard on model output', () => {
  const base = {
    reply: '  Here is what I know.  ',
    objective: 'Find roles',
    intent: 'question',
    missingInformation: [
      { key: 'Notice Period', description: 'Notice period unknown', blocking: false },
    ],
    clarificationQuestions: [],
    proposedContext: [],
    references: [],
  };
  const opts = (scope: 'campaign' | 'workspace' = 'campaign') => ({
    scope,
    userText: 'I only want remote roles.\nMinimum salary is 80k GBP',
    referenceable: new Map([
      [ID(10), 'cv' as const],
      [ID(1), 'campaign' as const],
    ]),
  });

  it('keeps a grounded suggestion and drops ungrounded or fabricated ones', () => {
    const out = sanitizeTurn(
      {
        ...base,
        proposedContext: [
          {
            statement: 'Remote roles only',
            kind: 'preference',
            evidence: 'I only want REMOTE roles',
            confidence: 0.9,
          },
          {
            statement: 'Knows Kubernetes',
            kind: 'note',
            evidence: 'expert in Kubernetes',
            confidence: 0.99,
          },
          { statement: 'Salary', kind: 'preference', evidence: '', confidence: 0.5 },
          {
            statement: 'No confidence',
            kind: 'note',
            evidence: 'Minimum salary is 80k GBP',
            confidence: 'high',
          },
        ],
      },
      opts(),
    );
    expect(out.reply).toBe('Here is what I know.');
    expect(out.proposals).toEqual([
      {
        statement: 'Remote roles only',
        kind: 'preference',
        evidence: 'I only want REMOTE roles',
        confidence: 0.9,
      },
    ]);
    expect(out.droppedProposals).toBe(3);
    expect(out.aiGaps).toEqual([
      { key: 'notice_period', description: 'Notice period unknown', blocking: false },
    ]);
  });

  it('decides the save scope itself, whatever the model asks for', () => {
    const q = {
      key: 'Notice-period!',
      label: '',
      question: 'What is your notice period?',
      reason: 'Forms ask',
      kind: 'constraint',
    };
    const campaignOut = sanitizeTurn({ ...base, clarificationQuestions: [q] }, opts('campaign'));
    expect(campaignOut.questions[0]).toMatchObject({
      key: 'notice_period',
      label: 'notice period',
      saveTarget: 'campaign_context',
      saveKind: 'constraint',
      generatedBy: 'ai',
      blocking: false,
    });
    const wsOut = sanitizeTurn({ ...base, clarificationQuestions: [q] }, opts('workspace'));
    expect(wsOut.questions[0]).toMatchObject({
      saveTarget: 'profile_fact',
      saveKind: 'career_preference',
    });
  });

  it('keeps only references to records the user can see, with the right type', () => {
    const out = sanitizeTurn(
      {
        ...base,
        references: [
          { type: 'cv', id: ID(10) },
          { type: 'fact', id: ID(10) },
          { type: 'campaign', id: ID(777) },
          { type: 'cv', id: ID(10) },
        ],
      },
      opts(),
    );
    expect(out.references).toEqual([{ type: 'cv', id: ID(10) }]);
  });

  it('rejects answers without a reply or with the wrong shape', () => {
    expect(() => sanitizeTurn({ ...base, reply: '   ' }, opts())).toThrow(/no reply/);
    expect(() => sanitizeTurn('nope', opts())).toThrow(/expected shape/);
    expect(() => sanitizeTurn({ ...base, reply: 5 }, opts())).toThrow();
  });

  it('tolerates missing optional arrays and unknown enums', () => {
    const out = sanitizeTurn({ reply: 'ok', intent: 'weird' }, opts());
    expect(out).toMatchObject({ reply: 'ok', intent: 'other', questions: [], proposals: [] });
  });

  it('toKey normalises identifiers', () => {
    expect(toKey('Salary Expectation')).toBe('salary_expectation');
    expect(toKey('123')).toBeNull();
    expect(toKey('9 lives')).toBe('lives');
  });
});

describe('context rendering for the prompt', () => {
  it('labels unverified suggestions, includes settings and caps the size', () => {
    const ctx = campaignCtx(campaign({ salary: null, requiredSkills: ['Go'] }), {
      context: [
        {
          id: ID(20),
          campaignId: ID(1),
          kind: 'preference',
          body: 'Prefers startups',
          source: 'agent',
          verificationStatus: 'ai_inferred_unverified',
          confidence: 0.7,
          evidence: 'startups please',
          scope: 'campaign',
          reviewAfter: null,
          createdBy: null,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
      identityFacts: [fact(1, 'skill', { name: 'Go' }, { verificationStatus: 'user_verified' })],
    });
    const text = renderContextForPrompt(ctx);
    expect(text).toContain('SCOPE: campaign');
    expect(text).toContain('- salary: not set');
    expect(text).toContain('UNVERIFIED assistant suggestion');
    expect(text).toContain(`[fact ${ID(101)}] skill: Go (verified by the user)`);
    expect(text).toContain('CAMPAIGN CVS: none selected');
    const small = renderContextForPrompt(ctx, 200);
    expect(small.length).toBeLessThan(260);
    expect(small).toContain('more context omitted');
    const ids = referenceableIds(ctx);
    expect(ids.get(ID(1))).toBe('campaign');
    expect(ids.get(ID(20))).toBe('context');
  });

  it('the workspace view never lists unverified suggestions, only their count', () => {
    const text = renderContextForPrompt({
      scope: 'workspace',
      workspaceId: ID(50),
      facts: [],
      pendingSuggestions: 3,
      cvs: [],
      campaigns: [{ id: ID(1), name: 'Frontend', targetRole: 'Dev', status: 'active' }],
    });
    expect(text).toContain("UNVERIFIED SUGGESTIONS awaiting the user's review: 3");
    expect(text).toContain(`[campaign ${ID(1)}] "Frontend"`);
  });

  it('the system prompt forbids fabrication and external actions', () => {
    const p = systemPrompt('campaign');
    expect(p).toContain('Never invent facts');
    expect(p).toContain('cannot do yet');
    expect(p).toContain('for this campaign only');
    expect(systemPrompt('workspace')).toContain('professional profile');
  });
});

describe('tool registry and the automation permission', () => {
  const external = {
    permission: 'external_action' as const,
    actionType: 'send_email' as const,
    scopes: ['campaign'] as const,
  };
  const auto = (mode: 'approval_required' | 'full') =>
    campaign({ automation: { ...campaign().automation, mode } });

  it('read tools run only inside their context boundary', () => {
    const tool = DEFAULT_AGENT_TOOLS.find((t) => t.name === 'get_campaign_details')!;
    expect(tool.permission).toBe('read');
    expect(authorizeToolCall(tool, 'workspace', null)).toEqual({ decision: 'execute' });
    expect(authorizeToolCall(tool, 'campaign', campaign())).toEqual({
      decision: 'refuse',
      reason: 'outside_context',
    });
    expect(toolsForScope(DEFAULT_AGENT_TOOLS, 'campaign')).toEqual([]);
  });

  it('external actions need approval in ask-first mode and stay disabled in M6 even when fully automated', () => {
    expect(EXTERNAL_ACTIONS_ENABLED).toBe(false);
    expect(DEFAULT_AGENT_TOOLS.every((t) => t.permission === 'read')).toBe(true);
    expect(authorizeToolCall(external, 'campaign', auto('approval_required'))).toEqual({
      decision: 'needs_approval',
      reason: 'approval_required',
    });
    expect(authorizeToolCall(external, 'campaign', auto('full'))).toEqual({
      decision: 'refuse',
      reason: 'external_actions_disabled',
    });
    expect(authorizeToolCall(external, 'campaign', null)).toEqual({
      decision: 'refuse',
      reason: 'no_campaign',
    });
    expect(
      authorizeToolCall(external, 'campaign', { ...auto('full'), status: 'paused' }),
    ).toMatchObject({
      decision: 'needs_approval',
    });
  });
});

describe('schemas and errors', () => {
  it('validates inputs strictly', () => {
    expect(createConversationInput.parse({})).toEqual({});
    expect(createConversationInput.parse({ campaignId: null, title: ' Hi ' })).toEqual({
      campaignId: null,
      title: 'Hi',
    });
    expect(createConversationInput.safeParse({ campaignId: 'x' }).success).toBe(false);
    expect(createConversationInput.safeParse({ extra: 1 }).success).toBe(false);
    expect(postMessageInput.parse({ content: '  hello\nthere ' }).content).toBe('hello\nthere');
    expect(postMessageInput.safeParse({ content: '   ' }).success).toBe(false);
    expect(postMessageInput.safeParse({ content: 'x'.repeat(4001) }).success).toBe(false);
    expect(postMessageInput.safeParse({ content: 'bad\u0007' }).success).toBe(false);
    expect(answerClarificationInput.safeParse({ answer: 'x'.repeat(2001) }).success).toBe(false);
  });

  it('maps SQL error reasons, falling back to campaign/identity/workspace reasons', () => {
    expect(fromAgentDbError({ code: 'ZA429', message: 'rate_limited' })).toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
    });
    expect(fromAgentDbError({ code: 'ZA409', message: 'agent_busy' })).toMatchObject({
      code: 'CONFLICT',
    });
    expect(fromAgentDbError({ code: 'ZA409', message: 'campaign_archived' })).toMatchObject({
      code: 'CONFLICT',
    });
    expect(fromAgentDbError({ code: '23505', message: 'x' })).toBeNull();
    expect(agentError('conversation_not_found').httpStatus).toBe(404);
  });
});
