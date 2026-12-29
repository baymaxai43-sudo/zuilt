import { candidateNames, containsNumber, extractNumbers, mentions } from '@zuilt/applications';

/**
 * Grounding for the assistant's chat replies (reuses the M9 grounding primitives).
 *
 * The model is told never to invent anything about the member, but nothing depends on it
 * obeying: after a reply is written, every sentence that states something about the
 * member's own background ("you led…", "your 5 years at…", "you have a degree in…") is
 * checked against what ZUILT actually has — the context, memory, briefing, tool results
 * and the member's own messages. A claim with a number or a name none of those contain is
 * removed from the stored reply and listed, so the member sees exactly what was dropped.
 * Advice, questions and statements about openings are left alone.
 */

const SECOND_PERSON_CLAIM =
  /\b(you|you['’]ve|you['’]re|your)\b[^.!?\n]*\b(experience[ds]?|worked|work(?:ed)? at|built|led|managed|developed|designed|delivered|launched|created|implemented|achieved|increased|reduced|grew|shipped|founded|certified|graduated|studied|degree|years?|background|track record|expert|proficient|skilled|mentored|owned|hold|earned|won)\b/i;

export function isClaimAboutMember(sentence: string): boolean {
  return SECOND_PERSON_CLAIM.test(sentence) && !/\?\s*$/.test(sentence.trim());
}

export interface RemovedClaim {
  text: string;
  unsupported: string[];
}

export interface ReviewedReply {
  text: string;
  removed: RemovedClaim[];
}

/** Sentences of one line, keeping list markers and markdown intact. */
function sentences(line: string): string[] {
  return line.split(/(?<=[.!?])\s+(?=[\p{Lu}"“(*\d])/u);
}

/** Remove member claims the records do not support. `pool` = everything ZUILT knows. */
export function reviewReply(reply: string, rawPool: string): ReviewedReply {
  // Record ids and timestamps are full of digits; they are never evidence for a number.
  const pool = rawPool
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ' ')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, ' ');
  const removed: RemovedClaim[] = [];
  const lines = reply.split('\n').map((line) => {
    const kept: string[] = [];
    for (const s of sentences(line)) {
      if (!isClaimAboutMember(s)) {
        kept.push(s);
        continue;
      }
      const unsupported = [
        ...extractNumbers(s).filter((n) => !containsNumber(pool, n)),
        ...candidateNames(s.replace(/^[\s>*\-\d.)]+/, '')).filter((name) => !mentions(pool, name)),
      ];
      if (unsupported.length === 0) kept.push(s);
      else removed.push({ text: s.trim().slice(0, 600), unsupported: [...new Set(unsupported)] });
    }
    return kept.join(' ');
  });
  // Drop list items / lines emptied by removals, keep paragraph breaks.
  const text = lines
    .filter((l, i) => l.trim() !== '' || (i > 0 && lines[i - 1]!.trim() !== ''))
    .filter((l) => !/^\s*([-*]|\d+[.)])\s*$/.test(l))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, removed };
}
