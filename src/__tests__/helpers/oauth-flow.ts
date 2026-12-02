/**
 * Shared test support for the OAuth provider.
 *
 * Authorization codes are obtained through the provider's real authorize and login
 * steps, not forged, so the tests exercise the same path a browser takes. OneBill is
 * a stand-in whose outcome the test switches. Firestore is the repo's fake, so the
 * lease and create-if-absent behaviour is the one production relies on.
 */

import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Request, Response } from 'express';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { OneBillAuthProvider } from '../../auth/onebill-auth-provider.js';
import { FirestoreCodeStore, MemoryClientStore, MemoryCodeStore, FirestoreClientStore } from '../../auth/stores.js';
import type { CodeStoreLike, StoredToken, ClientStoreLike } from '../../auth/stores.js';
import { MemoryTokenLedger } from '../../auth/kit/ledger.js';
import { FirestoreTokenLedger } from '../../auth/kit/firestore-ledger.js';
import type { TokenLedger } from '../../auth/kit/ledger.js';
import { MemoryUpstreamGrantStore, FirestoreUpstreamGrantStore } from '../../auth/kit/upstream-grant.js';
import type { UpstreamGrantStore } from '../../auth/kit/upstream-grant.js';
import type { OneBillSession } from '../../types.js';
import { FakeFirestore } from '../../../test-support/fake-firestore.js';

/** At least 32 bytes, not a known placeholder, and varied enough to pass the secret check. */
export const TEST_SESSION_SECRET = 'onebill-test-session-secret-0123456789abcdef';
export const REDIRECT_URI = 'https://client.example/callback';
export const PKCE_VERIFIER = 'v'.repeat(43);
export const PENDING_COOKIE = 'onebill_mcp_pending';

export const TEST_CLIENT = {
  client_id: 'mcp-client-under-test',
  redirect_uris: [REDIRECT_URI],
} as unknown as OAuthClientInformationFull;

/** Virtual time. The provider, the ledgers and the upstream leases all read it. */
export interface Clock {
  now: number;
}

export function clockAt(start: number = Date.UTC(2026, 10, 1)): Clock {
  return { now: start };
}

export const DAY_MS = 24 * 60 * 60 * 1000;

export function challengeFor(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

// ---------------------------------------------------------------------------
// Backings
// ---------------------------------------------------------------------------

export interface Backing {
  tokens: TokenLedger<StoredToken>;
  clients: ClientStoreLike;
  codes: CodeStoreLike;
  upstreamGrants?: UpstreamGrantStore<OneBillSession>;
}

export function memoryBacking(clock: Clock): Backing {
  return {
    tokens: new MemoryTokenLedger<StoredToken>(),
    clients: new MemoryClientStore(),
    codes: new MemoryCodeStore(),
    upstreamGrants: new MemoryUpstreamGrantStore<OneBillSession>({ now: () => clock.now }),
  };
}

/** Firestore semantics from the repo's fake: create-if-absent, transactions and leases. */
export function firestoreBacking(clock: Clock): Backing & { fake: FakeFirestore } {
  const fake = new FakeFirestore();
  const now = () => clock.now;
  return {
    fake,
    tokens: new FirestoreTokenLedger<StoredToken>({
      db: fake as never,
      collection: 'onebill_mcp_tokens',
      now,
    }),
    clients: new FirestoreClientStore(fake as never),
    codes: new FirestoreCodeStore(fake as never),
    upstreamGrants: new FirestoreUpstreamGrantStore<OneBillSession>({
      db: fake as never,
      collection: 'onebill_mcp_tokens_upstream',
      now,
    }),
  };
}

// ---------------------------------------------------------------------------
// OneBill stand-in
// ---------------------------------------------------------------------------

export type UpstreamMode = 'healthy' | 'refusing' | 'unavailable';

function respond(config: AxiosRequestConfig, status: number, data: unknown): AxiosResponse {
  return { data, status, statusText: String(status), headers: {}, config: config as never };
}

/**
 * Answers OneBill's password grant and refresh grant. `mode` switches the refresh
 * outcome between a healthy session, a refusal (`invalid_grant: Bad Credentials`,
 * which is what OneBill returns for a user it no longer accepts), and an outage.
 */
export class OneBillDouble {
  mode: UpstreamMode = 'healthy';
  /** Refresh calls received, including refused and failed ones. */
  refreshCalls = 0;
  /** When set, the next refresh waits on this before answering. Cleared once taken. */
  gate: Promise<void> | undefined = undefined;
  /** Usernames whose password grant fails, with the upstream status and body to answer with. */
  passwordFailures = new Map<string, { status: number; data: unknown }>();
  private serial = 1;

  readonly adapter = async (config: AxiosRequestConfig) => {
    const url = String(config.url ?? '');
    if (url.includes('grant_type=password')) {
      for (const [name, failure] of this.passwordFailures) {
        if (url.includes(`username=${encodeURIComponent(name)}`)) return respond(config, failure.status, failure.data);
      }
      return respond(config, 200, { access_token: 'ob-access-login', refresh_token: 'ob-refresh-login', expires_in: 3600 });
    }
    if (!url.includes('grant_type=refresh_token')) {
      return respond(config, 200, []);
    }
    this.refreshCalls += 1;
    const gate = this.gate;
    this.gate = undefined;
    if (gate) await gate;
    if (this.mode === 'refusing') {
      return respond(config, 400, { error: 'invalid_grant', error_description: 'Bad Credentials' });
    }
    if (this.mode === 'unavailable') {
      return respond(config, 503, { error: 'server_error' });
    }
    this.serial += 1;
    return respond(config, 200, {
      access_token: `ob-access-${this.serial}`,
      refresh_token: `ob-refresh-${this.serial}`,
      expires_in: 3600,
    });
  };
}

// ---------------------------------------------------------------------------
// Provider and the login flow
// ---------------------------------------------------------------------------

export interface ProviderOptions {
  clock: Clock;
  upstream: OneBillDouble;
  refreshIdleTtlMs?: number;
}

export function buildProvider(backing: Backing, options: ProviderOptions): OneBillAuthProvider {
  return new OneBillAuthProvider({
    config: {
      host: 'https://phoneware.mycloudbill.com',
      clientId: 'client-abc',
      clientSecret: 'secret-xyz',
      tenantId: 'phoneware',
      adapter: options.upstream.adapter,
    },
    tokens: backing.tokens,
    clients: backing.clients,
    codes: backing.codes,
    upstreamGrants: backing.upstreamGrants,
    sessionSecret: TEST_SESSION_SECRET,
    refreshIdleTtlMs: options.refreshIdleTtlMs,
    now: () => options.clock.now,
  });
}

/** Just enough of an Express response for the provider's login steps. */
export interface RecordingResponse {
  cookies: Map<string, string>;
  statusCode: number;
  redirectedTo?: string;
  sentBody?: string;
  cookie(name: string, value: string): RecordingResponse;
  clearCookie(name: string): RecordingResponse;
  setHeader(name: string, value: string): RecordingResponse;
  status(code: number): RecordingResponse;
  send(body: string): RecordingResponse;
  redirect(...args: unknown[]): RecordingResponse;
}

export function recordingResponse(): RecordingResponse {
  const response: RecordingResponse = {
    cookies: new Map<string, string>(),
    statusCode: 200,
    cookie(name, value) {
      response.cookies.set(name, value);
      return response;
    },
    clearCookie(name) {
      response.cookies.delete(name);
      return response;
    },
    setHeader() {
      return response;
    },
    status(code) {
      response.statusCode = code;
      return response;
    },
    send(body) {
      response.sentBody = body;
      return response;
    },
    redirect(...args) {
      response.redirectedTo = String(args[args.length - 1]);
      return response;
    },
  };
  return response;
}

export interface SignInOptions {
  username?: string;
  password?: string;
  redirectUri?: string;
  verifier?: string;
}

/**
 * Run the real authorize and login steps and return the authorization code the redirect carries.
 * Codes are never forged here: a forged code would test the test.
 */
export async function authorizationCodeFor(provider: OneBillAuthProvider, options: SignInOptions = {}): Promise<string> {
  const redirectUri = options.redirectUri ?? REDIRECT_URI;
  const verifier = options.verifier ?? PKCE_VERIFIER;

  const authorizeResponse = recordingResponse();
  await provider.authorize(
    TEST_CLIENT,
    { codeChallenge: challengeFor(verifier), redirectUri, state: 'state-under-test', scopes: ['mcp:tools'] },
    authorizeResponse as unknown as Response,
  );

  const loginResponse = recordingResponse();
  await provider.handleLogin(
    { cookies: Object.fromEntries(authorizeResponse.cookies) } as unknown as Request,
    loginResponse as unknown as Response,
    options.username ?? 'csr.user',
    options.password ?? 'password-under-test',
  );
  if (!loginResponse.redirectedTo) {
    throw new Error(`login did not redirect (status ${loginResponse.statusCode})`);
  }
  const code = new URL(loginResponse.redirectedTo).searchParams.get('code');
  if (!code) throw new Error('the login redirect carried no code');
  return code;
}

/** A complete sign-in: the code, exchanged. Returns the token response. */
export async function signIn(provider: OneBillAuthProvider, options: SignInOptions = {}) {
  const code = await authorizationCodeFor(provider, options);
  return provider.exchangeAuthorizationCode(TEST_CLIENT, code, PKCE_VERIFIER, options.redirectUri ?? REDIRECT_URI);
}

/** Poll until a condition holds, failing after a bounded wait. */
export async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await sleep(10);
  }
}

export { sleep };
