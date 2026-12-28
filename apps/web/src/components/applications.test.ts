import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ApplicationDetail } from '@zuilt/applications';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: () => {}, push: () => {} }),
}));

const { ApplicationWorkspace, AutopilotBanner, StageBadge } = await import('./applications');

const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

function detail(mode: 'approval_required' | 'full' = 'approval_required'): ApplicationDetail {
  const now = '2026-12-28T10:00:00.000Z';
  return {
    application: {
      id: 'a1',
      campaignId: 'c1',
      campaignName: 'Frontend',
      opportunity: {
        id: 'o1',
        title: 'Frontend Engineer',
        company: 'Acme',
        location: 'Lagos',
        applicationUrl: 'https://jobs.acme.com/1',
        sourceHost: 'jobs.acme.com',
        matchScore: 70,
      },
      stage: 'draft',
      stageChangedAt: now,
      cvLabel: 'Main CV · v1 · cv.pdf',
      appliedAt: null,
      appliedVia: null,
      documents: [],
      pendingApprovals: 0,
      createdAt: now,
      updatedAt: now,
      cvId: 'cv1',
      cvVersionId: 'v1',
      notes: null,
    },
    opportunity: { applicationUrl: 'https://jobs.acme.com/1' } as ApplicationDetail['opportunity'],
    campaign: {
      id: 'c1',
      name: 'Frontend',
      status: 'active',
      targetRole: 'Frontend Developer',
      automation: {
        mode,
        dailyCap: null,
        allowedActions: [],
        allowedDestinations: [],
        setBy: null,
        setAt: null,
      },
      cvs: [{ cvId: 'cv1', title: 'Main CV', isPrimary: true }],
    },
    documents: [
      {
        id: 'd1',
        kind: 'cv_tailoring',
        version: 1,
        generatedBy: 'ai',
        groundingStatus: 'needs_review',
        createdAt: now,
        createdBy: 'u1',
        body: 'Tailored summary',
        contentSha256: 'a'.repeat(64),
        content: {
          format: 'structured',
          kind: 'cv_tailoring',
          summary: [{ text: 'Frontend developer at Paystack.', refs: ['S1'] }],
          highlights: [],
          skills: ['React'],
          gaps: ['Kubernetes'],
          recommendations: [],
        },
        grounding: {
          sources: [{ ref: 'S1', type: 'fact', id: 'f1', label: 'Frontend Developer · Paystack' }],
          removed: [
            {
              text: 'Kubernetes expert.',
              reasons: [{ code: 'unsupported_skill', value: 'Kubernetes' }],
            },
          ],
          warnings: [],
          checked: 2,
          kept: 1,
        },
      },
    ],
    versions: [],
    approvals: [],
    events: [
      {
        id: 'e1',
        kind: 'application.created',
        detail: {},
        actor: { id: 'u1', name: 'Ada' },
        createdAt: now,
      },
    ],
    approvalPreview: {
      submit_application: {
        required: mode === 'approval_required',
        reason: mode === 'full' ? 'automation_full' : 'approval_mode',
      },
      send_email: { required: true, reason: 'approval_mode' },
      send_message: { required: true, reason: 'approval_mode' },
      send_followup: { required: true, reason: 'approval_mode' },
    },
    capabilities: { aiConfigured: false, externalExecution: false },
  };
}

describe('application workspace', () => {
  it('shows grounded drafts with their sources and what was removed', () => {
    const html = render(
      createElement(ApplicationWorkspace, {
        workspaceId: 'w1',
        detail: detail(),
        canChangeAutomation: true,
      }),
    );
    expect(html).toContain('Frontend developer at Paystack.');
    expect(html).toContain('Some statements removed');
    expect(html).toContain('Kubernetes expert.');
    expect(html).toContain('is not in your information');
    expect(html).toContain('Not in your information (gaps against this listing)');
    expect(html).toContain('AI drafting is not configured');
    expect(html).toContain('does not send or submit anything yet');
    expect(html).toContain('Ask for approval');
    expect(html).toContain('Ask first');
    expect(html).not.toContain('Autopilot is on');
  });

  it('makes Autopilot obvious, with a switch back to asking first', () => {
    const html = render(
      createElement(ApplicationWorkspace, {
        workspaceId: 'w1',
        detail: detail('full'),
        canChangeAutomation: true,
      }),
    );
    expect(html).toContain('Autopilot is on for this campaign');
    expect(html).toContain('written to the audit log');
    expect(html).toContain('Switch to ask first');
    expect(html).toContain('Record with Autopilot');
    const limited = render(
      createElement(AutopilotBanner, {
        workspaceId: 'w',
        campaignId: 'c',
        mode: 'limited',
        canChange: false,
      }),
    );
    expect(limited).toContain('Autopilot within limits is on');
    expect(limited).not.toContain('Switch to ask first');
  });

  it('labels stages', () => {
    expect(render(createElement(StageBadge, { stage: 'pending_approval' }))).toContain(
      'Waiting for approval',
    );
  });
});
