import { InvalidMessageError } from './mime';

/**
 * Turns an approved action into the email ZUILT sends: exactly the approved draft text. Only
 * the subject line and, for an emailed application, the joining heading are added by ZUILT,
 * both deterministic from the opening.
 */

export interface ApprovedDocument {
  id: string;
  kind: string;
  body: string;
  content: { format?: string; subject?: string | null } | null;
}

export interface ComposeInput {
  actionType: 'send_email' | 'send_followup' | 'submit_application' | string;
  opportunityTitle: string | null;
  company: string | null;
  documents: ApprovedDocument[];
}

export interface ComposedEmail {
  subject: string;
  text: string;
}

/**
 * Added by ZUILT under every outreach email (phase 4 guardrail). It is not part of the
 * approved draft, so it can never be edited or left out.
 */
export const OPT_OUT_LINE =
  'If you would rather not hear from me again, just reply "no thanks" and I won’t email you again.';

const role = (i: ComposeInput) =>
  `${i.opportunityTitle?.trim() || 'the role'}${i.company?.trim() ? ` at ${i.company.trim()}` : ''}`;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A draft that starts with "Subject: …" carries its own subject (as the user approved it). */
export function splitSubject(body: string): { subject: string | null; text: string } {
  const match = /^\s*Subject:[ \t]*(.*)\r?\n/i.exec(body);
  if (!match) return { subject: null, text: body.trim() };
  const subject = match[1]!.trim();
  return { subject: subject || null, text: body.slice(match[0].length).trim() };
}

export function composeApprovalEmail(input: ComposeInput): ComposedEmail {
  const byKind = new Map(input.documents.map((d) => [d.kind, d]));
  if (input.actionType === 'send_email' || input.actionType === 'send_followup') {
    const doc = byKind.get(
      input.actionType === 'send_email' ? 'outreach_message' : 'follow_up_message',
    );
    if (!doc) throw new InvalidMessageError('The approved draft is missing');
    const { subject, text } = splitSubject(doc.body);
    const structured =
      doc.content?.format === 'structured' ? doc.content.subject?.trim() || null : null;
    const fallback =
      input.actionType === 'send_email'
        ? role(input)
        : `Following up on my application: ${role(input)}`;
    const body =
      input.actionType === 'send_email' && !text.includes(OPT_OUT_LINE)
        ? `${text}\n\n--\n${OPT_OUT_LINE}`
        : text;
    return { subject: clip(subject ?? structured ?? fallback, 200), text: body };
  }
  if (input.actionType === 'submit_application') {
    const letter = byKind.get('cover_letter');
    const answers = byKind.get('answers');
    if (!letter && !answers) throw new InvalidMessageError('The approved application is missing');
    const parts = [
      letter?.body.trim(),
      answers ? `Application answers\n\n${answers.body.trim()}` : null,
    ].filter((p): p is string => Boolean(p));
    return { subject: clip(`Application: ${role(input)}`, 200), text: parts.join('\n\n') };
  }
  throw new InvalidMessageError('ZUILT cannot send this kind of action');
}
