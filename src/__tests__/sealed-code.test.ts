import { describe, expect, it } from 'vitest';
import { SealedCode, SEALED_PURPOSES } from '../auth/sealed-code.js';

const SECRET = 'onebill-test-session-secret-0123456789abcdef';
const OTHER_SECRET = 'a-different-test-secret-for-the-other-party-01';

function flipLastByte(sealed: string): string {
  const bytes = Buffer.from(sealed, 'base64url');
  bytes[bytes.length - 1] ^= 0x01;
  return bytes.toString('base64url');
}

describe('SealedCode', () => {
  it('round-trips a payload for the purpose it was sealed for', () => {
    const sealer = new SealedCode(SECRET, () => 1_000);
    const sealed = sealer.seal(SEALED_PURPOSES.authorizationCode, { hello: 'world', expiresAt: 2_000 });
    expect(sealer.unseal(SEALED_PURPOSES.authorizationCode, sealed)).toEqual({ hello: 'world', expiresAt: 2_000 });
  });

  it('leaves no readable trace of the payload, so an authorization code cannot leak the OneBill session', () => {
    const sealer = new SealedCode(SECRET, () => 1_000);
    const sealed = sealer.seal(SEALED_PURPOSES.authorizationCode, {
      session: { accessToken: 'ob-access-secret-value', username: 'csr.user' },
      expiresAt: 2_000,
    });
    expect(sealed).not.toContain('ob-access-secret-value');
    expect(Buffer.from(sealed, 'base64url').toString('utf8')).not.toContain('ob-access-secret-value');
  });

  it('refuses a value whose ciphertext was altered', () => {
    const sealer = new SealedCode(SECRET, () => 1_000);
    const sealed = sealer.seal(SEALED_PURPOSES.authorizationCode, { role: 'user', expiresAt: 2_000 });
    expect(sealer.unseal(SEALED_PURPOSES.authorizationCode, flipLastByte(sealed))).toBeUndefined();
  });

  it('refuses a value presented for a different purpose', () => {
    const sealer = new SealedCode(SECRET, () => 1_000);
    const pending = sealer.seal(SEALED_PURPOSES.pendingAuthorization, { expiresAt: 2_000 });
    expect(sealer.unseal(SEALED_PURPOSES.authorizationCode, pending)).toBeUndefined();
    const code = sealer.seal(SEALED_PURPOSES.authorizationCode, { expiresAt: 2_000 });
    expect(sealer.unseal(SEALED_PURPOSES.pendingAuthorization, code)).toBeUndefined();
  });

  it('refuses a value sealed under another secret', () => {
    const sealed = new SealedCode(SECRET, () => 1_000).seal(SEALED_PURPOSES.authorizationCode, { expiresAt: 2_000 });
    expect(new SealedCode(OTHER_SECRET, () => 1_000).unseal(SEALED_PURPOSES.authorizationCode, sealed)).toBeUndefined();
  });

  it('refuses a value once its expiry has passed', () => {
    let now = 1_000;
    const sealer = new SealedCode(SECRET, () => now);
    const sealed = sealer.seal(SEALED_PURPOSES.authorizationCode, { expiresAt: 2_000 });
    now = 2_000;
    expect(sealer.unseal(SEALED_PURPOSES.authorizationCode, sealed)).toBeUndefined();
  });

  it('refuses malformed input without throwing', () => {
    const sealer = new SealedCode(SECRET, () => 1_000);
    expect(sealer.unseal(SEALED_PURPOSES.authorizationCode, 'not-a-token')).toBeUndefined();
    expect(sealer.unseal(SEALED_PURPOSES.authorizationCode, '')).toBeUndefined();
  });

  it('seals the same payload differently each time, so equal codes cannot be matched', () => {
    const sealer = new SealedCode(SECRET, () => 1_000);
    const payload = { expiresAt: 2_000 };
    expect(sealer.seal(SEALED_PURPOSES.authorizationCode, payload)).not.toBe(
      sealer.seal(SEALED_PURPOSES.authorizationCode, payload),
    );
  });
});
