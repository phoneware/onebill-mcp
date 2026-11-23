import { describe, it, expect } from 'vitest';
import type { PermanenceHarness, ServerInstance, SignInResult } from '../../test-support/permanence-contract.js';
import { runPermanenceContract } from '../../test-support/permanence-contract.js';
import { FakeFirestore } from '../../test-support/fake-firestore.js';
import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import { createHash, randomUUID } from 'node:crypto';
import type { AxiosRequestConfig } from 'axios';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearer } from '../auth/kit/bearer.js';
import { adoptClientMiddleware } from '../auth/kit/adopt-client.js';
import { createServer } from '../server.js';
import { OneBillAuthProvider, TOKEN_TTL_SEC } from '../auth/onebill-auth-provider.js';
import { SealedCode, SEALED_PURPOSES } from '../auth/sealed-code.js';
import type { TokenLedger } from '../auth/kit/ledger.js';
import { MemoryTokenLedger } from '../auth/kit/ledger.js';
import { FirestoreTokenLedger } from '../auth/kit/firestore-ledger.js';
import {
  MemoryClientStore,
  FirestoreClientStore,
  MemoryCodeStore,
  FirestoreCodeStore,
  type StoredToken,
  type ClientStoreLike,
  type CodeStoreLike,
} from '../auth/stores.js';
import type { UpstreamGrantStore } from '../auth/kit/upstream-grant.js';
import { MemoryUpstreamGrantStore, FirestoreUpstreamGrantStore } from '../auth/kit/upstream-grant.js';
import { OneBillClient } from '../onebill-client.js';
import type { OneBillSession } from '../types.js';
import type { AddressInfo } from 'node:net';
import { TEST_SESSION_SECRET } from './helpers/oauth-flow.js';

interface HarnessBacking {
  tokens: TokenLedger<StoredToken>;
  clients: ClientStoreLike;
  codes: CodeStoreLike;
  upstreamGrants: UpstreamGrantStore<OneBillSession>;
  fakeDb?: FakeFirestore;
  setStoreOutage?: (active: boolean) => void;
  setUpstreamState?: (state: 'healthy' | 'transient' | 'definitive') => void;
}

function createHarness(type: 'memory' | 'firestore'): PermanenceHarness<HarnessBacking> {
  let virtualNow = Date.now();
  const config = {
    host: 'https://phoneware.mycloudbill.com',
    clientId: 'client-abc',
    clientSecret: 'secret-xyz',
    tenantId: 'phoneware',
  };

  let upstreamBehavior: 'healthy' | 'transient' | 'definitive' = 'healthy';

  const simulatedHttpAdapter = async (axiosCfg: AxiosRequestConfig) => {
    if (upstreamBehavior === 'transient') {
      return { data: { error: 'server_error' }, status: 503, statusText: 'Unavailable', headers: {}, config: axiosCfg };
    }
    if (upstreamBehavior === 'definitive') {
      return { data: { error: 'invalid_grant' }, status: 400, statusText: 'Bad Request', headers: {}, config: axiosCfg };
    }
    if (axiosCfg.url?.includes('/oauth/token')) {
      return {
        data: {
          access_token: 'new-ob-access-token',
          refresh_token: 'new-ob-refresh-token',
          expires_in: 3600,
        },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: axiosCfg,
      };
    }
    return {
      data: [],
      status: 200,
      statusText: 'OK',
      headers: {},
      config: axiosCfg,
    };
  };

  return {
    name: `onebill-mcp-${type}`,
    supportsUpstream: true,
    supportsAllowlist: false,
    supportsRegistration: true,
    supportsAdoption: true,
    setNow: (now: number) => {
      virtualNow = now;
    },
    getNow: () => virtualNow,
    setStoreOutage: async (backing: HarnessBacking, active: boolean) => {
      backing.setStoreOutage?.(active);
    },
    setUpstreamState: async (backing: HarnessBacking, state: 'healthy' | 'transient' | 'definitive') => {
      upstreamBehavior = state;
    },
    newBacking: async () => {
      if (type === 'memory') {
        let storeOutageActive = false;
        const memoryTokens = new MemoryTokenLedger<StoredToken>({ now: () => virtualNow });
        const tokensProxy: TokenLedger<StoredToken> = {
          issue: async (t) => {
            if (storeOutageActive) throw new Error('Memory store simulated outage');
            return memoryTokens.issue(t);
          },
          getByAccessToken: async (a) => {
            if (storeOutageActive) throw new Error('Memory store simulated outage');
            return memoryTokens.getByAccessToken(a);
          },
          lookupRefresh: async (r, c, n) => {
            if (storeOutageActive) throw new Error('Memory store simulated outage');
            return memoryTokens.lookupRefresh(r, c, n);
          },
          rotate: async (o, r, c, n) => {
            if (storeOutageActive) throw new Error('Memory store simulated outage');
            return memoryTokens.rotate(o, r, c, n);
          },
          revokeFamily: async (f) => {
            if (storeOutageActive) throw new Error('Memory store simulated outage');
            return memoryTokens.revokeFamily(f);
          },
          revokeByToken: async (t) => {
            if (storeOutageActive) throw new Error('Memory store simulated outage');
            return memoryTokens.revokeByToken(t);
          },
        };

        return {
          tokens: tokensProxy,
          clients: new MemoryClientStore(),
          codes: new MemoryCodeStore(),
          upstreamGrants: new MemoryUpstreamGrantStore<OneBillSession>({ now: () => virtualNow }),
          setStoreOutage: (active) => {
            storeOutageActive = active;
          },
        };
      }

      const fakeDb = new FakeFirestore();
      const tokens = new FirestoreTokenLedger<StoredToken>({
        db: fakeDb as never,
        collection: 'onebill_mcp_tokens',
        now: () => virtualNow,
      });
      const clients = new FirestoreClientStore(fakeDb as never);
      const codes = new FirestoreCodeStore(fakeDb as never);
      const upstreamGrants = new FirestoreUpstreamGrantStore<OneBillSession>({
        db: fakeDb as never,
        collection: 'onebill_mcp_tokens_upstream',
        now: () => virtualNow,
      });

      return {
        tokens,
        clients,
        codes,
        upstreamGrants,
        fakeDb,
        setStoreOutage: (active) => {
          fakeDb.setOutage(active);
        },
      };
    },
    createInstance: async (backing: HarnessBacking): Promise<ServerInstance> => {
      const app = express();
      app.use(cookieParser());
      app.use(express.urlencoded({ extended: false }));
      app.use(express.json());

      const authProvider = new OneBillAuthProvider({
        config: {
          ...config,
          adapter: simulatedHttpAdapter as never,
        } as never,
        tokens: backing.tokens,
        clients: backing.clients,
        codes: backing.codes,
        upstreamGrants: backing.upstreamGrants,
        sessionSecret: TEST_SESSION_SECRET,
        now: () => virtualNow,
      });

      const server = app.listen(0);
      const port = (server.address() as AddressInfo).port;
      const serverUrl = `http://127.0.0.1:${port}`;
      const baseUrl = new URL(serverUrl);
      const mcpUrl = new URL('/mcp', baseUrl);

      app.get(
        '/authorize',
        adoptClientMiddleware({
          clientsStore: authProvider.clientsStore,
          serverName: 'OneBill MCP Test',
        }),
      );

      app.use(
        mcpAuthRouter({
          provider: authProvider,
          issuerUrl: baseUrl,
          resourceServerUrl: mcpUrl,
        }),
      );

      const bearerAuth = requireBearer({
        verifier: authProvider,
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
        now: () => virtualNow,
      });

      app.post('/mcp', bearerAuth, async (req: Request, res: Response) => {
        const token = (req as Request & { auth?: { token: string } }).auth?.token;
        let sessionInfo: { session: OneBillSession; familyId?: string } | undefined;
        try {
          sessionInfo = token ? await authProvider.sessionFor(token) : undefined;
        } catch {
          res.setHeader('Retry-After', '5');
          res.status(503).json({ error: 'temporarily_unavailable' });
          return;
        }

        if (!sessionInfo?.session) {
          res.status(401).json({ error: 'invalid_token' });
          return;
        }

        const client = new OneBillClient({
          ...config,
          session: sessionInfo.session,
          clock: () => virtualNow,
          adapter: simulatedHttpAdapter,
        });
        const mcpServer = createServer(client, {
          onUpstream401: async () => {
            return authProvider.handleUpstream401(sessionInfo.familyId);
          },
        });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => {
          void transport.close();
          void mcpServer.close();
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, req.body);
      });

      return {
        url: serverUrl,
        close: async () => {
          const { promise, resolve } = Promise.withResolvers<void>();
          server.close(() => resolve());
          await promise;
        },
      };
    },
    signIn: async (instanceUrl: string, opts?: { email?: string }): Promise<SignInResult> => {
      const redirectUri = 'http://127.0.0.1:9999/callback';
      const codeVerifier = 'a'.repeat(43);
      const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

      const regRes = await fetch(`${instanceUrl}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
        }),
      });
      const regData = (await regRes.json()) as { client_id: string };
      const clientId = regData.client_id;

      // The authorization code is sealed exactly as the provider seals it. Its expiry follows
      // the virtual clock, so a sign-in late in the scenario is not already expired.
      const sealer = new SealedCode(TEST_SESSION_SECRET, () => virtualNow);
      const code = sealer.seal(SEALED_PURPOSES.authorizationCode, {
        jti: randomUUID(),
        clientId,
        codeChallenge,
        redirectUri,
        session: {
          accessToken: 'ob-access-token',
          refreshToken: 'ob-refresh-token',
          expiresAt: virtualNow + 60 * 1000,
          username: opts?.email ?? 'csr.user',
        },
        expiresAt: virtualNow + 300 * 1000,
      });

      const params = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      });

      const res = await fetch(`${instanceUrl}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
      });

      const data = (await res.json()) as { access_token: string; refresh_token: string };

      return {
        accessToken: String(data.access_token ?? ''),
        refreshToken: String(data.refresh_token ?? ''),
        expiresIn: TOKEN_TTL_SEC,
        clientId,
      };
    },
    simulateToolUpstream401: async (instanceUrl: string, token: string) => {
      const prevBehavior = upstreamBehavior;
      upstreamBehavior = 'definitive';
      const mcpRes = await fetch(`${instanceUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      upstreamBehavior = prevBehavior;
      let body: unknown;
      try {
        body = await mcpRes.json();
      } catch {
        body = undefined;
      }
      return { status: mcpRes.status, body };
    },
  };
}

describe('OAuth Permanence Contract', () => {
  it('passes against memory backing', async () => {
    const harness = createHarness('memory');
    await runPermanenceContract(harness);
  });

  it('passes against fake Firestore backing', async () => {
    const harness = createHarness('firestore');
    await runPermanenceContract(harness);
  });
});
