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

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  OAuthClientInformationFull,
  OAuthTokens,
  OAuthTokenRevocationRequest,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { OneBillClient } from '../onebill-client.js';
import type { OneBillConfig } from '../types.js';
import { OneBillError } from '../types.js';
import type { ClientStoreLike, StoredToken, TokenStoreLike } from './stores.js';
import { logger } from '../utils/logger.js';

const PENDING_COOKIE = 'onebill_mcp_pending';
const CODE_TTL_SEC = 300;
const TOKEN_TTL_SEC = 60 * 60 * 8;

interface PendingAuthorization {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  state?: string;
  scopes?: string[];
  resource?: string;
}

interface IssuedCode extends PendingAuthorization {
  session: {
    accessToken: string;
    refreshToken?: string;
    expiresAt?: number;
    username: string;
  };
}

// ---------------------------------------------------------------------------
// Signed, self-describing state
// ---------------------------------------------------------------------------

function signingKey(): string {
  const configured = process.env.MCP_SESSION_SECRET;
  if (configured && configured.length >= 16) return configured;
  // An ephemeral key still works for a single instance; it just means an
  // in-flight login breaks across a restart. Loud, because in production it
  // means the secret was not wired up.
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
    return (await this.store.get(clientId)) as OAuthClientInformationFull | undefined;
  }

  async registerClient(client: OAuthClientInformationFull): Promise<OAuthClientInformationFull> {
    await this.store.set(client as unknown as Parameters<ClientStoreLike['set']>[0]);
    logger.info('Registered OAuth client', { clientId: client.client_id });
    return client;
  }
}

export interface OneBillAuthProviderOptions {
  config: OneBillConfig;
  tokens: TokenStoreLike;
  clients: ClientStoreLike;
}

export class OneBillAuthProvider implements OAuthServerProvider {
  private readonly _clientsStore: ClientsStore;
  private readonly config: OneBillConfig;
  private readonly tokens: TokenStoreLike;

  constructor(options: OneBillAuthProviderOptions) {
    this.config = options.config;
    this.tokens = options.tokens;
    this._clientsStore = new ClientsStore(options.clients);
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

    const client = new OneBillClient(this.config);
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
    const decoded = verify<IssuedCode>(authorizationCode);
    if (!decoded) throw new InvalidGrantError('Authorization code is invalid or expired');
    if (decoded.clientId !== client.client_id) {
      throw new InvalidGrantError('Authorization code was issued to a different client');
    }
    return this.issue(client.client_id, decoded.session);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const existing = await this.tokens.getByRefreshToken(refreshToken);
    if (!existing || existing.clientId !== client.client_id) {
      throw new InvalidGrantError('Refresh token is invalid');
    }
    await this.tokens.delete(existing.accessToken);
    return this.issue(client.client_id, existing.session);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const stored = await this.tokens.get(token);
    if (!stored) throw new InvalidTokenError('Token not recognized');
    if (stored.expiresAt <= Date.now()) {
      await this.tokens.delete(token);
      throw new InvalidTokenError('Token expired');
    }
    return {
      token,
      clientId: stored.clientId,
      scopes: ['mcp:tools'],
      expiresAt: Math.floor(stored.expiresAt / 1000),
      extra: { username: stored.session.username },
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const token = request.token;
    const byAccess = await this.tokens.get(token);
    if (byAccess) {
      await this.tokens.delete(byAccess.accessToken);
      return;
    }
    const byRefresh = await this.tokens.getByRefreshToken(token);
    if (byRefresh) await this.tokens.delete(byRefresh.accessToken);
  }

  /** The OneBill session behind one of our tokens, for the MCP request path. */
  async sessionFor(token: string): Promise<StoredToken | undefined> {
    return this.tokens.get(token);
  }

  private async issue(clientId: string, session: IssuedCode['session']): Promise<OAuthTokens> {
    const accessToken = randomBytes(32).toString('base64url');
    const refreshToken = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + TOKEN_TTL_SEC * 1000;
    await this.tokens.set({ accessToken, refreshToken, clientId, expiresAt, session });
    logger.info('Issued MCP token', { clientId, username: session.username });
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: 'mcp:tools',
    };
  }
}

/** Exported for tests: PKCE S256 challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

/** Exported so the HTTP layer can name the cookie consistently. */
export const PENDING_COOKIE_NAME = PENDING_COOKIE;

/** Unused today, kept for parity with the other servers' session ids. */
export const newSessionId = (): string => randomUUID();
