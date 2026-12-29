import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { GmailIntegrationView } from '@zuilt/integrations/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: () => {}, push: () => {} }),
}));

const { GmailIntegrationCard } = await import('./integrations');

const view = (over: Partial<GmailIntegrationView>): GmailIntegrationView => ({
  provider: 'gmail',
  configured: true,
  status: 'not_connected',
  scopes: [],
  connectedAt: null,
  lastUsedAt: null,
  disconnectedAt: null,
  ...over,
});

const render = (gmail: GmailIntegrationView) =>
  renderToStaticMarkup(createElement(GmailIntegrationCard, { workspaceId: 'w1', gmail }));

describe('Gmail integration card (M10)', () => {
  it('explains send-only access and offers Connect', () => {
    const html = render(view({}));
    expect(html).toContain('Send-only');
    expect(html).toContain('cannot read, search or delete your mail');
    expect(html).toContain('Connect Gmail');
    expect(html).not.toContain('Disconnect');
  });

  it('says when this deployment is not configured, with no connect button', () => {
    const html = render(view({ configured: false, status: 'not_configured' }));
    expect(html).toContain('Not configured');
    expect(html).toContain('not configured on this deployment');
    expect(html).not.toContain('Connect Gmail');
  });

  it('shows a connected account with Disconnect, and asks to reconnect when needed', () => {
    const connected = render(
      view({ status: 'connected', connectedAt: '2026-12-28T10:00:00.000Z', scopes: ['x'] }),
    );
    expect(connected).toContain('Connected');
    expect(connected).toContain('Disconnect');
    expect(connected).toContain('Last email sent');
    const reconnect = render(view({ status: 'reconnect_required' }));
    expect(reconnect).toContain('Reconnect Gmail');
    expect(reconnect).toContain('stopped accepting');
  });

  it('never names the AI model company', () => {
    for (const status of [
      'not_connected',
      'connected',
      'reconnect_required',
      'not_configured',
    ] as const) {
      expect(render(view({ status }))).not.toMatch(/gemini|google ai|openai|anthropic/i);
    }
  });
});
