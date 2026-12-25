import { describe, expect, it } from 'vitest';
import { AppError } from '@zuilt/errors';
import {
  acceptInvitationInput,
  createInvitationInput,
  createWorkspaceInput,
  cvStepInput,
} from './schemas';
import { fromDatabaseError, mapDbErrors, workspaceError } from './errors';
import {
  generateInvitationToken,
  hashInvitationToken,
  INVITATION_TOKEN_PATTERN,
  isWellFormedInvitationToken,
} from './tokens';

describe('invitation tokens', () => {
  it('generates 256-bit base64url tokens and stores only a 32-byte sha256', () => {
    const a = generateInvitationToken();
    const b = generateInvitationToken();
    expect(a.token).toMatch(INVITATION_TOKEN_PATTERN);
    expect(a.token).not.toBe(b.token);
    expect(a.hash).toHaveLength(32);
    expect(a.hash.equals(hashInvitationToken(a.token))).toBe(true);
    expect(a.hash.toString('hex')).not.toContain(a.token);
  });

  it('rejects malformed tokens', () => {
    expect(isWellFormedInvitationToken('short')).toBe(false);
    expect(isWellFormedInvitationToken(`${'a'.repeat(42)}=`)).toBe(false);
    expect(isWellFormedInvitationToken(123)).toBe(false);
    expect(() => hashInvitationToken('../etc/passwd')).toThrow();
  });
});

describe('input schemas', () => {
  it('normalises workspace names and enforces bounds', () => {
    expect(createWorkspaceInput.parse({ name: '  Acme   Careers ' })).toEqual({
      name: 'Acme Careers',
    });
    expect(createWorkspaceInput.safeParse({ name: '   ' }).success).toBe(false);
    expect(createWorkspaceInput.safeParse({ name: 'x'.repeat(81) }).success).toBe(false);
    expect(createWorkspaceInput.safeParse({ name: 'ok', extra: 1 }).success).toBe(false);
  });

  it('normalises invitation emails, defaults role to member and refuses owner', () => {
    expect(createInvitationInput.parse({ email: ' Ada@Example.COM ' })).toEqual({
      email: 'ada@example.com',
      role: 'member',
    });
    expect(createInvitationInput.safeParse({ email: 'nope', role: 'member' }).success).toBe(false);
    expect(createInvitationInput.safeParse({ email: 'a@b.co', role: 'owner' }).success).toBe(false);
  });

  it('accepts either a token or an invitation id', () => {
    expect(acceptInvitationInput.safeParse({ token: 'abc' }).success).toBe(true);
    expect(
      acceptInvitationInput.safeParse({ invitationId: '6f1c0c8e-1b8a-4c9e-9a51-6c1f2f0e9b11' })
        .success,
    ).toBe(true);
    expect(acceptInvitationInput.safeParse({ invitationId: 'x' }).success).toBe(false);
    expect(acceptInvitationInput.safeParse({}).success).toBe(false);
    expect(cvStepInput.safeParse({ action: 'skip' }).success).toBe(true);
    expect(cvStepInput.safeParse({ action: 'upload' }).success).toBe(false);
  });
});

describe('database error mapping', () => {
  it('maps ZA-class reasons to typed, exposed AppErrors', () => {
    const cases: Array<[string, string, string, number]> = [
      ['ZA401', 'not_authenticated', 'UNAUTHENTICATED', 401],
      ['ZA403', 'invitation_email_mismatch', 'FORBIDDEN', 403],
      ['ZA404', 'workspace_not_found', 'NOT_FOUND', 404],
      ['ZA409', 'invitation_used', 'CONFLICT', 409],
      ['ZA410', 'invitation_expired', 'CONFLICT', 409],
      ['ZA422', 'invalid_workspace_name', 'VALIDATION_ERROR', 400],
    ];
    for (const [sqlstate, reason, code, status] of cases) {
      const mapped = fromDatabaseError({ code: sqlstate, message: reason });
      expect(mapped).toBeInstanceOf(AppError);
      expect(mapped?.code).toBe(code);
      expect(mapped?.httpStatus).toBe(status);
      expect(mapped?.details).toEqual({ reason });
    }
  });

  it('does not expose unknown ZA reasons and ignores other errors', () => {
    const unknown = fromDatabaseError({ code: 'ZA999', message: 'secret internals' });
    expect(unknown?.code).toBe('INTERNAL_ERROR');
    expect(unknown?.publicMessage).not.toContain('secret');
    expect(fromDatabaseError({ code: '23505', message: 'dup' })).toBeNull();
    expect(fromDatabaseError('boom')).toBeNull();
  });

  it('mapDbErrors rethrows translated errors', async () => {
    await expect(
      mapDbErrors(Promise.reject({ code: 'ZA409', message: 'already_member' })),
    ).rejects.toMatchObject({ code: 'CONFLICT', details: { reason: 'already_member' } });
    const plain = new Error('x');
    await expect(mapDbErrors(Promise.reject(plain))).rejects.toBe(plain);
    expect(workspaceError('forbidden').httpStatus).toBe(403);
  });
});
