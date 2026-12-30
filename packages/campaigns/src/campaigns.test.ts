import { describe, expect, it } from 'vitest';
import {
  approvalDecision,
  campaignPermissions,
  campaignRequiresApproval,
  canSetAutomationMode,
  destinationHost,
  nextStatus,
  optionLabel,
  STATUS_ACTIONS,
  CAMPAIGN_STATUSES,
  type CampaignAutomation,
  type CampaignStatus,
} from './model';
import {
  addContextInput,
  automationInput,
  createCampaignInput,
  deleteCampaignInput,
  setCampaignCvsInput,
  toCampaignFields,
  updateCampaignInput,
  updateContextInput,
} from './schemas';
import { campaignError, fromCampaignDbError } from './errors';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('campaign input schemas', () => {
  it('requires a name and a target role, trims and normalises lists', () => {
    expect(createCampaignInput.safeParse({ name: 'X' }).success).toBe(false);
    expect(createCampaignInput.safeParse({ name: ' ', targetRole: 'Dev' }).success).toBe(false);
    const parsed = createCampaignInput.parse({
      name: ' Frontend — Remote — UK ',
      targetRole: ' Frontend Developer ',
      targetLocation: 'United Kingdom',
      targetIndustry: '',
      workArrangements: ['remote', 'remote', 'hybrid'],
      requiredSkills: [' React ', 'react', '', 'TypeScript'],
      salary: { min: 50000, max: 70000, currency: 'gbp', period: 'year' },
      instructions: 'Line one\nLine two',
    });
    expect(parsed).toMatchObject({
      name: 'Frontend — Remote — UK',
      targetRole: 'Frontend Developer',
      targetIndustry: null,
      workArrangements: ['remote', 'hybrid'],
      requiredSkills: ['React', 'TypeScript'],
      salary: { min: 50000, max: 70000, currency: 'GBP', period: 'year' },
      instructions: 'Line one\nLine two',
    });
  });

  it('refuses unknown fields, bad enums, control characters and bad salaries', () => {
    const base = { name: 'n', targetRole: 'r' };
    for (const bad of [
      { ...base, extra: 1 },
      { ...base, workArrangements: ['moon'] },
      { ...base, employmentTypes: ['gig'] },
      { ...base, experienceLevel: 'wizard' },
      { ...base, name: 'a\u0000b' },
      { ...base, salary: { currency: 'GBP', period: 'year' } },
      { ...base, salary: { min: 10, max: 5, currency: 'GBP', period: 'year' } },
      { ...base, salary: { min: 10, currency: 'pounds', period: 'year' } },
      { ...base, salary: { min: 10.5, currency: 'GBP', period: 'year' } },
      { ...base, requiredSkills: Array.from({ length: 51 }, (_, i) => `s${i}`) },
      { ...base, targetCompanies: ['Acme'], excludedCompanies: ['acme'] },
      { ...base, weeklyApplicationLimit: 5 },
    ]) {
      expect(createCampaignInput.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('update is partial, cannot be empty, and cannot blank the target', () => {
    expect(updateCampaignInput.safeParse({}).success).toBe(false);
    expect(updateCampaignInput.safeParse({ targetRole: '' }).success).toBe(false);
    expect(updateCampaignInput.parse({ targetLocation: '' })).toEqual({ targetLocation: null });
    expect(updateCampaignInput.safeParse({ automation: { mode: 'full' } }).success).toBe(false);
  });

  it('maps camelCase input to the SQL field object, salary as a group', () => {
    expect(
      toCampaignFields({
        name: 'n',
        targetRole: 'r',
        salary: { min: 1, max: null, currency: 'EUR', period: 'month' },
        discoveryFrequency: 'weekly',
      }),
    ).toEqual({
      name: 'n',
      target_role: 'r',
      discovery_frequency: 'weekly',
      salary_min: 1,
      salary_max: null,
      salary_currency: 'EUR',
      salary_period: 'month',
    });
    expect(toCampaignFields({ salary: null })).toEqual({
      salary_min: null,
      salary_max: null,
      salary_currency: null,
      salary_period: null,
    });
    expect(toCampaignFields({ targetLocation: null })).toEqual({ target_location: null });
  });

  it('CV selection needs a primary among the chosen CVs', () => {
    expect(setCampaignCvsInput.safeParse({ cvIds: [], primaryCvId: null }).success).toBe(true);
    expect(setCampaignCvsInput.safeParse({ cvIds: [A, B], primaryCvId: B }).success).toBe(true);
    expect(setCampaignCvsInput.safeParse({ cvIds: [A], primaryCvId: null }).success).toBe(false);
    expect(setCampaignCvsInput.safeParse({ cvIds: [A], primaryCvId: B }).success).toBe(false);
    expect(setCampaignCvsInput.safeParse({ cvIds: [], primaryCvId: A }).success).toBe(false);
    expect(setCampaignCvsInput.safeParse({ cvIds: [A, A], primaryCvId: A }).success).toBe(false);
    expect(
      setCampaignCvsInput.safeParse({
        cvIds: Array.from({ length: 6 }, () => crypto.randomUUID()),
        primaryCvId: A,
      }).success,
    ).toBe(false);
  });

  it('context entries and delete confirmation', () => {
    expect(addContextInput.parse({ kind: 'constraint', body: ' No agencies ' })).toEqual({
      kind: 'constraint',
      body: 'No agencies',
    });
    expect(addContextInput.safeParse({ kind: 'secret', body: 'x' }).success).toBe(false);
    expect(addContextInput.safeParse({ kind: 'note', body: '' }).success).toBe(false);
    expect(
      addContextInput.safeParse({ kind: 'note', body: 'x', reviewAfter: '2027-02-30x' }).success,
    ).toBe(false);
    expect(updateContextInput.safeParse({}).success).toBe(false);
    expect(updateContextInput.parse({ reviewAfter: null })).toEqual({ reviewAfter: null });
    expect(deleteCampaignInput.safeParse({}).success).toBe(false);
  });

  it('automation: approval by default, limited needs cap + actions, hosts normalised', () => {
    expect(automationInput.parse({ mode: 'approval_required', dailyCap: 5 })).toEqual({
      mode: 'approval_required',
      dailyCap: null,
      allowedActions: [],
      allowedDestinations: [],
    });
    expect(automationInput.safeParse({ mode: 'limited' }).success).toBe(false);
    expect(automationInput.safeParse({ mode: 'limited', dailyCap: 5 }).success).toBe(false);
    expect(
      automationInput.safeParse({ mode: 'limited', dailyCap: 0, allowedActions: ['send_email'] })
        .success,
    ).toBe(false);
    expect(
      automationInput.parse({
        mode: 'limited',
        dailyCap: 3,
        allowedActions: ['submit_application', 'submit_application'],
        allowedDestinations: ['https://Jobs.Example.com/path', 'greenhouse.io'],
      }),
    ).toEqual({
      mode: 'limited',
      dailyCap: 3,
      allowedActions: ['submit_application'],
      allowedDestinations: ['jobs.example.com', 'greenhouse.io'],
    });
    for (const host of ['localhost', 'a b.com', '10.0.0.1', '10.0.0.1x', '-x.com']) {
      expect(
        automationInput.safeParse({
          mode: 'limited',
          dailyCap: 1,
          allowedActions: ['send_email'],
          allowedDestinations: [host],
        }).success,
        host,
      ).toBe(false);
    }
    expect(automationInput.safeParse({ mode: 'yolo' }).success).toBe(false);
    expect(createCampaignInput.parse({ name: 'n', targetRole: 'r' }).automation).toBeUndefined();
  });
});

describe('campaign lifecycle and permissions', () => {
  it('follows the documented state machine', () => {
    const table: Record<CampaignStatus, Record<string, CampaignStatus | null>> = {
      active: { pause: 'paused', resume: null, archive: 'archived', restore: null },
      paused: { pause: null, resume: 'active', archive: 'archived', restore: null },
      archived: { pause: null, resume: null, archive: null, restore: 'paused' },
    };
    for (const status of CAMPAIGN_STATUSES) {
      for (const action of STATUS_ACTIONS) {
        expect(nextStatus(status, action), `${status} ${action}`).toBe(table[status][action]);
      }
    }
  });

  it('owners, admins and the creator manage; archived is read-only; active cannot be deleted', () => {
    const me = 'me';
    const active = { status: 'active' as const, createdBy: 'other' };
    expect(campaignPermissions('member', active, me)).toMatchObject({
      canEdit: true,
      canPause: true,
      canArchive: false,
      canDelete: false,
      canSetAutomation: false,
      deleteBlockedReason: null,
    });
    expect(campaignPermissions('member', { ...active, createdBy: me }, me)).toMatchObject({
      canArchive: true,
      canDelete: false,
      deleteBlockedReason: 'campaign_active',
    });
    expect(campaignPermissions('admin', { status: 'paused', createdBy: null }, me)).toMatchObject({
      canResume: true,
      canDelete: true,
      canSetAutomation: true,
    });
    expect(campaignPermissions('owner', { status: 'archived', createdBy: null }, me)).toEqual({
      canEdit: false,
      canPause: false,
      canResume: false,
      canArchive: false,
      canRestore: true,
      canDelete: true,
      canSetAutomation: false,
      deleteBlockedReason: null,
    });
  });

  it('only owners/admins may enable limited or full automation', () => {
    expect(canSetAutomationMode('member', 'approval_required')).toBe(true);
    expect(canSetAutomationMode('member', 'limited')).toBe(false);
    expect(canSetAutomationMode('member', 'full')).toBe(false);
    expect(canSetAutomationMode('admin', 'full')).toBe(true);
    expect(canSetAutomationMode('owner', 'limited')).toBe(true);
  });

  it('labels options', () => {
    expect(optionLabel('full_time')).toBe('Full time');
  });
});

describe('campaignRequiresApproval (spec §11, enforced from M9/M10)', () => {
  const automation = (over: Partial<CampaignAutomation> = {}) => ({
    mode: 'approval_required' as const,
    dailyCap: null,
    allowedActions: [],
    allowedDestinations: [],
    ...over,
  });
  const active = (a: ReturnType<typeof automation>) => ({
    status: 'active' as const,
    automation: a,
  });
  const email = { type: 'send_email' as const, destination: 'hr@jobs.example.com' };

  it('phase 5: the workspace manual-approval switch overrides Autopilot', () => {
    const full = active(automation({ mode: 'full' } as never));
    expect(approvalDecision(full, email)).toEqual({ required: false, reason: 'automation_full' });
    expect(approvalDecision({ ...full, manualApproval: true }, email)).toEqual({
      required: true,
      reason: 'workspace_manual_approval',
    });
    expect(approvalDecision({ ...full, manualApproval: false }, email).required).toBe(false);
    // A paused campaign still says why it asks first.
    expect(
      approvalDecision({ ...full, status: 'paused' as never, manualApproval: true }, email).reason,
    ).toBe('campaign_not_active');
  });

  it('asks for everything by default', () => {
    for (const type of [
      'send_email',
      'submit_application',
      'send_message',
      'send_followup',
    ] as const) {
      expect(campaignRequiresApproval(active(automation()), { type })).toBe(true);
    }
    expect(approvalDecision(active(automation()), email).reason).toBe('approval_mode');
  });

  it('full automation acts without asking, but never on a paused or archived campaign', () => {
    const full = automation({ mode: 'full' });
    expect(campaignRequiresApproval(active(full), email)).toBe(false);
    expect(campaignRequiresApproval({ status: 'paused', automation: full }, email)).toBe(true);
    expect(approvalDecision({ status: 'archived', automation: full }, email).reason).toBe(
      'campaign_not_active',
    );
    expect(
      campaignRequiresApproval(active(full), {
        type: 'delete_account' as never,
        destination: null,
      }),
    ).toBe(true);
  });

  it('limited automation honours action types, destinations and the daily cap', () => {
    const limited = automation({
      mode: 'limited',
      dailyCap: 2,
      allowedActions: ['send_email', 'submit_application'],
      allowedDestinations: ['example.com'],
    });
    const c = active(limited);
    const used = (n: number) => ({ externalActionsToday: n });
    expect(approvalDecision(c, email, used(0))).toEqual({
      required: false,
      reason: 'automation_limited',
    });
    expect(approvalDecision(c, email, used(2)).reason).toBe('daily_cap_reached');
    expect(approvalDecision(c, email).reason).toBe('usage_unknown');
    expect(
      approvalDecision(c, { type: 'send_message', destination: 'x@example.com' }, used(0)).reason,
    ).toBe('action_not_allowed');
    expect(
      approvalDecision(
        c,
        { type: 'submit_application', destination: 'https://evil-example.com/apply' },
        used(0),
      ).reason,
    ).toBe('destination_not_allowed');
    expect(
      approvalDecision(
        c,
        { type: 'submit_application', destination: 'https://careers.example.com/x' },
        used(1),
      ).required,
    ).toBe(false);
    expect(approvalDecision(c, { type: 'send_email' }, used(0)).reason).toBe('destination_unknown');
    const anywhere = active(
      automation({ mode: 'limited', dailyCap: 1, allowedActions: ['send_email'] }),
    );
    expect(campaignRequiresApproval(anywhere, { type: 'send_email' }, used(0))).toBe(false);
  });

  it('reads destinations from emails, URLs and hosts', () => {
    expect(destinationHost('HR@Jobs.Example.com')).toBe('jobs.example.com');
    expect(destinationHost('https://boards.greenhouse.io/acme/jobs/1')).toBe(
      'boards.greenhouse.io',
    );
    expect(destinationHost('example.org')).toBe('example.org');
    expect(destinationHost('ftp://example.org')).toBeNull();
    expect(destinationHost('')).toBeNull();
    expect(destinationHost(null)).toBeNull();
  });
});

describe('campaign errors', () => {
  it('maps ZA reasons and falls through to identity/workspace reasons', () => {
    expect(fromCampaignDbError({ code: 'ZA409', message: 'campaign_active' })).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'campaign_active' },
    });
    expect(fromCampaignDbError({ code: 'ZA404', message: 'cv_not_found' })).toMatchObject({
      code: 'NOT_FOUND',
      details: { reason: 'cv_not_found' },
    });
    expect(fromCampaignDbError({ code: 'ZA403', message: 'forbidden' })).toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(fromCampaignDbError({ code: '23505', message: 'x' })).toBeNull();
    expect(campaignError('automation_forbidden').code).toBe('FORBIDDEN');
  });
});
