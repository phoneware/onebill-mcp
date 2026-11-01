import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OneBillAuthProvider, sign, verify } from '../auth/onebill-auth-provider.js';
import { MemoryClientStore } from '../auth/stores.js';
import { MemoryTokenLedger } from '../auth/kit/ledger.js';
import type { StoredToken } from '../auth/stores.js';

process.env.MCP_SESSION_SECRET = 'test-secret-at-least-16-chars';

const CONFIG = {
  host: 'https://phoneware.mycloudbill.com',
  clientId: 'client-abc',
  clientSecret: 'secret-xyz',
  tenantId: 'phoneware',
};

const CLIENT = { client_id: 'mcp-client', redirect_uris: ['https://claude.ai/callback'] } as never;

function provider() {
  const tokens = new MemoryTokenLedger<StoredToken>();
  const clients = new MemoryClientStore();
  return { provider: new OneBillAuthProvider({ config: CONFIG, tokens, clients }), tokens };
}

describe('signed state', () => {
  it('round-trips a payload', () => {
    const token = sign({ hello: 'world' }, 60);
    expect(verify<{ hello: string }>(token)?.hello).toBe('world');
  });

  it('rejects a tampered payload', () => {
    const token = sign({ role: 'user' }, 60);
    const [body, sig] = token.split('.');
    const forged = `${Buffer.from(JSON.stringify({ role: 'admin', exp: 9e9 })).toString('base64url')}.${sig}`;
    expect(verify(forged)).toBeUndefined();
    expect(verify(`${body}.deadbeef`)).toBeUndefined();
  });

  it('rejects an expired payload', () => {
    expect(verify(sign({ a: 1 }, -1))).toBeUndefined();
  });

  it('rejects a malformed token', () => {
    expect(verify('not-a-token')).toBeUndefined();
  });
});

describe('authorization code exchange', () => {
  const session = { accessToken: 'ob-token', username: 'csr.user' };

  it('issues a token bound to the OneBill session', async () => {
    const { provider: p, tokens } = provider();
    const code = sign({ clientId: 'mcp-client', codeChallenge: 'c', redirectUri: 'https://x', session }, 300);

    const issued = await p.exchangeAuthorizationCode(CLIENT, code);

    expect(issued.token_type).toBe('Bearer');
    expect(issued.refresh_token).toBeTruthy();
    const stored = await tokens.getByAccessToken(issued.access_token);
    expect(stored?.session?.accessToken).toBe('ob-token');
    expect(stored?.session?.username).toBe('csr.user');
  });

  it('refuses a code minted for a different client', async () => {
    const { provider: p } = provider();
    const code = sign({ clientId: 'someone-else', codeChallenge: 'c', redirectUri: 'https://x', session }, 300);
    await expect(p.exchangeAuthorizationCode(CLIENT, code)).rejects.toThrow(/different client/);
  });

  it('refuses an expired code', async () => {
    const { provider: p } = provider();
    const code = sign({ clientId: 'mcp-client', codeChallenge: 'c', redirectUri: 'https://x', session }, -1);
    await expect(p.exchangeAuthorizationCode(CLIENT, code)).rejects.toThrow(/invalid or expired/);
  });

  it('returns the PKCE challenge the client committed to', async () => {
    const { provider: p } = provider();
    const code = sign({ clientId: 'mcp-client', codeChallenge: 'chal-123', redirectUri: 'https://x', session }, 300);
    expect(await p.challengeForAuthorizationCode(CLIENT, code)).toBe('chal-123');
  });
});

describe('token verification', () => {
  const session = { accessToken: 'ob-token', username: 'csr.user' };

  it('accepts a live token and reports the user', async () => {
    const { provider: p } = provider();
    const code = sign({ clientId: 'mcp-client', codeChallenge: 'c', redirectUri: 'https://x', session }, 300);
    const issued = await p.exchangeAuthorizationCode(CLIENT, code);

    const info = await p.verifyAccessToken(issued.access_token);
    expect(info.clientId).toBe('mcp-client');
    expect(info.extra?.username).toBe('csr.user');
  });

  it('rejects an unknown token', async () => {
    const { provider: p } = provider();
    await expect(p.verifyAccessToken('nope')).rejects.toThrow(/not recognized/);
  });

  it('rejects an expired token without deleting it', async () => {
    const { provider: p, tokens } = provider();
    await tokens.issue({
      accessToken: 'stale',
      refreshToken: 'stale-r',
      clientId: 'mcp-client',
      expiresAt: Date.now() - 1000,
      session,
    });
    await expect(p.verifyAccessToken('stale')).rejects.toThrow(/expired/);
    expect(await tokens.getByAccessToken('stale')).toBeTruthy();
  });
});

describe('refresh and revoke', () => {
  const session = { accessToken: 'ob-token', username: 'csr.user' };

  it('rotates the access token and retires the old one', async () => {
    const { provider: p, tokens } = provider();
    const code = sign({ clientId: 'mcp-client', codeChallenge: 'c', redirectUri: 'https://x', session }, 300);
    const first = await p.exchangeAuthorizationCode(CLIENT, code);

    const second = await p.exchangeRefreshToken(CLIENT, first.refresh_token!);

    expect(second.access_token).not.toBe(first.access_token);
    expect(await tokens.getByAccessToken(first.access_token)).toBeUndefined();
    expect((await tokens.getByAccessToken(second.access_token))?.session?.accessToken).toBe('ob-token');
  });

  it('refuses a refresh token belonging to another client', async () => {
    const { provider: p } = provider();
    const code = sign({ clientId: 'mcp-client', codeChallenge: 'c', redirectUri: 'https://x', session }, 300);
    const issued = await p.exchangeAuthorizationCode(CLIENT, code);
    const other = { client_id: 'other-client', redirect_uris: [] } as never;
    await expect(p.exchangeRefreshToken(other, issued.refresh_token!)).rejects.toThrow(/invalid/);
  });

  it('revokes by access token or refresh token', async () => {
    const { provider: p, tokens } = provider();
    const code = sign({ clientId: 'mcp-client', codeChallenge: 'c', redirectUri: 'https://x', session }, 300);
    const issued = await p.exchangeAuthorizationCode(CLIENT, code);

    await p.revokeToken(CLIENT, { token: issued.refresh_token! } as never);
    expect(await tokens.getByAccessToken(issued.access_token)).toBeUndefined();
  });
});

describe('login', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('re-renders the form when the pending cookie is gone', async () => {
    const { provider: p } = provider();
    const res = {
      status: vi.fn().mockReturnThis(),
      setHeader: vi.fn().mockReturnThis(),
      send: vi.fn().mockReturnThis(),
    };
    await p.handleLogin({ cookies: {} } as never, res as never, 'user', 'pass');
    expect(res.status).toHaveBeenCalledWith(400);
    expect(String(res.send.mock.calls[0][0])).toContain('expired');
  });
});
