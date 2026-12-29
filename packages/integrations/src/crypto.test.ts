import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { refreshTokenAad, TokenCipher, TokenDecryptError, verifierAad } from './crypto';

describe('TokenCipher (AES-256-GCM)', () => {
  const key = randomBytes(32);
  const cipher = new TokenCipher(key);
  const aad = refreshTokenAad('gmail', 'ws-1', 'user-1');

  it('round-trips and never contains the plaintext', () => {
    const secret = '1//0refresh-token-value-not-real';
    const enc = cipher.encrypt(secret, aad);
    expect(enc).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(enc).not.toContain(secret);
    expect(cipher.decrypt(enc, aad)).toBe(secret);
  });

  it('uses a fresh IV for every value', () => {
    expect(cipher.encrypt('same', aad)).not.toBe(cipher.encrypt('same', aad));
  });

  it('refuses a ciphertext bound to another member, workspace or purpose', () => {
    const enc = cipher.encrypt('secret', aad);
    expect(() => cipher.decrypt(enc, refreshTokenAad('gmail', 'ws-1', 'user-2'))).toThrow(
      TokenDecryptError,
    );
    expect(() => cipher.decrypt(enc, refreshTokenAad('gmail', 'ws-2', 'user-1'))).toThrow(
      TokenDecryptError,
    );
    expect(() => cipher.decrypt(enc, verifierAad('gmail', 'abc'))).toThrow(TokenDecryptError);
  });

  it('detects tampering and a different key', () => {
    const enc = cipher.encrypt('secret', aad);
    const parts = enc.split('.');
    const ct = Buffer.from(parts[2]!, 'base64url');
    ct[0] = ct[0]! ^ 1;
    const tampered = [parts[0], parts[1], ct.toString('base64url'), parts[3]].join('.');
    expect(() => cipher.decrypt(tampered, aad)).toThrow(TokenDecryptError);
    expect(() => new TokenCipher(randomBytes(32)).decrypt(enc, aad)).toThrow(TokenDecryptError);
    expect(() => cipher.decrypt('v2.a.b.c', aad)).toThrow(TokenDecryptError);
    expect(() => cipher.decrypt('garbage', aad)).toThrow(TokenDecryptError);
  });

  it('requires a 32-byte key', () => {
    expect(() => new TokenCipher(randomBytes(16))).toThrow();
  });
});
