/**
 * RFC 5322 message builder for Gmail's `raw` field: plain text, UTF-8, base64 body, no
 * attachments. Header values are checked for CR/LF so nothing the user typed (or a draft
 * contains) can inject headers or recipients.
 */

export class InvalidMessageError extends Error {
  readonly reason = 'invalid_message';
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMessageError';
  }
}

/** Mirrors private.is_email_address in SQL. Bare addresses only (no display names). */
export const EMAIL_ADDRESS = /^[^@\s<>"(),;:]+@[^@\s<>"(),;:]+\.[^@\s<>"(),;:]+$/;

export function isEmailAddress(value: string): boolean {
  return value.length <= 320 && EMAIL_ADDRESS.test(value);
}

const MESSAGE_ID = /^<[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+>$/;

function assertHeaderSafe(name: string, value: string) {
  if (/[\r\n\0]/.test(value)) throw new InvalidMessageError(`${name} contains a line break`);
}

/** RFC 2047 encoded words (UTF-8, base64), each at most 75 characters, never splitting a character. */
export function encodeHeaderWords(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value) && value.length <= 900) return value;
  const words: string[] = [];
  let chunk = '';
  for (const ch of value) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

export interface MessageInput {
  to: string;
  subject: string;
  text: string;
  messageId: string;
  inReplyTo?: string | null;
  date?: Date;
}

export function buildMimeMessage(input: MessageInput): string {
  const to = input.to.trim();
  if (!isEmailAddress(to)) throw new InvalidMessageError('The recipient is not an email address');
  const subject = input.subject.replace(/\s+/g, ' ').trim();
  if (!subject) throw new InvalidMessageError('The subject is empty');
  assertHeaderSafe('Subject', input.subject.replace(/\r?\n/g, ' '));
  if (!MESSAGE_ID.test(input.messageId)) throw new InvalidMessageError('Invalid Message-ID');
  const reply = input.inReplyTo && MESSAGE_ID.test(input.inReplyTo) ? input.inReplyTo : null;
  const text = input.text.replace(/\r\n?/g, '\n').trim();
  if (!text) throw new InvalidMessageError('The email has no text');
  const body = Buffer.from(text.replace(/\n/g, '\r\n') + '\r\n', 'utf8')
    .toString('base64')
    .replace(/.{1,76}/g, (line) => `${line}\r\n`);
  const headers = [
    `To: ${to}`,
    `Subject: ${encodeHeaderWords(subject)}`,
    `Date: ${(input.date ?? new Date()).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${input.messageId}`,
    ...(reply ? [`In-Reply-To: ${reply}`, `References: ${reply}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
  ];
  for (const h of headers) assertHeaderSafe('header', h.replace(/\r\n /g, ' '));
  return `${headers.join('\r\n')}\r\n\r\n${body}`;
}

/** The base64url form Gmail's users.messages.send expects in `raw`. */
export function toGmailRaw(message: string): string {
  return Buffer.from(message, 'utf8').toString('base64url');
}
