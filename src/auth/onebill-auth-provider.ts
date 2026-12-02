/**
 * OAuth 2.1 authorization server that fronts OneBill's password grant.
 *
 * The problem this solves: OneBill authenticates with a username and a hashed
 * password and nothing else. MCP clients expect a browser redirect flow. So
 * this server *is* the authorization server: it renders a login page, takes the
 * credential there, exchanges it upstream for a OneBill bearer, and hands the
 * client an opaque token of ours that maps to that session.
 *
 * The credential therefore never enters the MCP transport, never reaches the
 * model, and is never stored. What we persist is the OneBill bearer, which the
 * user can revoke by changing their password.
 *
 * Pending sign-in state and authorization codes are sealed with AES-256-GCM
 * (sealed-code.ts), so they are neither readable nor forgeable and need no
 * server memory. Each authorization code is single-use: a create-if-absent
 * record in Firestore claims it before any token is issued.
 *
 * A refresh token stays valid while it is used. Each use rotates it, and it
 * expires only after REFRESH_TOKEN_IDLE_TTL_DAYS without use. A refresh refused
 * because OneBill no longer accepts the user leaves the refresh token unconsumed
 * and the family intact, so the same token works again once the user is accepted.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  InvalidGrantError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  OAuthClientInformationFull,
  OAuthTokens,
  OAuthTokenRevocationRequest,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { OneBillClient, type OneBillClientOptions } from '../onebill-client.js';
import type { OneBillConfig, OneBillSession } from '../types.js';
import { OneBillError } from '../types.js';
import { assertSessionSecret, DEFAULT_REFRESH_IDLE_TTL_MS } from '../config.js';
import type { ClientStoreLike, CodeStoreLike, StoredToken } from './stores.js';
import { SEALED_PURPOSES, SealedCode } from './sealed-code.js';
import type { TokenLedger } from './kit/ledger.js';
import { DEFAULT_ACCESS_TOKEN_TTL_MS } from './kit/ledger.js';
import type { UpstreamGrantStore, EnsureFreshOptions } from './kit/upstream-grant.js';
import {
  StoreUnavailableError,
  UpstreamRevokedError,
  UpstreamUnavailableError,
  classifyUpstreamTokenResponse,
  toTokenEndpointError,
} from './kit/errors.js';
import { logger } from '../utils/logger.js';

const PENDING_COOKIE = 'onebill_mcp_pending';
/** Lifetime of pending sign-in state and of an authorization code. */
const CODE_TTL_MS = 5 * 60_000;
export const TOKEN_TTL_SEC = Math.floor(DEFAULT_ACCESS_TOKEN_TTL_MS / 1000); // 3600 seconds = 1 hour
/**
 * How many times one identity check runs. A waiter on another instance's lease
 * may get back a grant the holder never verified, because the holder was refused
 * and released the lease. The second attempt verifies it directly.
 */
const UPSTREAM_CHECK_ATTEMPTS = 2;

/** Pending sign-in state, sealed into the browser cookie while the user types a password. */
interface PendingAuthorization {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  state?: string;
  scopes?: string[];
  resource?: string;
  expiresAt: number;
}

/** An authorization code. Sealed, so the OneBill session it carries is never readable in a URL. */
interface IssuedCode {
  jti: string;
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  session: OneBillSession;
  expiresAt: number;
}

/**
 * OneBill refused the user's session with a definitive answer such as
 * `invalid_grant`. Nothing is revoked: the refresh token stays unconsumed, so it
 * works again once OneBill accepts the user. Other upstream revocations (the
 * grant record is gone) still revoke the family.
 */
export class UpstreamRefusedError extends UpstreamRevokedError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UpstreamRefusedError';
  }
}

function isPendingAuthorization(value: unknown): value is PendingAuthorization {
  if (typeof value !== 'object' || value === null) return false;
  return (
    'clientId' in value && typeof value.clientId === 'string' &&
    'codeChallenge' in value && typeof value.codeChallenge === 'string' &&
    'redirectUri' in value && typeof value.redirectUri === 'string' &&
    'expiresAt' in value && typeof value.expiresAt === 'number'
  );
}

function isIssuedCode(value: unknown): value is IssuedCode {
  if (typeof value !== 'object' || value === null) return false;
  if (!('session' in value) || typeof value.session !== 'object' || value.session === null) return false;
  return (
    'jti' in value && typeof value.jti === 'string' &&
    'clientId' in value && typeof value.clientId === 'string' &&
    'codeChallenge' in value && typeof value.codeChallenge === 'string' &&
    'redirectUri' in value && typeof value.redirectUri === 'string' &&
    'expiresAt' in value && typeof value.expiresAt === 'number' &&
    'accessToken' in value.session && typeof value.session.accessToken === 'string' &&
    'username' in value.session && typeof value.session.username === 'string'
  );
}

// ---------------------------------------------------------------------------
// Login page
// ---------------------------------------------------------------------------

function loginPage(options: { error?: string; hidden: string; host: string; tenant: string }): string {
  const error = options.error
    ? `<p class="error" role="alert">${options.error.replace(/[<>&]/g, '')}</p>`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in to OneBill</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; display: grid; place-items: center; min-height: 100vh; background: #f5f7fa; color: #16202b; }
  @media (prefers-color-scheme: dark) { body { background: #10161d; color: #e8eef5; } .card { background: #18202a !important; } input { background: #10161d !important; color: inherit !important; } }
  .card { background: #fff; padding: 2rem; border-radius: 10px; box-shadow: 0 1px 3px rgba(0,0,0,.12); width: min(24rem, 92vw); }
  h1 { font-size: 1.15rem; margin: 0 0 .25rem; }
  p.sub { margin: 0 0 1.25rem; opacity: .7; font-size: .875rem; }
  label { display: block; font-size: .8rem; font-weight: 600; margin: .75rem 0 .25rem; }
  input { width: 100%; padding: .55rem .65rem; border: 1px solid #c3ccd7; border-radius: 6px; font: inherit; box-sizing: border-box; }
  p.hint { margin: .35rem 0 0; font-size: .75rem; opacity: .7; }
  button { margin-top: 1.25rem; width: 100%; padding: .6rem; border: 0; border-radius: 6px; background: #1f7ae0; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
  .error { background: #fdecec; color: #8c1c1c; padding: .6rem .75rem; border-radius: 6px; font-size: .85rem; }
  @media (prefers-color-scheme: dark) { .error { background: #3a1a1a; color: #ffb4b4; } }
  footer { margin-top: 1rem; font-size: .75rem; opacity: .65; }
</style></head>
<body><form class="card" method="post" action="/login">
  <h1>Sign in to OneBill</h1>
  <p class="sub">${options.host}</p>
  ${error}
  <label for="username">Username</label>
  <input id="username" name="username" autocomplete="username" autofocus required>
  <p class="hint">Your OneBill username looks like name@${options.tenant.replace(/[<>&"]/g, '')}. It is not your email address.</p>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  ${options.hidden}
  <button type="submit">Sign in</button>
  <footer>Your credentials go to OneBill and are never shared with the AI client.</footer>
</form></body></html>`;
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

class ClientsStore implements OAuthRegisteredClientsStore {
  constructor(private readonly store: ClientStoreLike) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    try {
    return (await this.store.get(clientId)) as OAuthClientInformationFull | undefined;
    } catch (err) {
      throw toTokenEndpointError(err);
    }
  }

  async registerClient(client: OAuthClientInformationFull): Promise<OAuthClientInformationFull> {
    await this.store.set(client as unknown as Parameters<ClientStoreLike['set']>[0]);
    logger.info('Registered OAuth client', { clientId: client.client_id });
    return client;
  }
}

export interface OneBillAuthProviderOptions {
  config: OneBillConfig & { adapter?: OneBillClientOptions['adapter'] };
  tokens: TokenLedger<StoredToken>;
  clients: ClientStoreLike;
  codes: CodeStoreLike;
  /** MCP_SESSION_SECRET. Validated here, so no provider can run on an ephemeral key. */
  sessionSecret: string;
  upstreamGrants?: UpstreamGrantStore<OneBillSession>;
  /** Idle lifetime of a refresh token, measured from its last successful use. Default 90 days. */
  refreshIdleTtlMs?: number;
  now?: () => number;
}

export class OneBillAuthProvider implements OAuthServerProvider {
  private readonly _clientsStore: ClientsStore;
  private readonly config: OneBillConfig & { adapter?: OneBillClientOptions['adapter'] };
  private readonly tokens: TokenLedger<StoredToken>;
  private readonly codes: CodeStoreLike;
  private readonly upstreamGrants?: UpstreamGrantStore<OneBillSession>;
  private readonly nowProvider: () => number;
  private readonly sealer: SealedCode;
  private readonly refreshIdleTtlMs: number;

  constructor(options: OneBillAuthProviderOptions) {
    this.config = options.config;
    this.tokens = options.tokens;
    this.codes = options.codes;
    this.upstreamGrants = options.upstreamGrants;
    this._clientsStore = new ClientsStore(options.clients);
    this.nowProvider = options.now ?? Date.now;
    this.sealer = new SealedCode(assertSessionSecret(options.sessionSecret), this.nowProvider);
    this.refreshIdleTtlMs = options.refreshIdleTtlMs ?? DEFAULT_REFRESH_IDLE_TTL_MS;
    if (!Number.isSafeInteger(this.refreshIdleTtlMs) || this.refreshIdleTtlMs <= 0) {
      throw new Error('refreshIdleTtlMs must be a positive whole number of milliseconds');
    }
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return this._clientsStore;
  }

  /** Render the login page, carrying the pending authorization in a sealed cookie. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const pending: PendingAuthorization = {
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
      redirectUri: String(params.redirectUri),
      state: params.state,
      scopes: params.scopes,
      resource: params.resource ? String(params.resource) : undefined,
      expiresAt: this.nowProvider() + CODE_TTL_MS,
    };
    res.cookie(PENDING_COOKIE, this.sealer.seal(SEALED_PURPOSES.pendingAuthorization, pending), {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: CODE_TTL_MS,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(loginPage({ hidden: '', host: this.config.host, tenant: this.config.tenantId }));
  }

  /** Handle the login form: exchange the credential upstream, redirect with a code. */
  async handleLogin(req: Request, res: Response, username: string, password: string): Promise<void> {
    const pending = this.pendingFrom(req);
    if (!pending) {
      res.status(400).setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(
        loginPage({
          error: 'That sign-in link expired. Start the connection again from your client.',
          hidden: '',
          host: this.config.host,
          tenant: this.config.tenantId,
        }),
      );
      return;
    }

    const client = new OneBillClient({ ...this.config, clock: this.nowProvider });
    try {
      const session = await client.authenticate(username, password);
      const issued: IssuedCode = {
        jti: randomUUID(),
        clientId: pending.clientId,
        codeChallenge: pending.codeChallenge,
        redirectUri: pending.redirectUri,
        session,
        expiresAt: this.nowProvider() + CODE_TTL_MS,
      };
      const redirect = new URL(pending.redirectUri);
      redirect.searchParams.set('code', this.sealer.seal(SEALED_PURPOSES.authorizationCode, issued));
      if (pending.state) redirect.searchParams.set('state', pending.state);
      res.clearCookie(PENDING_COOKIE);
      res.redirect(redirect.toString());
    } catch (err) {
      // OneBill usernames are name@<tenant>. An email address with its own domain is the usual mistake, and
      // OneBill answers it with a server error, which would otherwise read as an outage.
      const looksLikeEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(username) && !username.endsWith(`@${this.config.tenantId}`);
      const message = looksLikeEmail
        ? `That looks like an email address. OneBill usernames look like name@${this.config.tenantId}.`
        : err instanceof OneBillError && err.status === 400
          ? 'OneBill rejected that username or password.'
          : 'Could not reach OneBill. Try again shortly.';
      logger.warn('OneBill login failed', { username, error: String(err) });
      res.status(401).setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(loginPage({ error: message, hidden: '', host: this.config.host, tenant: this.config.tenantId }));
    }
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const issued = this.codeFrom(authorizationCode);
    if (!issued) throw new InvalidGrantError('Authorization code is invalid or expired');
    if (issued.clientId !== client.client_id) {
      throw new InvalidGrantError('Authorization code was issued to a different client');
    }
    return issued.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    try {
      const issued = this.codeFrom(authorizationCode);
      if (!issued) throw new InvalidGrantError('Authorization code is invalid or expired');
      if (issued.clientId !== client.client_id) {
        throw new InvalidGrantError('Authorization code was issued to a different client');
      }
      // RFC 6749 4.1.3: the redirect_uri must match the one the authorization request named.
      if (redirectUri !== issued.redirectUri) {
        logger.warn('Authorization code refused: redirect_uri does not match', {
          clientId: client.client_id,
          redirectUriPresent: redirectUri !== undefined,
        });
        throw new InvalidGrantError('redirect_uri does not match the authorization request');
      }

      // Single use. The claim happens before any token is issued and records the family
      // this exchange creates. A second presentation is refused, and the family its first
      // exchange issued is revoked (RFC 6749 4.1.2).
      const familyId = randomUUID();
      const claimed = await this.codes.claim(issued.jti, { familyId, expiresAt: issued.expiresAt });
      if (!claimed) {
        await this.revokeCodeFamily(issued.jti);
        throw new InvalidGrantError('Authorization code has already been used');
      }

      return await this.issue(client.client_id, issued.session, familyId);
    } catch (err) {
      throw toTokenEndpointError(err);
    }
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    try {
      const now = this.nowProvider();
      const lookup = await this.tokens.lookupRefresh(refreshToken, client.client_id, now);

      if (lookup.status === 'missing') {
        logger.warn('Refresh refused: unknown token', { clientId: client.client_id });
        throw new InvalidGrantError('Refresh token is invalid');
      }
      if (lookup.status === 'replay') {
        // The ledger already revoked the family. Drop its upstream grant as well.
        if (lookup.familyId) await this.revokeSession(lookup.familyId);
        logger.warn('Refresh refused: consumed token presented outside the retry window; family revoked', {
          clientId: client.client_id,
          familyId: lookup.familyId,
        });
        throw new InvalidGrantError('Refresh token was replayed');
      }
      if (lookup.status === 'retry') {
        // The same successor pair the first rotation returned. No upstream call: that
        // rotation already checked identity, and a retry must succeed.
        return this.tokenResponse(lookup.token, now);
      }

      const familyId = lookup.familyId;
      const existing = lookup.token;

      // Idle lifetime. A token unused for the whole period is spent, and its family goes with it.
      // A token minted before last-use tracking has no stored time. It counts as used now: it is
      // accepted, and its window starts at this use. A deploy must never refuse existing sessions.
      const lastUsedAt = existing.refreshLastUsedAt ?? now;
      if (now - lastUsedAt >= this.refreshIdleTtlMs) {
        await this.revokeSession(familyId);
        logger.info('Refresh refused: token unused past its idle lifetime; family revoked', {
          clientId: client.client_id,
          familyId,
        });
        throw new InvalidGrantError('Refresh token expired after a period without use. Sign in again.');
      }

      // Identity re-check, before any rotation. A refusal throws here, so the refresh token is
      // not consumed and the family is not revoked.
      const upstreamSession = await this.upstreamSessionForRefresh(familyId, existing);

      const newAccessToken = randomBytes(32).toString('base64url');
      const newRefreshToken = randomBytes(32).toString('base64url');
      const replacement: StoredToken = {
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
        clientId: client.client_id,
        refreshFamilyId: familyId,
        expiresAt: now + DEFAULT_ACCESS_TOKEN_TTL_MS,
        scopes: ['mcp:tools'],
        session: upstreamSession,
        refreshLastUsedAt: now,
      };

      const rotation = await this.tokens.rotate(refreshToken, replacement, client.client_id, now);
      if (rotation.status === 'replay') {
        await this.revokeSession(familyId);
        throw new InvalidGrantError('Refresh token was replayed');
      }
      if (rotation.status === 'retry') {
        return this.tokenResponse(rotation.token, now);
      }
      if (rotation.status !== 'claimed') {
        throw new InvalidGrantError('Refresh token rotation failed');
      }

      logger.info('Rotated MCP token', {
        clientId: client.client_id,
        username: upstreamSession?.username,
      });

      return {
        access_token: newAccessToken,
        token_type: 'Bearer',
        expires_in: TOKEN_TTL_SEC,
        refresh_token: newRefreshToken,
        scope: 'mcp:tools',
      };
    } catch (err) {
      throw toTokenEndpointError(err);
    }
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    let stored: StoredToken | undefined;
    try {
      stored = await this.tokens.getByAccessToken(token);
    } catch (err) {
      throw new StoreUnavailableError(err instanceof Error ? err.message : String(err));
    }

    if (!stored) throw new InvalidTokenError('Token not recognized');

    const now = this.nowProvider();
    if (stored.expiresAt <= now) {
      // Per C1 & C10: Do NOT delete the token on verify. The refresh token has its own record.
      throw new InvalidTokenError('Token expired');
    }

    const username = stored.session?.username ?? 'user';
    return {
      token,
      clientId: stored.clientId,
      scopes: stored.scopes ?? ['mcp:tools'],
      expiresAt: Math.floor(stored.expiresAt / 1000),
      extra: { username },
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const token = request.token;
    await this.tokens.revokeByToken(token);
  }

  /**
   * Return the fresh OneBill session for an active MCP bearer token.
   * If upstream session needs refresh, performs leased refresh via upstreamGrants.
   */
  async sessionFor(
    token: string,
    options?: { forceRefresh?: boolean },
  ): Promise<{ session: OneBillSession; familyId?: string } | undefined> {
    const stored = await this.tokens.getByAccessToken(token);
    if (!stored) return undefined;

    const familyId = stored.refreshFamilyId;

    if (!this.upstreamGrants || !familyId) {
      if (stored.session) return { session: stored.session, familyId };
      return undefined;
    }

    try {
      const freshGrant = await this.upstreamGrants.ensureFresh(
        familyId,
        (current) => this.refreshUpstream(current),
        {
          force: options?.forceRefresh ?? false,
          now: this.nowProvider(),
        },
      );
      return { session: freshGrant, familyId };
    } catch (err) {
      if (err instanceof UpstreamRefusedError) {
        logger.warn('OneBill no longer accepts the session; MCP family kept', { familyId, reason: err.message });
        return undefined;
      }
      if (err instanceof UpstreamRevokedError) {
        logger.warn('Upstream OneBill grant revoked, revoking family', { familyId, error: String(err) });
        await this.revokeSession(familyId);
        return undefined;
      }
      if (err instanceof UpstreamUnavailableError) {
        throw new UpstreamUnavailableError('OneBill upstream is temporarily unavailable');
      }
      // If we have an existing session that might still work, fallback or rethrow
      if (stored.session) return { session: stored.session, familyId };
      throw err;
    }
  }

  /**
   * Handle an upstream 401 encountered during a tool call (C4).
   * Forces one identity-checked refresh. If that succeeds, caller can retry once.
   * A refusal keeps the family; only a missing grant revokes it.
   */
  async handleUpstream401(familyId?: string): Promise<OneBillSession | undefined> {
    const store = this.upstreamGrants;
    if (!familyId || !store) {
      return undefined;
    }

    try {
      return await this.checkUpstream(store, familyId);
    } catch (err) {
      if (err instanceof UpstreamRefusedError) {
        logger.warn('Upstream refresh on 401 refused; MCP family kept', { familyId, reason: err.message });
      } else if (err instanceof UpstreamRevokedError) {
        logger.warn('Upstream grant gone on 401, revoking family', { familyId, error: String(err) });
        await this.revokeSession(familyId);
      } else {
        logger.warn('Upstream refresh on 401 failed; MCP family kept', { familyId, error: String(err) });
      }
      return undefined;
    }
  }

  /** The codes a client may present, once unsealed. Never exposes the sealed state itself. */
  private codeFrom(authorizationCode: string): IssuedCode | undefined {
    const decoded = this.sealer.unseal(SEALED_PURPOSES.authorizationCode, authorizationCode);
    return isIssuedCode(decoded) ? decoded : undefined;
  }

  private pendingFrom(req: Request): PendingAuthorization | undefined {
    const raw = req.cookies?.[PENDING_COOKIE];
    if (typeof raw !== 'string' || raw === '') return undefined;
    const decoded = this.sealer.unseal(SEALED_PURPOSES.pendingAuthorization, raw);
    return isPendingAuthorization(decoded) ? decoded : undefined;
  }

  /**
   * A presented code that was already claimed: revoke the family its first exchange issued.
   * A failure to revoke is logged, but the replay is refused either way.
   */
  private async revokeCodeFamily(codeId: string): Promise<void> {
    try {
      const familyId = await this.codes.familyFor(codeId);
      logger.warn('Authorization code presented twice; revoking the family its first exchange issued', {
        familyId,
      });
      if (familyId) await this.revokeSession(familyId);
    } catch (err) {
      logger.error('Could not revoke the family of a replayed authorization code', { error: String(err) });
    }
  }

  /** Revoke a family and the OneBill grant it fronts. */
  private async revokeSession(familyId: string): Promise<void> {
    await this.tokens.revokeFamily(familyId);
    await this.upstreamGrants?.delete(familyId);
  }

  /**
   * The OneBill session a refresh runs on, after checking that OneBill still accepts the user.
   * Without an upstream store, the token's own session is used.
   */
  private async upstreamSessionForRefresh(
    familyId: string,
    existing: StoredToken,
  ): Promise<OneBillSession | undefined> {
    const store = this.upstreamGrants;
    if (!store) return existing.session;
    try {
      return await this.checkUpstream(store, familyId);
    } catch (err) {
      if (err instanceof UpstreamRefusedError) {
        logger.warn('Refresh refused: OneBill no longer accepts the session; refresh token left unused', {
          familyId,
          reason: err.message,
        });
        throw new InvalidGrantError('OneBill no longer accepts this sign-in. Sign in again.');
      }
      if (err instanceof UpstreamRevokedError) {
        await this.revokeSession(familyId);
        throw new InvalidGrantError('Upstream OneBill grant revoked');
      }
      throw err;
    }
  }

  /**
   * Run one identity check under the upstream lease, and return the grant it produced. A waiter
   * on another instance's lease can get back a grant the holder never checked: the holder may have
   * been refused and released the lease. So a call that did not run the refresh itself checks again.
   * The attempts are bounded, and a lease that keeps changing hands ends as a transient failure with
   * the refresh token unconsumed. A transient OneBill failure while the grant is still valid proceeds
   * with that grant (canonical C4); only a definitive refusal stops the refresh.
   */
  private async checkUpstream(store: UpstreamGrantStore<OneBillSession>, familyId: string): Promise<OneBillSession> {
    const options: EnsureFreshOptions = { force: true, now: this.nowProvider() };
    for (let attempt = 1; attempt <= UPSTREAM_CHECK_ATTEMPTS; attempt++) {
      let refreshedHere = false;
      const grant = await store.ensureFresh(
        familyId,
        (current) => {
          refreshedHere = true;
          return this.refreshUpstream(current);
        },
        options,
      );
      if (refreshedHere) return grant;
    }
    throw new UpstreamUnavailableError('OneBill session check is busy; retry');
  }

  /**
   * One OneBill refresh. A definitive refusal becomes UpstreamRefusedError. A grant with no refresh
   * token is UpstreamRevokedError, since nothing is left to renew. Other failures keep the kit's
   * transient handling.
   */
  private async refreshUpstream(current: OneBillSession): Promise<{ grant: OneBillSession; expiresAt?: number }> {
    if (!current.refreshToken) {
      throw new UpstreamRevokedError('OneBill session has no refresh token to renew');
    }
    const client = new OneBillClient({
      ...this.config,
      adapter: this.config.adapter,
      clock: this.nowProvider,
    });
    try {
      const refreshed = await client.refresh(current);
      return { grant: refreshed, expiresAt: refreshed.expiresAt };
    } catch (err) {
      // Classify from OneBill's structured body. The kit only sees the message, and
      // "Bad Credentials" carries no "invalid_grant", so a refusal would read as transient.
      if (err instanceof OneBillError && classifyUpstreamTokenResponse(err.status ?? 0, err.body) === 'definitive') {
        throw new UpstreamRefusedError(err.message, { cause: err });
      }
      throw err;
    }
  }

  /** The pair a retry receives: the successor's tokens, with the time they have left. */
  private tokenResponse(token: StoredToken, now: number): OAuthTokens {
    return {
      access_token: token.accessToken,
      token_type: 'Bearer',
      expires_in: Math.max(0, Math.floor((token.expiresAt - now) / 1000)),
      refresh_token: token.refreshToken,
      scope: 'mcp:tools',
    };
  }

  private async issue(clientId: string, session: OneBillSession, familyId: string): Promise<OAuthTokens> {
    const accessToken = randomBytes(32).toString('base64url');
    const refreshToken = randomBytes(32).toString('base64url');
    const now = this.nowProvider();

    const stored: StoredToken = {
      accessToken,
      refreshToken,
      clientId,
      expiresAt: now + DEFAULT_ACCESS_TOKEN_TTL_MS,
      scopes: ['mcp:tools'],
      session,
      refreshFamilyId: familyId,
      refreshLastUsedAt: now,
    };

    await this.tokens.issue(stored);

    if (this.upstreamGrants) {
      await this.upstreamGrants.put(familyId, session, session.expiresAt);
    }

    logger.info('Issued MCP token', {
      clientId,
      username: session.username,
      familyId,
    });

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: 'mcp:tools',
    };
  }
}
