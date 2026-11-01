// Copied from @phoneware/mcp-oauth-kit 1.0.0 (phoneware/monorepo packages/mcp-oauth-kit/test-support/reference-server.ts at 9e30af81cc69ed73bfc02cbd7ec1a85d05bcc701). Edit the canonical file, then re-copy.
import { randomBytes, randomUUID } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import type { Server } from 'node:http';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  type BaseStoredToken,
  type TokenLedger,
  DEFAULT_ACCESS_TOKEN_TTL_MS,
} from '../src/ledger.js';
import { requireBearer } from '../src/bearer.js';
import { adoptClientMiddleware } from '../src/adopt-client.js';
import { toTokenEndpointError } from '../src/errors.js';
import { InvalidGrantError, InvalidRequestError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

export interface ReferenceTestToken extends BaseStoredToken {
  email?: string;
  scopes?: string[];
}

export class MemoryClientsStore implements OAuthRegisteredClientsStore {
  private readonly clients = new Map<string, OAuthClientInformationFull>();

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    return this.clients.get(clientId);
  }

  async registerClient(
    client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'> & {
      client_id?: string;
    },
  ): Promise<OAuthClientInformationFull> {
    const clientId = client.client_id ?? randomUUID();
    const full: OAuthClientInformationFull = {
      ...client,
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
    this.clients.set(clientId, full);
    return full;
  }
}

export type MutationVariant =
  | 'none'
  | 'verify-deletes-refresh'
  | 'no-retry-window'
  | 'plain-error-on-store-failure';

export interface ReferenceServerOptions {
  ledger: TokenLedger<ReferenceTestToken>;
  clientsStore?: OAuthRegisteredClientsStore;
  now?: () => number;
  variant?: MutationVariant;
  resourceMetadataUrl?: string;
  allowlist?: string[] | (() => string[] | undefined);
  onStoreOutageCheck?: () => void;
}

export interface RunningReferenceServer {
  url: string;
  port: number;
  close: () => Promise<void>;
  clientsStore: OAuthRegisteredClientsStore;
}

export async function createReferenceServer(
  opts: ReferenceServerOptions,
): Promise<RunningReferenceServer> {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  const nowFn = opts.now ?? Date.now;
  const clientsStore = opts.clientsStore ?? new MemoryClientsStore();
  const authCodes = new Map<string, { clientId: string; redirectUri: string; email: string }>();

  // Adoption middleware on /authorize
  app.get(
    '/authorize',
    adoptClientMiddleware({
      clientsStore,
      serverName: 'Reference Server',
      redirectAllowlist: [
        'http://127.0.0.1:9099/callback',
        'https://claude.ai/api/mcp/auth_callback',
        'https://claude.com/api/mcp/auth_callback',
      ],
    }),
    (req: Request, res: Response): void => {
      const clientId = String(req.query.client_id ?? '');
      const redirectUri = String(req.query.redirect_uri ?? '');
      const state = String(req.query.state ?? '');

      const code = `code_${randomBytes(16).toString('hex')}`;
      const email = String(req.query.login_hint ?? 'user@example.com');
      authCodes.set(code, {
        clientId,
        redirectUri,
        email,
      });

      const redirectUrl = new URL(redirectUri);
      redirectUrl.searchParams.set('code', code);
      if (state) {
        redirectUrl.searchParams.set('state', state);
      }
      res.redirect(302, redirectUrl.href);
    },
  );

  // Client registration
  app.post('/register', async (req: Request, res: Response): Promise<void> => {
    try {
      const registered = await clientsStore.registerClient!(req.body as never);
      res.status(201).json(registered);
    } catch (err) {
      res.status(400).json({ error: 'invalid_client_metadata', error_description: String(err) });
    }
  });

  // Token endpoint
  app.post('/token', async (req: Request, res: Response): Promise<void> => {
    try {
      if (opts.onStoreOutageCheck) {
        if (opts.variant === 'plain-error-on-store-failure') {
          // Mutated variant 3: throws plain unhandled Error instead of StoreUnavailableError
          try {
            opts.onStoreOutageCheck();
          } catch {
            throw new Error('Database connection failed unhandled');
          }
        } else {
          opts.onStoreOutageCheck();
        }
      }

      const grantType = String(req.body.grant_type ?? '');
      const clientId = String(req.body.client_id ?? '');

      if (grantType === 'authorization_code') {
        const code = String(req.body.code ?? '');
        const record = authCodes.get(code);
        if (!record || record.clientId !== clientId) {
          throw new InvalidGrantError('Invalid or expired authorization code');
        }
        authCodes.delete(code);

        const accessToken = `at_${randomBytes(24).toString('hex')}`;
        const refreshToken = `rt_${randomBytes(24).toString('hex')}`;
        const expiresAt = nowFn() + DEFAULT_ACCESS_TOKEN_TTL_MS;

        const tokenObj: ReferenceTestToken = {
          accessToken,
          refreshToken,
          clientId,
          expiresAt,
          scopes: ['read', 'write'],
          email: record.email,
        };

        await opts.ledger.issue(tokenObj);

        res.status(200).json({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: refreshToken,
          scope: 'read write',
        });
        return;
      }

      if (grantType === 'refresh_token') {
        const oldRefreshToken = String(req.body.refresh_token ?? '');
        if (!oldRefreshToken) {
          throw new InvalidRequestError('Missing refresh_token');
        }

        // Allowlist check if enabled
        const currentAllowlist =
          typeof opts.allowlist === 'function' ? opts.allowlist() : opts.allowlist;
        if (currentAllowlist) {
          const lookup = await opts.ledger.lookupRefresh(oldRefreshToken, clientId, nowFn());
          if (lookup.status === 'active' && lookup.token.email) {
            if (!currentAllowlist.includes(lookup.token.email)) {
              await opts.ledger.revokeFamily(lookup.familyId);
              throw new InvalidGrantError('User is no longer on allowlist');
            }
          }
        }

        // Mutated variant 2: no retry window (defect B)
        if (opts.variant === 'no-retry-window') {
          const lookup = await opts.ledger.lookupRefresh(oldRefreshToken, clientId, nowFn());
          if (lookup.status === 'retry' || lookup.status === 'replay') {
            throw new InvalidGrantError('Refresh token already consumed (no retry window)');
          }
        }

        const newAccessToken = `at_${randomBytes(24).toString('hex')}`;
        const newRefreshToken = `rt_${randomBytes(24).toString('hex')}`;
        const expiresAt = nowFn() + DEFAULT_ACCESS_TOKEN_TTL_MS;

        const replacement: ReferenceTestToken = {
          accessToken: newAccessToken,
          refreshToken: newRefreshToken,
          clientId,
          expiresAt,
          scopes: ['read', 'write'],
          email: 'user@example.com',
        };

        const rotation = await opts.ledger.rotate(
          oldRefreshToken,
          replacement,
          clientId,
          nowFn(),
        );

        if (rotation.status === 'missing' || rotation.status === 'replay') {
          throw new InvalidGrantError('Invalid, revoked or expired refresh token');
        }

        const issued = rotation.token;
        const remainingSeconds = Math.max(1, Math.floor((issued.expiresAt - nowFn()) / 1000));

        res.status(200).json({
          access_token: issued.accessToken,
          token_type: 'Bearer',
          expires_in: remainingSeconds,
          refresh_token: issued.refreshToken,
          scope: 'read write',
        });
        return;
      }

      throw new InvalidRequestError(`Unsupported grant_type: ${grantType}`);
    } catch (err) {
      if (opts.variant === 'plain-error-on-store-failure' && err instanceof Error && err.message.includes('Database connection failed unhandled')) {
        // Unhandled 500 error in mutated variant 3
        res.status(500).json({ error: 'internal_server_error' });
        return;
      }
      const oauthErr = toTokenEndpointError(err);
      res.status(400).json(oauthErr.toResponseObject());
    }
  });

  // Protected /mcp endpoint
  const verifier = {
    async verifyAccessToken(token: string) {
      if (opts.onStoreOutageCheck) {
        try {
          opts.onStoreOutageCheck();
        } catch (err) {
          if (opts.variant === 'plain-error-on-store-failure') {
            throw new Error('Database is unavailable');
          }
          throw err;
        }
      }
      const stored = await opts.ledger.getByAccessToken(token);
      if (!stored) {
        throw new Error('invalid_token: unknown access token');
      }

      // Mutated variant 1: verifyAccessToken deletes the refresh token when access token expires!
      if (opts.variant === 'verify-deletes-refresh' && stored.expiresAt <= nowFn()) {
        await opts.ledger.revokeByToken(stored.refreshToken);
      }

      return {
        token,
        clientId: stored.clientId,
        scopes: stored.scopes ?? [],
        expiresAt: stored.expiresAt,
        extra: { email: stored.email },
      };
    },
  };

  app.post(
    '/mcp',
    requireBearer({
      verifier,
      resourceMetadataUrl: opts.resourceMetadataUrl ?? 'https://reference.example.com/.well-known/oauth-protected-resource',
      now: nowFn,
    }),
    (req: Request, res: Response): void => {
      res.status(200).json({
        jsonrpc: '2.0',
        id: (req.body as { id?: number })?.id ?? 1,
        result: {
          tools: [
            {
              name: 'ping',
              description: 'Ping tool',
              inputSchema: { type: 'object' },
            },
          ],
        },
      });
    },
  );

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    port,
    clientsStore,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
