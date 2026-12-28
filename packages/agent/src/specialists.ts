import type { AgentTool } from './tools';

/**
 * Specialist registry and task router (spec §10, M7).
 *
 * The central assistant is the only agent the user talks to. For each request it
 * selects the specialists the task needs (never all of them), records the plan
 * (private.record_agent_execution) and the worker runs the runnable specialists in the
 * background, each as its own queued job, so one failing specialist never stops the
 * others. Specialists are internal capabilities: their structured results appear in
 * Activity, their internal reasoning never does.
 *
 * `runnable` must match private.agent_specialist_runnable (latest definition in the M8
 * migration): the database decides what is queued, so a client can never queue an
 * unavailable specialist or pretend one ran.
 */

export type SpecialistPermission = 'read' | 'draft_only';

export interface SpecialistDefinition {
  name: SpecialistName;
  label: string;
  responsibility: string;
  inputs: string;
  outputs: string;
  permission: SpecialistPermission;
  /** Central-assistant tools this specialist contributes (tool access is explicit). */
  toolAccess: readonly string[];
  failureHandling: string;
  contextBoundary: string;
  /** True when this version can run it in the background. */
  runnable: boolean;
  /** Milestone that delivers the capability. */
  milestone: 'M7' | 'M8' | 'M9' | 'M10';
}

export const SPECIALIST_NAMES = [
  'context',
  'discovery',
  'research',
  'portfolio',
  'cv_intelligence',
  'matching',
  'application',
  'communication',
  'follow_up',
] as const;

export type SpecialistName = (typeof SPECIALIST_NAMES)[number];

const ISOLATED =
  'Runs as its own background job; on error it is retried with backoff, then marked failed without affecting other specialists.';

export const SPECIALISTS: readonly SpecialistDefinition[] = [
  {
    name: 'context',
    label: 'Context',
    responsibility: 'Retrieves and evaluates the context the request depends on.',
    inputs: 'The conversation scope (workspace or one campaign) read as the requesting member.',
    outputs: 'Which requirements are satisfied, missing or contradictory.',
    permission: 'read',
    toolAccess: ['get_campaign_details'],
    failureHandling: ISOLATED,
    contextBoundary: 'The conversation scope only: one campaign, or the workspace profile.',
    runnable: true,
    milestone: 'M7',
  },
  {
    name: 'discovery',
    label: 'Discovery',
    responsibility: 'Finds and validates real opportunities.',
    inputs: 'The campaign target, preferences, skills and excluded companies.',
    outputs:
      'Source-attributed, deduplicated opportunities with a match estimate; invalid listings set aside with a reason.',
    permission: 'read',
    toolAccess: [],
    failureHandling: ISOLATED,
    contextBoundary: 'One campaign.',
    runnable: true,
    milestone: 'M8',
  },
  {
    name: 'research',
    label: 'Research',
    responsibility: 'Investigates companies and clients.',
    inputs: 'The companies behind the campaign’s opportunities and its target companies.',
    outputs: 'Source-attributed, unverified research notes per company.',
    permission: 'read',
    toolAccess: [],
    failureHandling: ISOLATED,
    contextBoundary: 'One campaign.',
    runnable: true,
    milestone: 'M8',
  },
  {
    name: 'portfolio',
    label: 'Portfolio',
    responsibility: 'Reviews the professional portfolio information on file.',
    inputs:
      'Portfolio sources and projects; in a campaign only sources an owner or admin authorised for reuse.',
    outputs: 'Source status and confirmed or pending projects.',
    permission: 'read',
    toolAccess: [],
    failureHandling: ISOLATED,
    contextBoundary: 'Workspace profile, or the reuse-authorised projects of one campaign.',
    runnable: true,
    milestone: 'M7',
  },
  {
    name: 'cv_intelligence',
    label: 'CV intelligence',
    responsibility: 'Analyses the CVs and the professional evidence extracted from them.',
    inputs: 'The CV library, or the CVs selected for one campaign, and CV-sourced facts.',
    outputs: 'Readiness of each CV, extraction state and facts awaiting review.',
    permission: 'read',
    toolAccess: [],
    failureHandling: ISOLATED,
    contextBoundary: 'Workspace CV library, or the CVs selected for one campaign.',
    runnable: true,
    milestone: 'M7',
  },
  {
    name: 'matching',
    label: 'Matching',
    responsibility: 'Evaluates opportunity suitability against a campaign and CV.',
    inputs: 'The campaign’s stored opportunities plus its targets, CVs and confirmed facts.',
    outputs:
      'A rule-based estimate per opportunity: why it fits, satisfied and missing requirements, weaknesses.',
    permission: 'read',
    toolAccess: [],
    failureHandling: ISOLATED,
    contextBoundary: 'One campaign.',
    runnable: true,
    milestone: 'M8',
  },
  {
    name: 'application',
    label: 'Application',
    responsibility: 'Prepares grounded application materials.',
    inputs: 'A validated opportunity plus the selected CV.',
    outputs:
      'Draft applications for shortlisted openings with grounded CV tailoring and cover letters; submitting requires approval or the campaign’s Autopilot.',
    permission: 'draft_only',
    toolAccess: [],
    failureHandling: ISOLATED,
    contextBoundary: 'One campaign.',
    runnable: true,
    milestone: 'M9',
  },
  {
    name: 'communication',
    label: 'Communication',
    responsibility: 'Drafts professional emails and messages.',
    inputs: 'The user’s objective plus verified identity context.',
    outputs:
      'Grounded outreach message drafts for applications being prepared; sending requires approval or the campaign’s Autopilot.',
    permission: 'draft_only',
    toolAccess: [],
    failureHandling: ISOLATED,
    contextBoundary: 'One campaign.',
    runnable: true,
    milestone: 'M9',
  },
  {
    name: 'follow_up',
    label: 'Follow-up',
    responsibility: 'Tracks and prepares follow-ups.',
    inputs: 'Application and communication history.',
    outputs: 'Suggested follow-up drafts.',
    permission: 'draft_only',
    toolAccess: [],
    failureHandling: ISOLATED,
    contextBoundary: 'One campaign.',
    runnable: false,
    milestone: 'M10',
  },
];

const BY_NAME = new Map<SpecialistName, SpecialistDefinition>(SPECIALISTS.map((s) => [s.name, s]));

export function getSpecialist(name: SpecialistName): SpecialistDefinition {
  return BY_NAME.get(name)!;
}

export const isSpecialistName = (value: unknown): value is SpecialistName =>
  typeof value === 'string' && (SPECIALIST_NAMES as readonly string[]).includes(value);

export const specialistLabel = (name: string): string =>
  isSpecialistName(name) ? getSpecialist(name).label : 'Specialist';

/** Request cues per specialist. Word-bounded so "fit" does not fire on "benefits". */
const CUES: ReadonlyArray<{ specialist: SpecialistName; pattern: RegExp }> = [
  {
    specialist: 'discovery',
    pattern:
      /\b(find|search|discover|look(?:ing)? for|jobs?|openings?|roles? (?:at|in|for)|opportunit(?:y|ies)|vacanc(?:y|ies)|listings?|hiring)\b/i,
  },
  {
    specialist: 'research',
    pattern: /\b(research|investigate|about the company|company culture|employer|client)\b/i,
  },
  {
    specialist: 'portfolio',
    pattern: /\b(portfolio|projects?|github|case stud(?:y|ies)|personal site|website)\b/i,
  },
  {
    specialist: 'cv_intelligence',
    pattern: /\b(cv|cvs|curriculum vitae|resumes?|résumés?)\b/i,
  },
  {
    specialist: 'matching',
    pattern: /\b(match(?:es|ing)?|suitable|fit|compare|qualif(?:y|ied)|requirements)\b/i,
  },
  {
    specialist: 'application',
    pattern: /\b(apply|applying|applications?|cover letters?)\b/i,
  },
  {
    specialist: 'communication',
    pattern: /\b(emails?|outreach|reach out|write to|message (?:the|a|to)|linkedin message)\b/i,
  },
  {
    specialist: 'follow_up',
    pattern: /\b(follow[- ]?ups?|remind(?:er)?|chase|check in with)\b/i,
  },
];

/**
 * Select the specialists the request needs. Context is always the base step; the rest
 * only when the request asks for their work. Order follows the registry so plans read
 * the same way every time.
 */
export function routeSpecialists(objective: string): SpecialistName[] {
  const selected = new Set<SpecialistName>(['context']);
  for (const cue of CUES) if (cue.pattern.test(objective)) selected.add(cue.specialist);
  // Matching or applying needs opportunities first.
  if (selected.has('matching') || selected.has('application')) {
    if (/\b(jobs?|roles?|opportunit(?:y|ies)|openings?|vacanc(?:y|ies))\b/i.test(objective)) {
      selected.add('discovery');
    }
  }
  return SPECIALIST_NAMES.filter((name) => selected.has(name));
}

/** Tools the central assistant may call for these specialists (explicit, bounded). */
export function toolsForSpecialists(
  tools: AgentTool[],
  specialists: readonly SpecialistName[],
): AgentTool[] {
  const allowed = new Set(specialists.flatMap((name) => getSpecialist(name).toolAccess));
  return tools.filter((tool) => allowed.has(tool.name));
}

export type StepStatus =
  'queued' | 'running' | 'completed' | 'unavailable' | 'failed' | 'cancelled';

export interface PlannedStep {
  specialist: SpecialistName;
  status: Extract<StepStatus, 'queued' | 'unavailable'>;
}

/** The plan as recorded: runnable specialists are queued, later-milestone ones unavailable. */
export function specialistPlan(names: readonly SpecialistName[]): PlannedStep[] {
  return names.map((specialist) => ({
    specialist,
    status: getSpecialist(specialist).runnable ? 'queued' : 'unavailable',
  }));
}
