import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  OneBillDouble,
  PKCE_VERIFIER,
  REDIRECT_URI,
  TEST_CLIENT,
  authorizationCodeFor,
  buildProvider,
  challengeFor,
  clockAt,
  memoryBacking,
  recordingResponse,
  signIn,
} from './helpers/oauth-flow.js';

function harness() {
  const clock = clockAt();
  const backing = memoryBacking(clock);
  const upstream = new OneBillDouble();
  const provider = buildProvider(backing, { clock, upstream });
  return { clock, backing, upstream, provider };
}

describe('authorization code exchange', () => {
  it('issues a token bound to the OneBill session the user signed in with', async () => {
    const { provider, backing } = harness();
    const issued = await signIn(provider);

    expect(issued.token_type).toBe('Bearer');
    expect(issued.refresh_token).toBeTruthy();
    const stored = await backing.tokens.getByAccessToken(issued.access_token);
    expect(stored?.session?.accessToken).toBe('ob-access-login');
    expect(stored?.session?.username).toBe('csr.user');
  });

  it('refuses a code minted for a different client', async () => {
    const { provider } = harness();
    const code = await authorizationCodeFor(provider);
    const other = { client_id: 'someone-else', redirect_uris: [REDIRECT_URI] } as unknown as OAuthClientInformationFull;

    await expect(provider.exchangeAuthorizationCode(other, code, PKCE_VERIFIER, REDIRECT_URI)).rejects.toThrow(
      /different client/,
    );
  });

  it('returns the PKCE challenge the client committed to at /authorize', async () => {
    const { provider } = harness();
    const code = await authorizationCodeFor(provider, { verifier: PKCE_VERIFIER });

    expect(await provider.challengeForAuthorizationCode(TEST_CLIENT, code)).toBe(challengeFor(PKCE_VERIFIER));
  });

  it('refuses a code it cannot unseal', async () => {
    const { provider } = harness();
    await expect(provider.challengeForAuthorizationCode(TEST_CLIENT, 'forged-code')).rejects.toThrow(/invalid or expired/);
  });
});

describe('token verification', () => {
  it('accepts a live token and reports the user', async () => {
    const { provider } = harness();
    const issued = await signIn(provider);

    const info = await provider.verifyAccessToken(issued.access_token);
    expect(info.clientId).toBe(TEST_CLIENT.client_id);
    expect(info.extra?.username).toBe('csr.user');
  });

  it('rejects an unknown token', async () => {
    const { provider } = harness();
    await expect(provider.verifyAccessToken('nope')).rejects.toThrow(/not recognized/);
  });

  it('rejects an expired token without deleting it', async () => {
    const { provider, backing, clock } = harness();
    const issued = await signIn(provider);

    clock.now += 3600_000;
    await expect(provider.verifyAccessToken(issued.access_token)).rejects.toThrow(/expired/);
    expect(await backing.tokens.getByAccessToken(issued.access_token)).toBeTruthy();
  });
});

describe('refresh and revoke', () => {
  it('rotates the access token and retires the old one', async () => {
    const { provider, backing } = harness();
    const first = await signIn(provider);

    const second = await provider.exchangeRefreshToken(TEST_CLIENT, first.refresh_token!);

    expect(second.access_token).not.toBe(first.access_token);
    expect(await backing.tokens.getByAccessToken(first.access_token)).toBeUndefined();
    expect((await backing.tokens.getByAccessToken(second.access_token))?.session?.accessToken).toBe('ob-access-2');
  });

  it('refuses a refresh token belonging to another client', async () => {
    const { provider } = harness();
    const issued = await signIn(provider);
    const other = { client_id: 'other-client', redirect_uris: [] } as unknown as OAuthClientInformationFull;

    await expect(provider.exchangeRefreshToken(other, issued.refresh_token!)).rejects.toThrow(/invalid/);
  });

  it('revokes by refresh token', async () => {
    const { provider, backing } = harness();
    const issued = await signIn(provider);

    await provider.revokeToken(TEST_CLIENT, { token: issued.refresh_token! } as never);
    expect(await backing.tokens.getByAccessToken(issued.access_token)).toBeUndefined();
  });
});

describe('login', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('re-renders the form when the pending cookie is gone', async () => {
    const { provider } = harness();
    const response = recordingResponse();

    await provider.handleLogin({ cookies: {} } as unknown as Request, response as unknown as Response, 'user', 'pass');

    expect(response.statusCode).toBe(400);
    expect(response.sentBody).toContain('expired');
  });

  it('carries the pending authorization in a sealed cookie, not as readable state', async () => {
    const { provider } = harness();
    const response = recordingResponse();

    await provider.authorize(
      TEST_CLIENT,
      { codeChallenge: challengeFor(PKCE_VERIFIER), redirectUri: REDIRECT_URI, state: 'state-xyz', scopes: [] },
      response as unknown as Response,
    );

    const cookie = response.cookies.get('onebill_mcp_pending') ?? '';
    expect(cookie).toBeTruthy();
    expect(Buffer.from(cookie, 'base64url').toString('utf8')).not.toContain(challengeFor(PKCE_VERIFIER));
  });

  it('tells the user what a OneBill username looks like', async () => {
    const { provider } = harness();
    const response = recordingResponse();

    await provider.authorize(
      TEST_CLIENT,
      { codeChallenge: challengeFor(PKCE_VERIFIER), redirectUri: REDIRECT_URI, state: 's', scopes: [] },
      response as unknown as Response,
    );

    expect(response.sentBody).toContain('name@phoneware');
    expect(response.sentBody).toContain('not your email address');
  });

  it('names the email-address mistake when OneBill answers it with a server error', async () => {
    const { provider, upstream } = harness();
    upstream.passwordFailures.set('rick@example.com', { status: 500, data: { error: 'server_error', error_description: 'Not a navigable ResultSet.' } });
    const authorize = recordingResponse();
    await provider.authorize(
      TEST_CLIENT,
      { codeChallenge: challengeFor(PKCE_VERIFIER), redirectUri: REDIRECT_URI, state: 's', scopes: [] },
      authorize as unknown as Response,
    );
    const response = recordingResponse();

    await provider.handleLogin({ cookies: Object.fromEntries(authorize.cookies) } as unknown as Request, response as unknown as Response, 'rick@example.com', 'pw');

    expect(response.statusCode).toBe(401);
    expect(response.sentBody).toContain('That looks like an email address');
    expect(response.sentBody).toContain('name@phoneware');
    expect(response.sentBody).not.toContain('Try again shortly');
  });

  it('keeps the outage message for a username in the tenant form', async () => {
    const { provider, upstream } = harness();
    upstream.passwordFailures.set('rick@phoneware', { status: 503, data: { error: 'server_error' } });
    const authorize = recordingResponse();
    await provider.authorize(
      TEST_CLIENT,
      { codeChallenge: challengeFor(PKCE_VERIFIER), redirectUri: REDIRECT_URI, state: 's', scopes: [] },
      authorize as unknown as Response,
    );
    const response = recordingResponse();

    await provider.handleLogin({ cookies: Object.fromEntries(authorize.cookies) } as unknown as Request, response as unknown as Response, 'rick@phoneware', 'pw');

    expect(response.sentBody).toContain('Try again shortly');
  });
});
