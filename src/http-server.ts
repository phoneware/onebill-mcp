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
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { OneBillClient } from './onebill-client.js';
import { createServer, SERVER_NAME, SERVER_VERSION } from './server.js';
import { OneBillAuthProvider } from './auth/onebill-auth-provider.js';
import { createStores } from './auth/stores.js';
import { readBaseUrl, readTenantConfig } from './config.js';
import { writesEnabled } from './tools/catalog.js';
import { logger } from './utils/logger.js';

export async function createApp(env: NodeJS.ProcessEnv = process.env) {
  const config = readTenantConfig(env);
  const baseUrl = readBaseUrl(env);
  const mcpUrl = new URL('/mcp', baseUrl);

  const { tokens, clients } = await createStores(env);
  const authProvider = new OneBillAuthProvider({ config, tokens, clients });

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
      writes: writesEnabled(env),
    });
  });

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

    const client = new OneBillClient({ ...config, session: stored.session });
    const server = createServer(client, env);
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
