import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SealedCode, type SealedPurpose } from '../auth/sealed-code.js';
import type { CodeStoreLike } from '../auth/stores.js';
import { RefusalError } from '../types.js';

// SealedCode binds the purpose as authenticated data. This purpose is deliberately
// distinct from both authorization purposes; the shared purpose union currently
// describes only those two callers.
const WRITE_CONFIRMATION_PURPOSE = 'onebill-mcp/write-confirmation' as SealedPurpose;
export const CONFIRMATION_TTL_MS = 10 * 60 * 1000;

export interface ConfirmationService {
  issue(actor: string, request: unknown): { token: string; expiresAt: number };
  /** Verify the exact request and atomically consume the token before any write. */
  claim(actor: string, token: string, request: unknown): Promise<string>;
}

export interface ConfirmationServiceOptions {
  sealed: SealedCode;
  codes: CodeStoreLike;
  now?: () => number;
}

interface ConfirmationPayload {
  id: string;
  actor: string;
  digest: string;
  expiresAt: number;
}

/** Canonical JSON preserves array order and sorts object keys recursively. */
export function digestRequest(request: unknown): string {
  const json = JSON.stringify(request, (_key, value: unknown) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Non-finite numbers are not valid confirmation arguments');
    if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
      throw new Error('Confirmation arguments must be JSON');
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) throw new Error('Confirmation arguments must be JSON');
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    }
    return value;
  });
  if (json === undefined) throw new Error('Confirmation arguments must be JSON');
  return createHash('sha256').update(json).digest('hex');
}

function isPayload(value: unknown): value is ConfirmationPayload {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<ConfirmationPayload>;
  return typeof p.id === 'string' && /^[a-f0-9]{32}$/.test(p.id) &&
    typeof p.actor === 'string' && p.actor.length > 0 &&
    typeof p.digest === 'string' && /^[a-f0-9]{64}$/.test(p.digest) &&
    typeof p.expiresAt === 'number' && Number.isFinite(p.expiresAt);
}

/**
 * Hosted instances must share both the sealing secret and a durable atomic code
 * store. An in-memory store is suitable only for a single stdio process.
 * The request must include the operation, all arguments, reason and the account
 * check facts observed immediately before issue or claim. Never put a body in
 * the sealed payload: only its digest is stored there.
 */
export function createConfirmationService({ sealed, codes, now = Date.now }: ConfirmationServiceOptions): ConfirmationService {
  return {
    issue(actor, request) {
      if (!actor) throw new Error('A signed-in user is required');
      const expiresAt = now() + CONFIRMATION_TTL_MS;
      const payload: ConfirmationPayload = {
        id: randomBytes(16).toString('hex'), actor, digest: digestRequest(request), expiresAt,
      };
      return { token: sealed.seal(WRITE_CONFIRMATION_PURPOSE, payload), expiresAt };
    },
    async claim(actor, token, request) {
      if (!actor || !token) throw new Error('A valid confirmation is required');
      const payload = sealed.unseal(WRITE_CONFIRMATION_PURPOSE, token);
      if (!isPayload(payload) || payload.expiresAt <= now() || payload.actor !== actor) {
        throw new RefusalError('confirmation_expired', 'Confirmation is invalid or expired; preview again');
      }
      const digest = digestRequest(request);
      if (!timingSafeEqual(Buffer.from(payload.digest, 'hex'), Buffer.from(digest, 'hex'))) {
        throw new RefusalError('confirmation_mismatch', 'Confirmation does not match this request; preview again');
      }
      // Store errors deliberately propagate. The caller must not execute a write
      // unless this atomic claim succeeds.
      if (!await codes.claim(`write_${payload.id}`, { familyId: `write_${payload.id}`, expiresAt: payload.expiresAt })) {
        throw new RefusalError('confirmation_already_used', 'Confirmation was already used; preview again');
      }
      return payload.id;
    },
  };
}
