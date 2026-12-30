import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EMAIL_GUARDRAILS, manualApprovalCopy, OutreachSettingsForm } from './outreach-settings';

const render = (
  dailyEmailCap: number,
  canEditCap: boolean,
  manual: { on: boolean; canEdit: boolean } = { on: false, canEdit: true },
) =>
  renderToStaticMarkup(
    createElement(OutreachSettingsForm, {
      workspaceId: 'w1',
      initial: {
        dailyEmailCap,
        canEditCap,
        manualApproval: manual.on,
        canEditManualApproval: manual.canEdit,
      },
    }),
  );

describe('Settings → Emails (phase 4)', () => {
  it('lists the guardrails that always apply', () => {
    const html = render(20, true);
    for (const g of EMAIL_GUARDRAILS) expect(html).toContain(g.replace('’', '&#x27;').slice(0, 20));
  });

  it('lets the owner change the daily limit (1–100)', () => {
    const html = render(20, true);
    expect(html).toContain('Emails per day');
    const input = /<input[^>]*name="dailyEmailCap"[^>]*>/.exec(html)?.[0] ?? '';
    expect(input).toContain('min="1"');
    expect(input).toContain('max="100"');
    expect(input).toContain('value="20"');
    expect(html).toContain('Save');
  });

  it('shows others the limit read-only', () => {
    const html = render(12, false);
    expect(html).not.toContain('name="dailyEmailCap"');
    expect(html).toContain('<strong class="font-semibold text-ink">12</strong>');
    expect(html).toContain('Only the workspace owner can change this.');
  });

  it('phase 5: Autopilot by default, with a manual-approval switch for owners and admins', () => {
    const off = render(20, true);
    expect(off).toContain('Autopilot is on');
    expect(off).toMatch(/role="switch"[^>]*aria-checked="false"/);
    const tag = (html: string) => /<button[^>]*role="switch"[^>]*>/.exec(html)?.[0] ?? '';
    expect(tag(off)).not.toContain('disabled=""');
    const on = render(20, true, { on: true, canEdit: true });
    expect(on).toContain('Manual approval is on');
    expect(on).toMatch(/role="switch"[^>]*aria-checked="true"/);
    const readOnly = render(20, false, { on: false, canEdit: false });
    expect(readOnly).toContain('Only owners and admins can change this.');
    expect(readOnly).toMatch(
      /<button[^>]*disabled=""[^>]*role="switch"|role="switch"[^>]*disabled=""/,
    );
    expect(manualApprovalCopy(true).description).toContain('Approve, Edit and Not now');
  });
});
