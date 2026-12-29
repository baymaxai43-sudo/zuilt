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
    followUps: [],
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
    capabilities: { aiConfigured: false, externalExecution: false, emailSending: false },
  };
}

function sentApproval(
  execution: NonNullable<ApplicationDetail['approvals'][number]['execution']>,
): ApplicationDetail['approvals'][number] {
  return {
    id: 'p1',
    applicationId: 'a1',
    campaignId: 'c1',
    actionType: 'send_email',
    destination: 'hr@acme.com',
    destinationHost: 'acme.com',
    status: 'approved',
    authorizationKind: 'user_approval',
    automationMode: 'approval_required',
    decisionReason: 'approval_mode',
    payloadSummary: {},
    payloadSha256: 'a'.repeat(64),
    documentIds: ['d1'],
    requestedBy: { id: 'u1', name: 'Ada' },
    requestedAt: '2026-12-28T10:00:00.000Z',
    decidedBy: { id: 'u1', name: 'Ada' },
    decidedAt: '2026-12-28T10:01:00.000Z',
    decisionNote: null,
    executionStatus: execution.status === 'sent' ? 'succeeded' : 'not_started',
    executedAt: execution.status === 'sent' ? '2026-12-28T10:02:00.000Z' : null,
    execution,
    canDecide: execution.status !== 'sent',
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
    expect(html).toContain('Sending from ZUILT is not configured on this deployment');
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

  it('M10: shows Gmail sending status on approvals, the connect prompt and follow-ups', () => {
    const base = detail();
    const sent = sentApproval({
      id: 'x1',
      status: 'sent',
      reason: null,
      scheduledFor: '2026-12-28T10:01:00.000Z',
      attempts: 1,
      finishedAt: '2026-12-28T10:02:00.000Z',
      provider: 'gmail',
    });
    const waiting = {
      ...sentApproval({
        id: 'x2',
        status: 'waiting_for_connection',
        reason: 'gmail_not_connected',
        scheduledFor: '2026-12-28T10:01:00.000Z',
        attempts: 0,
        finishedAt: null,
        provider: 'gmail',
      }),
      id: 'p2',
    };
    const unknown = {
      ...sentApproval({
        id: 'x3',
        status: 'outcome_unknown',
        reason: 'gmail_server_error',
        scheduledFor: '2026-12-28T10:01:00.000Z',
        attempts: 1,
        finishedAt: '2026-12-28T10:02:00.000Z',
        provider: 'gmail',
      }),
      id: 'p3',
    };
    const html = render(
      createElement(ApplicationWorkspace, {
        workspaceId: 'w1',
        detail: {
          ...base,
          approvals: [sent, waiting, unknown],
          followUps: [
            {
              id: 'f1',
              applicationId: 'a1',
              recipient: 'hr@acme.com',
              scheduledFor: '2027-01-04T08:00:00.000Z',
              note: null,
              status: 'scheduled',
              approvalId: 'p9',
              createdBy: { id: 'u1', name: 'Ada' },
              createdAt: '2026-12-28T10:00:00.000Z',
              cancelledAt: null,
              canCancel: true,
            },
          ],
          capabilities: { aiConfigured: false, externalExecution: true, emailSending: true },
        },
        canChangeAutomation: true,
        gmailStatus: 'not_connected',
      }),
    );
    expect(html).toContain('Sent from Gmail');
    expect(html).toContain('Waiting for Gmail');
    expect(html).toContain('Connect Gmail in Settings');
    expect(html).toContain('Check your Sent folder');
    expect(html).toContain('will not send it again by itself');
    expect(html).toContain('Your Gmail is not connected');
    expect(html).toContain('href="/app/settings/integrations"');
    expect(html).toContain('go out from the Gmail account of the person who asked');
    expect(html).toContain('Follow-ups');
    expect(html).toContain('To hr@acme.com');
    expect(html).toContain('Scheduled');
    expect(html).toContain('Schedule follow-up');
    expect(html).toContain('Write the follow-up message draft first.');
  });
});
