import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  draftCardLine,
  EmailDraftCard,
  pendingOutreachItems,
  splitDraft,
  type OutreachCardItem,
} from './email-draft-card';

const item = (over: Partial<OutreachCardItem> = {}): OutreachCardItem => ({
  applicationId: 'a1',
  approvalId: 'p1',
  title: 'Frontend Engineer',
  company: 'Acme',
  kind: 'job',
  to: 'jobs@acme.com',
  status: 'awaiting_approval',
  ...over,
});

describe('email draft cards (phase 5: manual approval)', () => {
  it('shows a card only for emails that wait for approval', () => {
    expect(pendingOutreachItems({})).toEqual([]);
    expect(pendingOutreachItems({ outreach: { items: 'x' } })).toEqual([]);
    const items = pendingOutreachItems({
      outreach: {
        items: [
          item(),
          item({ approvalId: 'p2', status: 'queued' }),
          item({ approvalId: null }),
          item({ approvalId: 'p3', status: 'drafted' }),
        ],
      },
    });
    expect(items.map((i) => i.approvalId)).toEqual(['p1']);
  });

  it('says what happened once a card no longer waits', () => {
    expect(draftCardLine('approved', item())).toBe(
      'Approved — sending to Acme (jobs@acme.com) from your Gmail.',
    );
    expect(draftCardLine('cancelled', item({ company: null }))).toBe(
      'Not sent: the email to jobs@acme.com.',
    );
    expect(draftCardLine('superseded', item())).toContain('Replaced by an edited email');
  });

  it('splits the subject line from the body', () => {
    expect(splitDraft('Subject: Hello Acme\n\nDear team,\nHi')).toEqual({
      subject: 'Hello Acme',
      body: 'Dear team,\nHi',
    });
    expect(splitDraft('Dear team')).toEqual({ subject: null, body: 'Dear team' });
  });

  it('renders a loading line before the draft arrives', () => {
    const html = renderToStaticMarkup(
      createElement(EmailDraftCard, { workspaceId: 'w1', item: item() }),
    );
    expect(html).toContain('Loading the email to jobs@acme.com');
  });
});
