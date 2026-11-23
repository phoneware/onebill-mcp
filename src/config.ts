/**
 * Environment plumbing.
 *
 * The tenant credential (host, client id/secret, tenant identifier) is the
 * operator's, held server-side. A *user* credential is never read from the
 * environment in the hosted deployment: it arrives once through the login page
 * and is exchanged immediately for a OneBill bearer.
 */

import type { OneBillConfig } from './types.js';

export function readTenantConfig(env: NodeJS.ProcessEnv = process.env): OneBillConfig {
  const host = env.ONEBILL_HOST;
  const clientId = env.ONEBILL_CLIENT_ID;
  const clientSecret = env.ONEBILL_CLIENT_SECRET;

  const missing = [
    ['ONEBILL_HOST', host],
    ['ONEBILL_CLIENT_ID', clientId],
    ['ONEBILL_CLIENT_SECRET', clientSecret],
  ]
    .filter(([, v]) => !v)
    .map(([k]) => k);

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment: ${missing.join(', ')}. ` +
        'These are the OneBill *tenant* credentials and belong in Secret Manager, never in a client config.',
    );
  }

  return {
    host: host as string,
    clientId: clientId as string,
    clientSecret: clientSecret as string,
    tenantId: env.ONEBILL_TENANT_ID || (clientId as string),
    proxyAccountNumber: env.ONEBILL_PROXY_ACCOUNT || undefined,
  };
}

/** Base URL this server is reachable at, used for OAuth metadata. */
export function readBaseUrl(env: NodeJS.ProcessEnv = process.env): URL {
  const raw = env.MCP_BASE_URL ?? `http://localhost:${env.PORT ?? '8080'}`;
  return new URL(raw);
}

// ---------------------------------------------------------------------------
// Sealing secret
// ---------------------------------------------------------------------------

/** Minimum MCP_SESSION_SECRET length, in bytes. The seal key is derived from it. */
export const MIN_SESSION_SECRET_BYTES = 32;

/**
 * Placeholder values refused even when long enough. Each one was copied from an
 * example, a test, or a template, so a server sealed with it protects nothing.
 */
const KNOWN_DEFAULT_SESSION_SECRETS: Record<string, true> = {
  changeme: true,
  'change-me': true,
  'replace-me': true,
  'replace-with-openssl-rand-hex-32': true,
  secret: true,
  password: true,
  default: true,
  development: true,
  example: true,
  placeholder: true,
  'mcp-session-secret': true,
  'onebill-session-secret': true,
  'onebill-mcp-session-secret': true,
  'test-secret-at-least-16-chars': true,
  'test-session-secret-at-least-32-chars-long': true,
};

/**
 * Returns the secret when it can seal state safely, otherwise throws. Startup
 * depends on this: there is no ephemeral fallback key, because a key that
 * changes per instance breaks logins across instances.
 */
export function assertSessionSecret(secret: string | undefined): string {
  if (!secret) {
    throw new Error(
      'MCP_SESSION_SECRET is required. Generate one with `openssl rand -hex 32` and store it in Secret Manager.',
    );
  }
  if (Buffer.byteLength(secret, 'utf8') < MIN_SESSION_SECRET_BYTES) {
    throw new Error(`MCP_SESSION_SECRET must be at least ${MIN_SESSION_SECRET_BYTES} bytes.`);
  }
  if (Object.hasOwn(KNOWN_DEFAULT_SESSION_SECRETS, secret.trim().toLowerCase())) {
    throw new Error('MCP_SESSION_SECRET is a known placeholder value. Replace it with a random secret.');
  }
  if (new Set(secret).size < 8) {
    throw new Error('MCP_SESSION_SECRET is not random enough. Generate it with `openssl rand -hex 32`.');
  }
  return secret;
}

/** MCP_SESSION_SECRET from the environment, validated. */
export function readSessionSecret(env: NodeJS.ProcessEnv = process.env): string {
  return assertSessionSecret(env.MCP_SESSION_SECRET);
}

// ---------------------------------------------------------------------------
// Refresh token lifetime
// ---------------------------------------------------------------------------

export const DEFAULT_REFRESH_IDLE_TTL_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A refresh token expires this long after its last successful use. */
export const DEFAULT_REFRESH_IDLE_TTL_MS = DEFAULT_REFRESH_IDLE_TTL_DAYS * DAY_MS;

/**
 * REFRESH_TOKEN_IDLE_TTL_DAYS: a positive whole number of days. Unset means the
 * default. Any other value fails startup rather than silently changing the lifetime.
 */
export function readRefreshIdleTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.REFRESH_TOKEN_IDLE_TTL_DAYS;
  if (raw === undefined) return DEFAULT_REFRESH_IDLE_TTL_MS;
  const days = /^[1-9][0-9]*$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(days * DAY_MS)) {
    throw new Error('REFRESH_TOKEN_IDLE_TTL_DAYS must be a positive whole number of days.');
  }
  return days * DAY_MS;
}
