/**
 * Token, client, and upstream grant persistence.
 *
 * Cloud Run restarts, redeploys, and scales sideways. Tokens live in Firestore
 * with family-tracked permanent refresh tokens, a 30-second concurrent retry window,
 * and upstream per-user session grants in {base}_upstream.
 */

import type { OneBillSession } from '../types.js';
import { logger } from '../utils/logger.js';
import type { BaseStoredToken, TokenLedger } from './kit/ledger.js';
import { MemoryTokenLedger } from './kit/ledger.js';
import { FirestoreTokenLedger } from './kit/firestore-ledger.js';
import type { UpstreamGrantStore } from './kit/upstream-grant.js';
import { MemoryUpstreamGrantStore, FirestoreUpstreamGrantStore } from './kit/upstream-grant.js';
import { StoreUnavailableError } from './kit/errors.js';
import { stripUndefined } from './kit/strip-undefined.js';

/** One issued MCP token and the OneBill session it fronts. */
export interface StoredToken extends BaseStoredToken {
  /** Token we issued to the MCP client. */
  accessToken: string;
  refreshToken: string;
  clientId: string;
  /** Epoch ms our token expires. */
  expiresAt: number;
  /** Optional refresh family identifier. */
  refreshFamilyId?: string;
  /** The upstream OneBill session this token speaks for (in-memory or legacy). */
  session?: OneBillSession;
}

export type TokenStoreLike = TokenLedger<StoredToken>;

export interface RegisteredClient {
  client_id: string;
  client_secret?: string;
  redirect_uris: string[];
  [key: string]: unknown;
}

export interface ClientStoreLike {
  get(clientId: string): Promise<RegisteredClient | undefined>;
  set(client: RegisteredClient): Promise<void>;
}

// ---------------------------------------------------------------------------
// In-memory
// ---------------------------------------------------------------------------

export class MemoryClientStore implements ClientStoreLike {
  private clients = new Map<string, RegisteredClient>();
  async get(clientId: string): Promise<RegisteredClient | undefined> {
    return this.clients.get(clientId);
  }
  async set(client: RegisteredClient): Promise<void> {
    this.clients.set(client.client_id, client);
  }
}

// ---------------------------------------------------------------------------
// Firestore Client Store (with stripUndefined fix & typed error mapping)
// ---------------------------------------------------------------------------

interface FirestoreLike {
  collection(path: string): {
    doc(id: string): {
      get(): Promise<{ exists: boolean; data(): unknown }>;
      set(data: unknown): Promise<unknown>;
      delete(): Promise<unknown>;
    };
    where(field: string, op: string, value: unknown): {
      limit(n: number): { get(): Promise<{ empty: boolean; docs: Array<{ data(): unknown }> }> };
    };
  };
}

export class FirestoreClientStore implements ClientStoreLike {
  constructor(
    private readonly db: FirestoreLike,
    private readonly collectionName = 'onebill_mcp_clients',
  ) {}

  async get(clientId: string): Promise<RegisteredClient | undefined> {
    try {
    const snap = await this.db.collection(this.collectionName).doc(clientId).get();
    return snap.exists ? (snap.data() as RegisteredClient) : undefined;
    } catch (err) {
      throw new StoreUnavailableError(err instanceof Error ? err.message : String(err));
    }
  }

  async set(client: RegisteredClient): Promise<void> {
    try {
      const clean = stripUndefined(client as Record<string, unknown>);
      await this.db.collection(this.collectionName).doc(client.client_id).set(clean);
    } catch (err) {
      throw new StoreUnavailableError(err instanceof Error ? err.message : String(err));
    }
  }
}

// ---------------------------------------------------------------------------
// Store Factory
// ---------------------------------------------------------------------------

export interface Stores {
  tokens: TokenLedger<StoredToken>;
  clients: ClientStoreLike;
  upstreamGrants: UpstreamGrantStore<OneBillSession>;
}

export async function createStores(env: NodeJS.ProcessEnv = process.env): Promise<Stores> {
  const project = env.GOOGLE_CLOUD_PROJECT ?? env.FIRESTORE_PROJECT_ID;
  if (!project) {
    logger.warn('No GOOGLE_CLOUD_PROJECT set; using in-memory token store (tokens die with this process)');
    return {
      tokens: new MemoryTokenLedger<StoredToken>(),
      clients: new MemoryClientStore(),
      upstreamGrants: new MemoryUpstreamGrantStore<OneBillSession>(),
    };
  }

  const { Firestore } = await import('@google-cloud/firestore');
  const db = new Firestore({ projectId: project, ignoreUndefinedProperties: true });
  logger.info('Using Firestore token store', { project });

  const collectionName = 'onebill_mcp_tokens';
  const upstreamCollectionName = `${collectionName}_upstream`;

  const tokens = new FirestoreTokenLedger<StoredToken>({
    db,
    collection: collectionName,
    legacy: {
      embeddedRefreshQuery: true,
      toToken: (raw) => {
        const session = raw.session as OneBillSession | undefined;
        return {
          accessToken: String(raw.accessToken ?? ''),
          refreshToken: String(raw.refreshToken ?? ''),
          clientId: String(raw.clientId ?? ''),
          expiresAt: Number(raw.expiresAt ?? 0),
          refreshFamilyId: raw.refreshFamilyId ? String(raw.refreshFamilyId) : undefined,
          session,
        };
      },
      toUpstream: (raw) => {
        const session = raw.session as OneBillSession | undefined;
        if (!session) return undefined;
        return {
          grant: session,
          expiresAt: session.expiresAt,
          updatedAt: Date.now(),
        };
      },
      upstreamCollection: upstreamCollectionName,
    },
  });

  const clients = new FirestoreClientStore(db as unknown as FirestoreLike);
  const upstreamGrants = new FirestoreUpstreamGrantStore<OneBillSession>({
    db,
    collection: upstreamCollectionName,
  });

  return { tokens, clients, upstreamGrants };
}
