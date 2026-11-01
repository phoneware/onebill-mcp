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
 * Pending-authorization state rides in a signed cookie rather than server
 * memory, so a Cloud Run instance switch mid-login does not strand the flow.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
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
import type { ClientStoreLike, StoredToken } from './stores.js';
import type { TokenLedger } from './kit/ledger.js';
import { DEFAULT_ACCESS_TOKEN_TTL_MS } from './kit/ledger.js';
import type { UpstreamGrantStore } from './kit/upstream-grant.js';
import {
  StoreUnavailableError,
  UpstreamRevokedError,
  UpstreamUnavailableError,
  toTokenEndpointError,
} from './kit/errors.js';
import { logger } from '../utils/logger.js';

const PENDING_COOKIE = 'onebill_mcp_pending';
const CODE_TTL_SEC = 300;
export const TOKEN_TTL_SEC = Math.floor(DEFAULT_ACCESS_TOKEN_TTL_MS / 1000); // 3600 seconds = 1 hour

interface PendingAuthorization {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  state?: string;
  scopes?: string[];
  resource?: string;
}

interface IssuedCode extends PendingAuthorization {
  session: OneBillSession;
}

// ---------------------------------------------------------------------------
// Signed, self-describing state
// ---------------------------------------------------------------------------

function signingKey(): string {
  const configured = process.env.MCP_SESSION_SECRET;
  if (configured && configured.length >= 16) return configured;
  logger.warn('MCP_SESSION_SECRET missing or too short; generated an ephemeral signing key');
  return randomBytes(32).toString('hex');
}

let cachedKey: string | undefined;
function key(): string {
  cachedKey ??= signingKey();
  return cachedKey;
}

export function sign<T extends object>(payload: T, ttlSec: number): string {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec })).toString(
    'base64url',
  );
  const sig = createHmac('sha256', key()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verify<T>(token: string): T | undefined {
  const dot = token.indexOf('.');
  if (dot <= 0) return undefined;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac('sha256', key()).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString()) as { exp: number };
    if (parsed.exp * 1000 < Date.now()) return undefined;
    return parsed as unknown as T;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Login page
// ---------------------------------------------------------------------------

function loginPage(options: { error?: string; hidden: string; host: string }): string {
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
  upstreamGrants?: UpstreamGrantStore<OneBillSession>;
  now?: () => number;
}

export class OneBillAuthProvider implements OAuthServerProvider {
  private readonly _clientsStore: ClientsStore;
  private readonly config: OneBillConfig & { adapter?: OneBillClientOptions['adapter'] };
  private readonly tokens: TokenLedger<StoredToken>;
  private readonly upstreamGrants?: UpstreamGrantStore<OneBillSession>;
  private readonly nowProvider: () => number;

  constructor(options: OneBillAuthProviderOptions) {
    this.config = options.config;
    this.tokens = options.tokens;
    this.upstreamGrants = options.upstreamGrants;
    this._clientsStore = new ClientsStore(options.clients);
    this.nowProvider = options.now ?? Date.now;
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return this._clientsStore;
  }

  /** Render the login page, carrying the pending authorization in a signed cookie. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const pending: PendingAuthorization = {
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
      redirectUri: String(params.redirectUri),
      state: params.state,
      scopes: params.scopes,
      resource: params.resource ? String(params.resource) : undefined,
    };
    res.cookie(PENDING_COOKIE, sign(pending, CODE_TTL_SEC), {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: CODE_TTL_SEC * 1000,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(loginPage({ hidden: '', host: this.config.host }));
  }

  /** Handle the login form: exchange the credential upstream, redirect with a code. */
  async handleLogin(req: Request, res: Response, username: string, password: string): Promise<void> {
    const cookie = (req.cookies?.[PENDING_COOKIE] ?? '') as string;
    const pending = verify<PendingAuthorization>(cookie);
    if (!pending) {
      res.status(400).setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(
        loginPage({
          error: 'That sign-in link expired. Start the connection again from your client.',
          hidden: '',
          host: this.config.host,
        }),
      );
      return;
    }

    const client = new OneBillClient({ ...this.config, clock: this.nowProvider });
    try {
      const session = await client.authenticate(username, password);
      const code = sign<IssuedCode>({ ...pending, session }, CODE_TTL_SEC);
      const redirect = new URL(pending.redirectUri);
      redirect.searchParams.set('code', code);
      if (pending.state) redirect.searchParams.set('state', pending.state);
      res.clearCookie(PENDING_COOKIE);
      res.redirect(redirect.toString());
    } catch (err) {
      const message =
        err instanceof OneBillError && err.status === 400
          ? 'OneBill rejected that username or password.'
          : 'Could not reach OneBill. Try again shortly.';
      logger.warn('OneBill login failed', { username, error: String(err) });
      res.status(401).setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(loginPage({ error: message, hidden: '', host: this.config.host }));
    }
  }

  async challengeForAuthorizationCode(
    _client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const decoded = verify<IssuedCode>(authorizationCode);
    if (!decoded) throw new InvalidGrantError('Authorization code is invalid or expired');
    return decoded.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<OAuthTokens> {
    try {
    const decoded = verify<IssuedCode>(authorizationCode);
    if (!decoded) throw new InvalidGrantError('Authorization code is invalid or expired');
    if (decoded.clientId !== client.client_id) {
      throw new InvalidGrantError('Authorization code was issued to a different client');
    }
      return await this.issue(client.client_id, decoded.session);
    } catch (err) {
      throw toTokenEndpointError(err);
    }
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    try {
      const now = this.nowProvider();
      const lookup = await this.tokens.lookupRefresh(refreshToken, client.client_id, now);

      if (lookup.status === 'missing') {
      throw new InvalidGrantError('Refresh token is invalid');
    }
      if (lookup.status === 'replay') {
        if (lookup.familyId) {
          await this.tokens.revokeFamily(lookup.familyId);
          if (this.upstreamGrants) {
            await this.upstreamGrants.delete(lookup.familyId);
          }
        }
        throw new InvalidGrantError('Refresh token was replayed');
      }
      if (lookup.status === 'retry') {
        return {
          access_token: lookup.token.accessToken,
          token_type: 'Bearer',
          expires_in: Math.max(0, Math.floor((lookup.token.expiresAt - now) / 1000)),
          refresh_token: lookup.token.refreshToken,
          scope: 'mcp:tools',
        };
      }

      const familyId = lookup.familyId;
      const existing = lookup.token;

      // Check and refresh upstream grant if managed by upstreamGrants (C4)
      let upstreamSession: OneBillSession | undefined = existing.session;
      if (this.upstreamGrants && familyId) {
        const onebillClient = new OneBillClient({
          ...this.config,
          adapter: this.config.adapter,
          clock: this.nowProvider,
        });
        try {
          upstreamSession = await this.upstreamGrants.ensureFresh(
            familyId,
            async (currentGrant: OneBillSession) => {
              const refreshed = await onebillClient.refresh(currentGrant);
              return {
                grant: refreshed,
                expiresAt: refreshed.expiresAt,
              };
            },
            { now, force: true },
          );
        } catch (err) {
          if (err instanceof UpstreamRevokedError) {
            await this.tokens.revokeFamily(familyId);
            await this.upstreamGrants.delete(familyId);
            throw new InvalidGrantError('Upstream OneBill grant revoked');
          }
          throw err;
        }
      }

      const newAccessToken = randomBytes(32).toString('base64url');
      const newRefreshToken = randomBytes(32).toString('base64url');
      const expiresAt = now + DEFAULT_ACCESS_TOKEN_TTL_MS;

      const replacement: StoredToken = {
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
        clientId: client.client_id,
        refreshFamilyId: familyId,
        expiresAt,
        scopes: ['mcp:tools'],
        session: upstreamSession,
      };

      const rotation = await this.tokens.rotate(refreshToken, replacement, client.client_id, now);
      if (rotation.status === 'replay') {
        await this.tokens.revokeFamily(familyId);
        if (this.upstreamGrants) {
          await this.upstreamGrants.delete(familyId);
        }
        throw new InvalidGrantError('Refresh token was replayed');
      }
      if (rotation.status === 'retry') {
        return {
          access_token: rotation.token.accessToken,
          token_type: 'Bearer',
          expires_in: Math.max(0, Math.floor((rotation.token.expiresAt - now) / 1000)),
          refresh_token: rotation.token.refreshToken,
          scope: 'mcp:tools',
        };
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
      // Per C1 & C10: Do NOT delete the token on verify!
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

    const client = new OneBillClient({
      ...this.config,
      adapter: this.config.adapter,
      clock: this.nowProvider,
    });

    try {
      const freshGrant = await this.upstreamGrants.ensureFresh(
        familyId,
        async (currentGrant: OneBillSession) => {
          const refreshed = await client.refresh(currentGrant);
          return {
            grant: refreshed,
            expiresAt: refreshed.expiresAt,
          };
        },
        {
          force: options?.forceRefresh ?? false,
          now: this.nowProvider(),
        },
      );
      return { session: freshGrant, familyId };
    } catch (err) {
      if (err instanceof UpstreamRevokedError) {
        logger.warn('Upstream OneBill grant revoked, revoking family', { familyId, error: String(err) });
        await this.tokens.revokeFamily(familyId);
        await this.upstreamGrants.delete(familyId);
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
   * Forces one leased refresh. If that succeeds, caller can retry once.
   * If refresh fails definitively, revokes the session family.
   */
  async handleUpstream401(familyId?: string): Promise<OneBillSession | undefined> {
    if (!familyId || !this.upstreamGrants) {
      return undefined;
    }

    const client = new OneBillClient({
      ...this.config,
      adapter: this.config.adapter,
      clock: this.nowProvider,
    });

    try {
      const freshGrant = await this.upstreamGrants.ensureFresh(
        familyId,
        async (currentGrant: OneBillSession) => {
          const refreshed = await client.refresh(currentGrant);
          return {
            grant: refreshed,
            expiresAt: refreshed.expiresAt,
          };
        },
        {
          force: true,
          now: this.nowProvider(),
        },
      );
      return freshGrant;
    } catch (err) {
      logger.warn('Upstream refresh on 401 failed, revoking family', { familyId, error: String(err) });
      await this.tokens.revokeFamily(familyId);
      await this.upstreamGrants.delete(familyId);
      return undefined;
    }
  }

  private async issue(clientId: string, session: OneBillSession): Promise<OAuthTokens> {
    const accessToken = randomBytes(32).toString('base64url');
    const refreshToken = randomBytes(32).toString('base64url');
    const now = this.nowProvider();
    const expiresAt = now + DEFAULT_ACCESS_TOKEN_TTL_MS;

    const stored: StoredToken = {
      accessToken,
      refreshToken,
      clientId,
      expiresAt,
      scopes: ['mcp:tools'],
      session,
    };

    const issued = await this.tokens.issue(stored);
    const familyId = issued.refreshFamilyId;

    if (this.upstreamGrants && familyId) {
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
