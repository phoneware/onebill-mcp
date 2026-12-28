/**
 * Hosted HTTP transport.
 *
 * Stateless by choice: every POST /mcp builds a transport, a server, and a
 * OneBill client bound to the caller's session, answers, and tears down. Cloud
 * Run can scale sideways or restart between two calls from the same client and
 * nothing notices, because there is no session in memory to lose. The identity
 * lives in the bearer, and the bearer maps to a OneBill session in Firestore.
 */

import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearer } from './auth/kit/bearer.js';
import { adoptClientMiddleware } from './auth/kit/adopt-client.js';
import { OneBillClient } from './onebill-client.js';
import { createServer, SERVER_NAME, SERVER_VERSION } from './server.js';
import { OneBillAuthProvider } from './auth/onebill-auth-provider.js';
import { createStores } from './auth/stores.js';
import { readBaseUrl, readRefreshIdleTtlMs, readSessionSecret, readTenantConfig } from './config.js';
import { logger } from './utils/logger.js';
import { UpstreamUnavailableError } from './auth/kit/errors.js';
import type { OneBillSession } from './types.js';
import { SealedCode } from './auth/sealed-code.js';
import { createConfirmationService } from './api/confirmation.js';
import { OPERATIONS } from './api/catalog.js';

export async function createApp(env: NodeJS.ProcessEnv = process.env) {
  const config = readTenantConfig(env);
  const baseUrl = readBaseUrl(env);
  const mcpUrl = new URL('/mcp', baseUrl);
  // Validated before any store is opened: there is no ephemeral sealing key and no default lifetime.
  const sessionSecret = readSessionSecret(env);
  const refreshIdleTtlMs = readRefreshIdleTtlMs(env);

  const { tokens, clients, upstreamGrants, codes } = await createStores(env);
  const confirmation = createConfirmationService({ sealed: new SealedCode(sessionSecret), codes });
  const authProvider = new OneBillAuthProvider({
    config,
    tokens,
    clients,
    codes,
    upstreamGrants,
    sessionSecret,
    refreshIdleTtlMs,
  });

  const app = express();
  app.set('trust proxy', true);
  app.use(cookieParser());
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      server: SERVER_NAME,
      version: SERVER_VERSION,
      host: config.host,
      writes: ['true', '1', 'yes'].includes((env.ONEBILL_ENABLE_WRITES ?? '').toLowerCase()),
      operations: OPERATIONS.length,
    });
  });

  // Client adoption middleware on /authorize
  app.get(
    '/authorize',
    adoptClientMiddleware({
      clientsStore: authProvider.clientsStore,
      serverName: 'OneBill MCP',
    }),
  );

  // Discovery, /authorize, /token, /register, /revoke.
  app.use(
    mcpAuthRouter({
      provider: authProvider,
      issuerUrl: baseUrl,
      resourceServerUrl: mcpUrl,
    }),
  );

  // RFC 9728 puts protected-resource metadata under the resource path, but
  // several clients still probe the bare well-known path. Answer both.
  app.get('/.well-known/oauth-protected-resource', (_req: Request, res: Response) => {
    res.json({
      resource: mcpUrl.href,
      authorization_servers: [baseUrl.href],
      scopes_supported: ['mcp:tools'],
      bearer_methods_supported: ['header'],
    });
  });

  app.post('/login', async (req: Request, res: Response) => {
    const { username, password } = req.body ?? {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      res.status(400).json({ error: 'Missing username or password' });
      return;
    }
    await authProvider.handleLogin(req, res, username, password);
  });

  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(mcpUrl);
  const bearerAuth = requireBearer({
    verifier: authProvider,
    resourceMetadataUrl,
  });

  app.post('/mcp', bearerAuth, async (req: Request, res: Response) => {
    const token = (req as Request & { auth?: { token: string } }).auth?.token;
    let sessionInfo: { session: OneBillSession; familyId?: string } | undefined;
    try {
      sessionInfo = token ? await authProvider.sessionFor(token) : undefined;
    } catch (err: unknown) {
      const isUnavailable =
        err instanceof UpstreamUnavailableError ||
        (err !== null && typeof err === 'object' && 'errorCode' in err && (err as { errorCode: unknown }).errorCode === 'temporarily_unavailable');
      if (isUnavailable) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ error: 'temporarily_unavailable' });
        return;
      }
      throw err;
    }

    if (!sessionInfo?.session) {
      // OneBill no longer accepts the session: the client must refresh or sign in again (RFC 6750).
      res.set(
        'WWW-Authenticate',
        `Bearer error="invalid_token", error_description="Session is no longer valid", resource_metadata="${resourceMetadataUrl}"`,
      );
      res.status(401).json({ error: 'invalid_token' });
      return;
    }

    const client = new OneBillClient({ ...config, session: sessionInfo.session });
    const server = createServer(client, {
      env,
      confirmation,
      onUpstream401: async () => {
        const refreshed = await authProvider.handleUpstream401(sessionInfo.familyId);
        return refreshed;
      },
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

    res.on('close', () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logger.error('MCP request failed', { error: String(err) });
      if (!res.headersSent) res.status(500).json({ error: 'internal_error' });
    }
  });

  // Stateless: there is no server-initiated stream to attach to.
  app.get('/mcp', bearerAuth, (_req: Request, res: Response) => {
    res.status(405).json({
      error: 'method_not_allowed',
      detail: 'This server is stateless; use POST /mcp. There is no SSE stream to subscribe to.',
    });
  });

  return { app, config, baseUrl };
}
