import { describe, expect, it } from 'vitest';
import { AppError } from '@zuilt/errors';
import { workPlanForPrompt } from './engine';
import { jobFailureReason, SpecialistTimeoutError } from './orchestration';
import { SPECIALIST_RUNNERS } from './specialist-runners';
import {
  SPECIALIST_NAMES,
  SPECIALISTS,
  getSpecialist,
  isSpecialistName,
  routeSpecialists,
  specialistLabel,
  specialistPlan,
  toolsForSpecialists,
} from './specialists';
import type { AgentTool } from './tools';

const tool = (name: string): AgentTool => ({
  name,
  description: name,
  permission: 'read',
  scopes: ['workspace'],
  input: { parse: (x: unknown) => x } as never,
  run: async () => ({}),
});

describe('M7 specialist registry', () => {
  it('defines all nine spec roles with responsibilities, I/O, permissions, failure handling and boundaries', () => {
    expect(SPECIALISTS.map((s) => s.name)).toEqual([...SPECIALIST_NAMES]);
    for (const s of SPECIALISTS) {
      for (const field of [
        s.label,
        s.responsibility,
        s.inputs,
        s.outputs,
        s.failureHandling,
        s.contextBoundary,
      ]) {
        expect(field.length, s.name).toBeGreaterThan(3);
      }
      // No specialist can act outside ZUILT on its own.
      expect(['read', 'draft_only']).toContain(s.permission);
    }
  });

  it('every runnable specialist has a background runner, and only those (matches the SQL registry)', () => {
    const runnable = SPECIALISTS.filter((s) => s.runnable).map((s) => s.name);
    expect(runnable).toEqual([
      'context',
      'discovery',
      'research',
      'portfolio',
      'cv_intelligence',
      'matching',
      'application',
      'communication',
    ]);
    expect(Object.keys(SPECIALIST_RUNNERS).sort()).toEqual([...runnable].sort());
    expect(SPECIALISTS.filter((s) => !s.runnable).every((s) => s.milestone !== 'M7')).toBe(true);
  });

  it('labels and names', () => {
    expect(isSpecialistName('matching')).toBe(true);
    expect(isSpecialistName('hacker')).toBe(false);
    expect(specialistLabel('cv_intelligence')).toBe('CV intelligence');
    expect(specialistLabel('unknown')).toBe('Specialist');
    expect(getSpecialist('follow_up').milestone).toBe('M10');
  });
});

describe('M7 task routing', () => {
  it('always includes context and selects only task-relevant specialists, in registry order', () => {
    expect(routeSpecialists('Find remote frontend developer jobs and match my CV')).toEqual([
      'context',
      'discovery',
      'cv_intelligence',
      'matching',
    ]);
    expect(routeSpecialists('Draft a cover letter for this application')).toEqual([
      'context',
      'application',
    ]);
    expect(routeSpecialists('Remind me to follow up with Acme next week')).toEqual([
      'context',
      'follow_up',
    ]);
    expect(routeSpecialists('Review my portfolio projects on GitHub')).toEqual([
      'context',
      'portfolio',
    ]);
  });

  it('does not route every specialist for a simple request', () => {
    expect(routeSpecialists('How does my campaign look?')).toEqual(['context']);
    expect(routeSpecialists('Thanks!')).toEqual(['context']);
    // Word boundaries: "benefits" is not "fit", "projection" is not "projects".
    expect(routeSpecialists('Tell me about the benefits and the projection')).toEqual(['context']);
  });

  it('matching or applying to roles brings in discovery', () => {
    expect(routeSpecialists('Which roles are a good fit?')).toEqual([
      'context',
      'discovery',
      'matching',
    ]);
  });

  it('only exposes tools that selected specialists declare', () => {
    const tools = [tool('get_campaign_details'), tool('send_email')];
    expect(toolsForSpecialists(tools, ['context']).map((t) => t.name)).toEqual([
      'get_campaign_details',
    ]);
    expect(toolsForSpecialists(tools, ['communication'])).toEqual([]);
  });

  it('plans queue runnable specialists and mark later-milestone ones unavailable', () => {
    expect(specialistPlan(['context', 'discovery', 'application', 'follow_up'])).toEqual([
      { specialist: 'context', status: 'queued' },
      { specialist: 'discovery', status: 'queued' },
      { specialist: 'application', status: 'queued' },
      { specialist: 'follow_up', status: 'unavailable' },
    ]);
  });

  it('tells the model what runs in the background and what it must not claim', () => {
    const text = workPlanForPrompt(['context', 'discovery', 'application', 'follow_up']);
    expect(text).toContain(
      'running in the background after this reply: Context, Discovery, Application',
    );
    expect(text).toContain('NOT available in this version: Follow-up');
    expect(workPlanForPrompt(['context'])).toContain('nothing requested is unavailable');
  });
});

describe('M7 job failure reasons', () => {
  it('are short stable slugs, never raw messages', () => {
    expect(jobFailureReason(new SpecialistTimeoutError('context'))).toBe('timeout');
    expect(jobFailureReason(new AppError('UPSTREAM_ERROR'))).toBe('upstream_error');
    expect(jobFailureReason(new Error('password=hunter2 leaked'))).toBe('job_failed');
  });
});
