import { describe, expect, it } from 'vitest';
import {
  countByKind,
  kindPhrase,
  outreachReport,
  outreachSettingsInput,
  rankCandidates,
  sentTodayLine,
  type OutreachItem,
  type OutreachOutcome,
} from './outreach';

const item = (kind: OutreachItem['kind'], status: OutreachItem['status']): OutreachItem => ({
  opportunityId: 'o',
  applicationId: 'a',
  approvalId: null,
  documentId: null,
  title: 'Frontend Engineer',
  company: 'Acme',
  kind,
  to: 'jobs@acme.com',
  status,
  reason: null,
});

const outcome = (over: Partial<OutreachOutcome>): OutreachOutcome => ({
  status: 'done',
  reason: null,
  gmailConnected: true,
  dailyCap: 20,
  usedToday: 0,
  items: [],
  ...over,
});

describe('find and email: pure helpers', () => {
  it('phrases counts by kind', () => {
    expect(kindPhrase({ job: 5, gig: 0, business: 3 })).toBe('5 roles and 3 local businesses');
    expect(kindPhrase({ job: 1, gig: 1, business: 1 })).toBe('1 role, 1 gig and 1 local business');
    expect(kindPhrase({ job: 0, gig: 2, business: 0 })).toBe('2 gigs');
    expect(kindPhrase({ job: 0, gig: 0, business: 0 })).toBe('');
    expect(
      countByKind([item('job', 'queued'), item('gig', 'drafted'), item('job', 'queued')], 'queued'),
    ).toEqual({ job: 2, gig: 0, business: 0 });
  });

  it('ranks jobs and gigs by fit, local businesses after them', () => {
    const rows = [
      { id: 'b', target_kind: 'business' as const, match_score: 99 },
      { id: 'j', target_kind: 'job' as const, match_score: 40 },
      { id: 'g', target_kind: 'gig' as const, match_score: 80 },
      { id: 'n', target_kind: 'job' as const, match_score: null },
    ];
    expect(rankCandidates(rows).map((r) => r.id)).toEqual(['g', 'j', 'n', 'b']);
  });

  it('reports a run in plain words', () => {
    expect(outreachReport(outcome({ status: 'paused' }))).toContain('paused');
    expect(outreachReport(outcome({ status: 'not_configured' }))).toContain('isn’t set up');
    expect(
      outreachReport(
        outcome({
          items: [item('job', 'queued'), item('business', 'queued'), item('gig', 'skipped')],
        }),
      ),
    ).toBe(
      'Sending 2 emails from your Gmail now: 1 role and 1 local business. One email per company, never the same person twice, each with an opt-out line.',
    );
    expect(
      outreachReport(outcome({ gmailConnected: false, items: [item('job', 'drafted')] })),
    ).toContain('I drafted 1 email (1 role). Connect Gmail');
    expect(outreachReport(outcome({ status: 'cap_reached', usedToday: 20 }))).toBe(
      'Today’s limit of 20 emails is reached; I’ll continue tomorrow.',
    );
    expect(outreachReport(outcome({ status: 'nothing_to_do' }))).toBe(
      'No new companies with a public contact email this time.',
    );
    expect(
      outreachReport(outcome({ status: 'stopped', reason: 'application_ai_rate_limited' })),
    ).toContain('I’ll try again on the next run');
  });

  it('says what was sent today', () => {
    const zero = { job: 0, gig: 0, business: 0 };
    expect(
      sentTodayLine({
        dailyCap: 20,
        gmailConnected: true,
        last24h: {
          sent: { job: 5, gig: 0, business: 3 },
          sending: zero,
          waitingForGmail: zero,
          awaitingApproval: { job: 1, gig: 0, business: 0 },
          failed: 1,
        },
      }),
    ).toBe(
      'Sent 8 emails today: 5 roles and 3 local businesses. 1 waiting for your approval, 1 not sent.',
    );
    expect(
      sentTodayLine({
        dailyCap: 20,
        gmailConnected: false,
        last24h: {
          sent: zero,
          sending: zero,
          waitingForGmail: zero,
          awaitingApproval: zero,
          failed: 0,
        },
      }),
    ).toBe('No emails sent today yet.');
  });

  it('validates the daily limit setting strictly', () => {
    expect(outreachSettingsInput.parse({ dailyEmailCap: 20 })).toEqual({ dailyEmailCap: 20 });
    expect(outreachSettingsInput.safeParse({ dailyEmailCap: 0 }).success).toBe(false);
    expect(outreachSettingsInput.safeParse({ dailyEmailCap: 101 }).success).toBe(false);
    expect(outreachSettingsInput.safeParse({ dailyEmailCap: 2.5 }).success).toBe(false);
    expect(outreachSettingsInput.safeParse({ other: 1 }).success).toBe(false);
  });
});
