/**
 * Sealed state: AES-256-GCM over a JSON payload, bound to one purpose.
 *
 * Pending sign-in state and authorization codes travel through cookies and
 * redirects. The authorization code carries the user's OneBill session, so it
 * must be encrypted, not just signed: a signature proves who wrote a value,
 * but anyone who sees the redirect can still read it. The purpose is bound as
 * additional authenticated data, so a pending-state token cannot be presented
 * as a code, and the reverse.
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export const SEALED_PURPOSES = {
  pendingAuthorization: 'onebill-mcp/pending-authorization',
  authorizationCode: 'onebill-mcp/authorization-code',
  writeConfirmation: 'onebill-mcp/write-confirmation',
} as const;

export type SealedPurpose = (typeof SEALED_PURPOSES)[keyof typeof SEALED_PURPOSES];

/** Domain separation for the key derived from the session secret. */
const KEY_INFO = 'onebill-mcp/sealed-state/v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class SealedCode {
  private readonly key: Buffer;

  constructor(
    sessionSecret: string,
    private readonly now: () => number = Date.now,
  ) {
    this.key = Buffer.from(hkdfSync('sha256', Buffer.from(sessionSecret, 'utf8'), Buffer.alloc(0), KEY_INFO, 32));
  }

  /** Encrypt a payload. It must carry `expiresAt` (epoch ms); unseal refuses it after that. */
  seal<T extends { expiresAt: number }>(purpose: SealedPurpose, payload: T): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(purpose, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  }

  /**
   * The decoded payload, or undefined when the value is malformed, tampered with,
   * sealed for another purpose or under another secret, or past its expiry. The
   * caller still checks the payload's shape before trusting it.
   */
  unseal(purpose: SealedPurpose, sealed: string): unknown {
    try {
      const bytes = Buffer.from(sealed, 'base64url');
      if (bytes.length <= IV_BYTES + TAG_BYTES) return undefined;
      const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, IV_BYTES));
      decipher.setAAD(Buffer.from(purpose, 'utf8'));
      decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      const plaintext = Buffer.concat([
        decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)),
        decipher.final(),
      ]);
      const payload: unknown = JSON.parse(plaintext.toString('utf8'));
      if (!hasExpiry(payload) || payload.expiresAt <= this.now()) return undefined;
      return payload;
    } catch {
      return undefined;
    }
  }
}

function hasExpiry(value: unknown): value is { expiresAt: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'expiresAt' in value &&
    typeof value.expiresAt === 'number'
  );
}
