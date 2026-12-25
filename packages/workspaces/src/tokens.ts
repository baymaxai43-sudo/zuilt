import { createHash, randomBytes } from 'node:crypto';

/**
 * Invitation tokens.
 *
 * - 32 random bytes, base64url without padding (43 chars, 256 bits of entropy).
 * - Only sha256(token) is stored (`workspace_invitations.token_hash`, 32 bytes), so a
 *   database leak does not reveal usable links. The plaintext token is returned once,
 *   to the inviter, and travels only in the invitation link.
 */

export const INVITATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface GeneratedInvitationToken {
  token: string;
  hash: Buffer;
}

export function generateInvitationToken(): GeneratedInvitationToken {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashInvitationToken(token) };
}

export function isWellFormedInvitationToken(token: unknown): token is string {
  return typeof token === 'string' && INVITATION_TOKEN_PATTERN.test(token);
}

/** sha256 of the token. Throws for a malformed token; check with isWellFormedInvitationToken. */
export function hashInvitationToken(token: string): Buffer {
  if (!isWellFormedInvitationToken(token)) throw new Error('Malformed invitation token');
  return createHash('sha256').update(token, 'utf8').digest();
}
