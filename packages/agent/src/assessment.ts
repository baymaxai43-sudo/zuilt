import type { AgentContext } from './context';
import { MAX_QUESTIONS_PER_TURN, type SaveTarget } from './model';

/**
 * Missing-information detection (spec §6.1 steps 2, 4, 5 and 6), by rules.
 *
 * These checks are deterministic: they run with or without the AI provider and are
 * shown to the user as ZUILT's own checks, never as AI output. The AI may add its own
 * questions on top (engine.ts), but it can never remove a rule's finding or save an
 * answer anywhere except the conversation's own scope.
 */

export type RequirementStatus = 'satisfied' | 'missing' | 'contradictory';

export interface Requirement {
  key: string;
  label: string;
  status: RequirementStatus;
  /** True when work that depends on it (preparing applications) cannot proceed. */
  blocking: boolean;
  detail: string;
}

export interface ClarificationOption {
  value: string;
  label: string;
}

export interface ClarificationDraft {
  key: string;
  label: string;
  question: string;
  reason: string;
  answerType: 'text' | 'choice';
  options: ClarificationOption[];
  saveTarget: SaveTarget;
  saveKind: string;
  blocking: boolean;
  generatedBy: 'rules' | 'ai';
}

export interface Assessment {
  requirements: Requirement[];
  questions: ClarificationDraft[];
  /** True when at least one blocking requirement is unmet. */
  blocked: boolean;
}

/** What the scope already knows from earlier answers (keys answered, record still present). */
export interface ScopeMemory {
  answeredKeys: ReadonlySet<string>;
}

const lower = (s: string) => s.trim().toLowerCase();

export function assessContext(ctx: AgentContext, memory: ScopeMemory): Assessment {
  const requirements: Requirement[] = [];
  const questions: ClarificationDraft[] = [];
  const answered = (key: string) => memory.answeredKeys.has(key);

  const need = (
    r: Requirement,
    q?: Omit<ClarificationDraft, 'key' | 'label' | 'blocking' | 'generatedBy'>,
  ) => {
    requirements.push(r);
    if (q && r.status !== 'satisfied') {
      questions.push({
        ...q,
        key: r.key,
        label: r.label,
        blocking: r.blocking,
        generatedBy: 'rules',
      });
    }
  };

  if (ctx.scope === 'campaign') {
    const { campaign: c, campaignFacts, identityFacts } = ctx.campaign;
    const ready = ctx.cvs.filter((cv) => cv.ready);

    // Spec §6.2: use the campaign's CV, or ask the user to choose.
    if (c.cvs.length > 0) {
      need({
        key: 'campaign_cv',
        label: 'CV for this campaign',
        status: 'satisfied',
        blocking: true,
        detail: `Primary CV: ${c.primaryCv?.title ?? c.cvs[0]!.title}`,
      });
    } else if (ready.length > 0) {
      need(
        {
          key: 'campaign_cv',
          label: 'CV for this campaign',
          status: 'missing',
          blocking: true,
          detail: 'No CV is selected for this campaign.',
        },
        {
          question:
            ready.length === 1
              ? `Should this campaign use your CV “${ready[0]!.title}”?`
              : 'Which CV should this campaign use?',
          reason: 'Applications are prepared from the campaign’s CV.',
          answerType: 'choice',
          options: ready.slice(0, 20).map((cv) => ({ value: cv.id, label: cv.title })),
          saveTarget: 'campaign_cv',
          saveKind: 'cv',
        },
      );
    } else {
      need({
        key: 'campaign_cv',
        label: 'CV for this campaign',
        status: 'missing',
        blocking: true,
        detail: 'Upload a CV in the CV Library, then select it for this campaign.',
      });
    }

    if (
      c.targetIndustry &&
      c.excludedIndustries.some((i) => lower(i) === lower(c.targetIndustry!))
    ) {
      const clarified = answered('industry_conflict');
      need(
        {
          key: 'industry_conflict',
          label: 'Target vs excluded industry',
          status: clarified ? 'satisfied' : 'contradictory',
          blocking: !clarified,
          detail: clarified
            ? 'You clarified this in the campaign context.'
            : `“${c.targetIndustry}” is both the target industry and an excluded industry.`,
        },
        {
          question: `“${c.targetIndustry}” is your target industry but also excluded. Which should ZUILT follow?`,
          reason: 'Contradictory settings would make discovery skip the jobs you want.',
          answerType: 'text',
          options: [],
          saveTarget: 'campaign_context',
          saveKind: 'constraint',
        },
      );
    }

    const salaryKnown = c.salary !== null || answered('salary_expectation');
    need(
      {
        key: 'salary_expectation',
        label: 'Salary expectation',
        status: salaryKnown ? 'satisfied' : 'missing',
        blocking: false,
        detail: c.salary
          ? `${c.salary.min ?? '?'}–${c.salary.max ?? '?'} ${c.salary.currency} per ${c.salary.period}`
          : salaryKnown
            ? 'Saved in the campaign context.'
            : 'Not set. Many application forms ask for it.',
      },
      {
        question: 'What salary are you expecting for this campaign (amount, currency and period)?',
        reason:
          'Application forms often ask for it, and it affects which roles are worth pursuing.',
        answerType: 'text',
        options: [],
        saveTarget: 'campaign_context',
        saveKind: 'preference',
      },
    );

    const remoteOnly = c.workArrangements.length === 1 && c.workArrangements[0] === 'remote';
    const locationKnown = c.targetLocation !== null || remoteOnly || answered('target_location');
    need(
      {
        key: 'target_location',
        label: 'Location',
        status: locationKnown ? 'satisfied' : 'missing',
        blocking: false,
        detail:
          c.targetLocation ??
          (remoteOnly
            ? 'Remote only'
            : locationKnown
              ? 'Saved in the campaign context.'
              : 'Not set.'),
      },
      {
        question: 'Where should opportunities be: a city, a country, or remote from anywhere?',
        reason: 'Location decides which opportunities are relevant.',
        answerType: 'text',
        options: [],
        saveTarget: 'campaign_context',
        saveKind: 'preference',
      },
    );

    const arrangementKnown = c.workArrangements.length > 0 || answered('work_arrangement');
    need(
      {
        key: 'work_arrangement',
        label: 'Work arrangement',
        status: arrangementKnown ? 'satisfied' : 'missing',
        blocking: false,
        detail: c.workArrangements.length
          ? c.workArrangements.join(', ')
          : arrangementKnown
            ? 'Saved in the campaign context.'
            : 'Not set.',
      },
      {
        question: 'Do you want remote, hybrid or on-site work for this campaign?',
        reason: 'It filters which opportunities match.',
        answerType: 'text',
        options: [],
        saveTarget: 'campaign_context',
        saveKind: 'preference',
      },
    );

    const evidenced = new Set(
      [...identityFacts, ...campaignFacts]
        .filter((f) => f.category === 'skill')
        .map((f) => lower(String(f.value.name ?? ''))),
    );
    const unevidenced = c.requiredSkills.filter((s) => !evidenced.has(lower(s)));
    if (c.requiredSkills.length > 0) {
      const ok = unevidenced.length === 0 || answered('required_skills_evidence');
      need(
        {
          key: 'required_skills_evidence',
          label: 'Required skills in your profile',
          status: ok ? 'satisfied' : 'missing',
          blocking: false,
          detail:
            unevidenced.length === 0
              ? 'Every required skill appears in your profile.'
              : ok
                ? 'You described your experience in the campaign context.'
                : `Not in your verified profile: ${unevidenced.join(', ')}.`,
        },
        {
          question: `This campaign requires ${unevidenced.join(', ')}, which your verified profile does not show. What experience do you have with ${unevidenced.length === 1 ? 'it' : 'them'}?`,
          reason: 'ZUILT will not claim skills you have not confirmed.',
          answerType: 'text',
          options: [],
          saveTarget: 'campaign_context',
          saveKind: 'note',
        },
      );
    }

    need({
      key: 'profile_evidence',
      label: 'Verified profile information',
      status: identityFacts.length + campaignFacts.length > 0 ? 'satisfied' : 'missing',
      blocking: true,
      detail:
        identityFacts.length + campaignFacts.length > 0
          ? `${identityFacts.length} profile and ${campaignFacts.length} campaign facts available.`
          : 'No verified profile information yet. Review your CV suggestions in your profile.',
    });
  } else {
    const has = (category: string) => ctx.facts.some((f) => f.category === category);
    need(
      {
        key: 'profile_name',
        label: 'Your name',
        status: has('name') ? 'satisfied' : 'missing',
        blocking: false,
        detail: has('name') ? 'In your profile.' : 'Not in your verified profile.',
      },
      {
        question: 'What name should ZUILT use on your applications?',
        reason: 'Applications need the name you want employers to see.',
        answerType: 'text',
        options: [],
        saveTarget: 'profile_fact',
        saveKind: 'name',
      },
    );
    need(
      {
        key: 'career_goal',
        label: 'What you are looking for',
        status: has('career_preference') ? 'satisfied' : 'missing',
        blocking: false,
        detail: has('career_preference') ? 'In your profile.' : 'Not described yet.',
      },
      {
        question: 'What kind of work are you looking for next?',
        reason: 'It helps ZUILT suggest campaigns and judge which opportunities fit.',
        answerType: 'text',
        options: [],
        saveTarget: 'profile_fact',
        saveKind: 'career_preference',
      },
    );
    const readyCvs = ctx.cvs.filter((cv) => cv.ready).length;
    need({
      key: 'cv_library',
      label: 'A CV',
      status: readyCvs > 0 ? 'satisfied' : 'missing',
      blocking: true,
      detail: readyCvs > 0 ? `${readyCvs} CV(s) in the library.` : 'Upload a CV in the CV Library.',
    });
    need({
      key: 'profile_skills',
      label: 'Skills',
      status: has('skill') ? 'satisfied' : 'missing',
      blocking: false,
      detail: has('skill')
        ? 'In your profile.'
        : 'No verified skills yet. Add them in your profile or review CV suggestions.',
    });
    need({
      key: 'pending_review',
      label: 'Suggestions to review',
      status: ctx.pendingSuggestions > 0 ? 'missing' : 'satisfied',
      blocking: false,
      detail:
        ctx.pendingSuggestions > 0
          ? `${ctx.pendingSuggestions} unverified suggestion(s) wait for your review in your profile. They are not used until you accept them.`
          : 'Nothing waiting for review.',
    });
  }

  return {
    requirements,
    questions,
    blocked: requirements.some((r) => r.blocking && r.status !== 'satisfied'),
  };
}

/**
 * Pick the questions to ask now: blocking first, rule questions before AI ones, one
 * per key, at most MAX_QUESTIONS_PER_TURN (spec §6.1 step 6: only necessary questions).
 */
export function selectQuestions(
  candidates: ClarificationDraft[],
  max = MAX_QUESTIONS_PER_TURN,
): ClarificationDraft[] {
  const seen = new Set<string>();
  return [...candidates]
    .map((q, i) => ({ q, i }))
    .sort(
      (a, b) =>
        Number(b.q.blocking) - Number(a.q.blocking) ||
        Number(a.q.generatedBy === 'ai') - Number(b.q.generatedBy === 'ai') ||
        a.i - b.i,
    )
    .map(({ q }) => q)
    .filter((q) => (seen.has(q.key) ? false : (seen.add(q.key), true)))
    .slice(0, max);
}
