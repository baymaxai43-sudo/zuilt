import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Encryption of OAuth secrets at rest (spec §12 "secure credential storage"): AES-256-GCM with
 * a 32-byte key (ENCRYPTION_KEY), a fresh 96-bit IV per value and a 128-bit tag. The
 * associated data binds a ciphertext to where it belongs (provider, workspace, member), so a
 * ciphertext copied to another member's row does not decrypt. Format (ASCII, safe in a text
 * column): `v1.<iv>.<ciphertext>.<tag>`, each part base64url.
 */

export const CIPHER_VERSION = 1;
const PREFIX = `v${CIPHER_VERSION}`;

export class TokenDecryptError extends Error {
  constructor() {
    super('The stored credential could not be decrypted.');
    this.name = 'TokenDecryptError';
  }
}

export class TokenCipher {
  readonly #key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('TokenCipher needs a 32-byte key');
    this.#key = Buffer.from(key);
  }

  get version(): number {
    return CIPHER_VERSION;
  }

  encrypt(plaintext: string, associatedData: string): string {
    if (plaintext.length === 0) throw new Error('Nothing to encrypt');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    cipher.setAAD(Buffer.from(associatedData, 'utf8'));
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [PREFIX, iv, ct, tag]
      .map((p) => (typeof p === 'string' ? p : p.toString('base64url')))
      .join('.');
  }

  decrypt(value: string, associatedData: string): string {
    const parts = value.split('.');
    if (parts.length !== 4 || parts[0] !== PREFIX) throw new TokenDecryptError();
    try {
      const [iv, ct, tag] = parts.slice(1).map((p) => Buffer.from(p, 'base64url'));
      if (iv!.length !== 12 || tag!.length !== 16) throw new TokenDecryptError();
      const decipher = createDecipheriv('aes-256-gcm', this.#key, iv!);
      decipher.setAAD(Buffer.from(associatedData, 'utf8'));
      decipher.setAuthTag(tag!);
      return Buffer.concat([decipher.update(ct!), decipher.final()]).toString('utf8');
    } catch {
      throw new TokenDecryptError();
    }
  }
}

/** Associated data for a member's refresh token. */
export const refreshTokenAad = (provider: string, workspaceId: string, userId: string) =>
  `zuilt:${provider}:refresh:${workspaceId}:${userId}`;

/** Associated data for a pending OAuth handshake's PKCE verifier. */
export const verifierAad = (provider: string, stateSha256: string) =>
  `zuilt:${provider}:pkce:${stateSha256}`;
