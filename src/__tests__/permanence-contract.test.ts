import { describe, it, expect, vi } from 'vitest';
import type { PermanenceHarness, ServerInstance, SignInResult } from '../../test-support/permanence-contract.js';
import { runPermanenceContract } from '../../test-support/permanence-contract.js';
import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import { createHash } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { createServer } from '../server.js';
import { OneBillAuthProvider, sign } from '../auth/onebill-auth-provider.js';
import { MemoryTokenStore, MemoryClientStore } from '../auth/stores.js';
import { OneBillClient } from '../onebill-client.js';
import type { AddressInfo } from 'node:net';

process.env.MCP_SESSION_SECRET = 'test-secret-at-least-16-chars';

interface MemoryBacking {
  tokens: MemoryTokenStore;
  clients: MemoryClientStore;
}

function createHarness(): PermanenceHarness<MemoryBacking> {
  let virtualNow = Date.now();
  const config = {
    host: 'https://phoneware.mycloudbill.com',
    clientId: 'client-abc',
    clientSecret: 'secret-xyz',
    tenantId: 'phoneware',
  };

  return {
    name: 'onebill-mcp-memory-base',
    supportsUpstream: false,
    supportsAllowlist: false,
    supportsRegistration: true,
    supportsAdoption: false,
    setNow: (now: number) => {
      virtualNow = now;
      vi.setSystemTime(now);
    },
    getNow: () => virtualNow,
    newBacking: async () => {
      return {
        tokens: new MemoryTokenStore(),
        clients: new MemoryClientStore(),
      };
    },
    createInstance: async (backing: MemoryBacking): Promise<ServerInstance> => {
      const app = express();
      app.use(cookieParser());
      app.use(express.urlencoded({ extended: false }));
      app.use(express.json());

      const authProvider = new OneBillAuthProvider({
        config,
        tokens: backing.tokens,
        clients: backing.clients,
      });

      const server = app.listen(0);
      const port = (server.address() as AddressInfo).port;
      const serverUrl = `http://127.0.0.1:${port}`;
      const baseUrl = new URL(serverUrl);
      const mcpUrl = new URL('/mcp', baseUrl);

      app.use(
        mcpAuthRouter({
          provider: authProvider,
          issuerUrl: baseUrl,
          resourceServerUrl: mcpUrl,
        }),
      );

      const bearerAuth = requireBearerAuth({
        verifier: authProvider,
        resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
      });

      app.post('/mcp', bearerAuth, async (req: Request, res: Response) => {
        const token = (req as Request & { auth?: { token: string } }).auth?.token;
        const stored = token ? await authProvider.sessionFor(token) : undefined;
        if (!stored) {
          res.status(401).json({ error: 'invalid_token' });
          return;
        }

        const client = new OneBillClient({
          ...config,
          session: stored.session,
          adapter: async (config) => ({
            data: [],
            status: 200,
            statusText: 'OK',
            headers: {},
            config,
          }),
        });
        const mcpServer = createServer(client);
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

      // Register public client in backing store via /register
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

      // Mint code directly with sign helper
      const code = sign(
        {
          clientId,
          codeChallenge,
          redirectUri,
          session: {
            accessToken: 'ob-access-token',
            refreshToken: 'ob-refresh-token',
            username: opts?.email ?? 'csr.user',
          },
        },
        300,
      );

      // Exchange code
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
        clientId,
      };
    },
  };
}

describe('OAuth Permanence Contract (Baseline)', () => {
  it('runs against base implementation', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const harness = createHarness();
    try {
      await runPermanenceContract(harness);
    } finally {
      vi.useRealTimers();
    }
  });
});
