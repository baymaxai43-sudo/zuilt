import { describe, expect, it } from 'vitest';
import { routeSpecialists, specialistPlan, toolsForSpecialists } from './specialists';
import type { AgentTool } from './tools';

const tool = (name: string): AgentTool => ({
  name, description: name, permission: 'read', scopes: ['workspace'],
  input: { parse: (x: unknown) => x } as never,
  run: async () => ({}),
});

describe('M7 specialist routing', () => {
  it('always includes context and selects only task-relevant specialists', () => {
    expect(routeSpecialists('Find remote frontend developer jobs and match my CV')).toEqual([
      'context', 'discovery', 'matching', 'cv_intelligence',
    ]);
  });

  it('does not route every specialist for a simple request', () => {
    expect(routeSpecialists('How does my campaign look?')).toEqual(['context']);
  });

  it('only exposes tools assigned to selected specialists', () => {
    expect(toolsForSpecialists([tool('get_campaign_details'), tool('send_email')], ['context'])
      .map((item) => item.name)).toEqual(['get_campaign_details']);
  });

  it('clearly labels later-milestone specialists unavailable rather than claiming execution', () => {
    expect(specialistPlan(['context', 'discovery'])).toEqual([
      { specialist: 'context', status: 'completed', summary: 'Context checked the available conversation context and requirements.' },
      { specialist: 'discovery', status: 'unavailable', summary: 'Discovery is registered but its specialist execution capability is not enabled in M7; planned for M8.' },
    ]);
  });
});
