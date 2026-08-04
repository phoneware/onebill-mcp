/**
 * Token and client persistence.
 *
 * Cloud Run restarts, redeploys, and scales sideways. If issued tokens lived
 * only in memory, every release would log every connected client out, and a
 * mid-flow instance switch would break the OAuth handshake. Firestore is the
 * default in the hosted deployment; the in-memory store exists for tests and
 * local runs.
 */

import type { OneBillSession } from '../types.js';
import { logger } from '../utils/logger.js';

/** One issued MCP token and the OneBill session it fronts. */
export interface StoredToken {
  /** Token we issued to the MCP client. */
  accessToken: string;
  refreshToken: string;
  clientId: string;
  /** Epoch ms our token expires. */
  expiresAt: number;
  /** The upstream OneBill session this token speaks for. */
  session: OneBillSession;
}

export interface TokenStoreLike {
  get(accessToken: string): Promise<StoredToken | undefined>;
  getByRefreshToken(refreshToken: string): Promise<StoredToken | undefined>;
  set(token: StoredToken): Promise<void>;
  delete(accessToken: string): Promise<void>;
}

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

export class MemoryTokenStore implements TokenStoreLike {
  private byAccess = new Map<string, StoredToken>();
  private byRefresh = new Map<string, StoredToken>();

  async get(accessToken: string): Promise<StoredToken | undefined> {
    return this.byAccess.get(accessToken);
  }
  async getByRefreshToken(refreshToken: string): Promise<StoredToken | undefined> {
    return this.byRefresh.get(refreshToken);
  }
  async set(token: StoredToken): Promise<void> {
    this.byAccess.set(token.accessToken, token);
    this.byRefresh.set(token.refreshToken, token);
  }
  async delete(accessToken: string): Promise<void> {
    const existing = this.byAccess.get(accessToken);
    if (!existing) return;
    this.byAccess.delete(existing.accessToken);
    this.byRefresh.delete(existing.refreshToken);
  }
  get size(): number {
    return this.byAccess.size;
  }
}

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
// Firestore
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

export class FirestoreTokenStore implements TokenStoreLike {
  constructor(
    private readonly db: FirestoreLike,
    private readonly collectionName = 'onebill_mcp_tokens',
  ) {}

  async get(accessToken: string): Promise<StoredToken | undefined> {
    const snap = await this.db.collection(this.collectionName).doc(accessToken).get();
    return snap.exists ? (snap.data() as StoredToken) : undefined;
  }

  async getByRefreshToken(refreshToken: string): Promise<StoredToken | undefined> {
    const result = await this.db
      .collection(this.collectionName)
      .where('refreshToken', '==', refreshToken)
      .limit(1)
      .get();
    return result.empty ? undefined : (result.docs[0].data() as StoredToken);
  }

  async set(token: StoredToken): Promise<void> {
    await this.db.collection(this.collectionName).doc(token.accessToken).set(token);
  }

  async delete(accessToken: string): Promise<void> {
    await this.db.collection(this.collectionName).doc(accessToken).delete();
  }
}

export class FirestoreClientStore implements ClientStoreLike {
  constructor(
    private readonly db: FirestoreLike,
    private readonly collectionName = 'onebill_mcp_clients',
  ) {}

  async get(clientId: string): Promise<RegisteredClient | undefined> {
    const snap = await this.db.collection(this.collectionName).doc(clientId).get();
    return snap.exists ? (snap.data() as RegisteredClient) : undefined;
  }

  async set(client: RegisteredClient): Promise<void> {
    await this.db.collection(this.collectionName).doc(client.client_id).set(client);
  }
}

/**
 * Firestore when a project is configured, memory otherwise.
 *
 * Falling back rather than failing keeps `npm run serve` usable on a laptop
 * with no GCP credentials; the log line is the tell that tokens are ephemeral.
 */
export async function createStores(env: NodeJS.ProcessEnv = process.env): Promise<{
  tokens: TokenStoreLike;
  clients: ClientStoreLike;
}> {
  const project = env.GOOGLE_CLOUD_PROJECT ?? env.FIRESTORE_PROJECT_ID;
  if (!project) {
    logger.warn('No GOOGLE_CLOUD_PROJECT set; using in-memory token store (tokens die with this process)');
    return { tokens: new MemoryTokenStore(), clients: new MemoryClientStore() };
  }
  const { Firestore } = await import('@google-cloud/firestore');
  const db = new Firestore({ projectId: project }) as unknown as FirestoreLike;
  logger.info('Using Firestore token store', { project });
  return { tokens: new FirestoreTokenStore(db), clients: new FirestoreClientStore(db) };
}
