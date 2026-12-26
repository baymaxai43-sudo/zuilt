import type { AgentTool } from './tools';

/** Specialist vocabulary and deterministic task router for M7. Specialists are internal
 * capabilities of the central assistant, never user-facing conversations. */
export const SPECIALISTS = [
  { name: 'context', label: 'Context', summary: 'Checks authorized workspace and campaign context before work.', input: 'current objective + authorized conversation context', output: 'rule assessment and scoped context', permission: 'read', toolAccess: ['get_campaign_details'], boundary: 'conversation scope' },
  { name: 'discovery', label: 'Discovery', summary: 'Finds and validates real opportunities.', input: 'campaign target and preferences', output: 'source-attributed opportunity candidates', permission: 'read', toolAccess: [], boundary: 'campaign', milestone: 'M8' },
  { name: 'research', label: 'Research', summary: 'Researches companies and clients.', input: 'validated opportunity or company', output: 'source-attributed research notes', permission: 'read', toolAccess: [], boundary: 'campaign', milestone: 'M8' },
  { name: 'portfolio', label: 'Portfolio', summary: 'Reviews professional portfolio information.', input: 'authorized portfolio sources', output: 'unverified, evidence-backed project suggestions', permission: 'read', toolAccess: [], boundary: 'workspace or campaign' },
  { name: 'cv_intelligence', label: 'CV intelligence', summary: 'Analyzes CVs and professional evidence.', input: 'selected CV and authorized identity facts', output: 'evidence-backed analysis', permission: 'read', toolAccess: [], boundary: 'workspace or campaign' },
  { name: 'matching', label: 'Matching', summary: 'Compares opportunities with a campaign and CV.', input: 'source-backed opportunity + campaign context', output: 'explainable fit and gaps', permission: 'read', toolAccess: [], boundary: 'campaign', milestone: 'M8' },
  { name: 'application', label: 'Application', summary: 'Prepares grounded application materials.', input: 'validated opportunity + selected CV', output: 'draft only; external submission requires approval', permission: 'draft_only', toolAccess: [], boundary: 'campaign', milestone: 'M9' },
  { name: 'communication', label: 'Communication', summary: 'Drafts professional communications.', input: 'user objective + verified identity context', output: 'draft only; sending requires approval', permission: 'draft_only', toolAccess: [], boundary: 'campaign', milestone: 'M9' },
  { name: 'follow_up', label: 'Follow-up', summary: 'Tracks and prepares follow-up work.', input: 'application or communication history', output: 'suggested follow-up draft', permission: 'draft_only', toolAccess: [], boundary: 'campaign', milestone: 'M10' },
] as const;

export type SpecialistName = (typeof SPECIALISTS)[number]['name'];
export interface SpecialistStep {
  specialist: SpecialistName;
  status: 'selected' | 'completed' | 'unavailable';
  summary: string;
}

const patterns: ReadonlyArray<{ specialist: SpecialistName; pattern: RegExp }> = [
  { specialist: 'discovery', pattern: /\b(find|search|discover|look for|jobs?|opportunities|vacanc(?:y|ies))\b/i },
  { specialist: 'research', pattern: /\b(research|company|employer|client|organization)\b/i },
  { specialist: 'portfolio', pattern: /\b(portfolio|project site|github profile)\b/i },
  { specialist: 'cv_intelligence', pattern: /\b(cv|curriculum vitae|resume|résumé)\b/i },
  { specialist: 'matching', pattern: /\b(match|suitable|fit|compare|requirements)\b/i },
  { specialist: 'application', pattern: /\b(apply|application|cover letter)\b/i },
  { specialist: 'communication', pattern: /\b(email|message|outreach|contact|write to)\b/i },
  { specialist: 'follow_up', pattern: /\b(follow.?up|remind|reply|response)\b/i },
];

const metadata = new Map<string, (typeof SPECIALISTS)[number]>(SPECIALISTS.map((s) => [s.name, s]));

/** Select only specialists indicated by the current request; context is always the base. */
export function routeSpecialists(objective: string): SpecialistName[] {
  const selected = new Set<SpecialistName>(['context']);
  for (const item of patterns) if (item.pattern.test(objective)) selected.add(item.specialist);
  return [...selected];
}

/** Tool access is explicit and bounded to tools named for a specialist. */
export function toolsForSpecialists(tools: AgentTool[], specialists: SpecialistName[]): AgentTool[] {
  const allowed = new Set(specialists.flatMap((name) => name === 'context' ? ['get_campaign_details'] : []));
  return tools.filter((tool) => allowed.has(tool.name));
}

/** Progress is truthful: M7 registers future specialists but does not claim later milestones exist. */
export function specialistPlan(names: SpecialistName[]): SpecialistStep[] {
  return names.map((name) => {
    const item = metadata.get(name)!;
    const plannedMilestone = 'milestone' in item ? item.milestone : undefined;
    return {
      specialist: name,
      status: name === 'context' ? 'completed' : 'unavailable',
      summary: name === 'context'
        ? `${item.label} checked the available conversation context and requirements.`
        : `${item.label} is registered but its specialist execution capability is not enabled in M7${plannedMilestone ? `; planned for ${plannedMilestone}` : ''}.`,
    };
  });
}
