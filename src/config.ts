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
