// Copied from @phoneware/mcp-oauth-kit 1.0.0 (phoneware/monorepo packages/mcp-oauth-kit/src/upstream-grant.ts at 9e30af81cc69ed73bfc02cbd7ec1a85d05bcc701). Edit the canonical file, then re-copy.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Firestore } from '@google-cloud/firestore';
import {
  UpstreamRevokedError,
  UpstreamUnavailableError,
  classifyUpstreamTokenResponse,
  kitCodeOf,
} from './errors.js';
import { docId } from './firestore-ledger.js';
import { stripUndefined } from './strip-undefined.js';

export interface StoredUpstreamRecord<G> {
  grant: G;
  expiresAt?: number;
  leaseUntil?: number;
  leaseOwner?: string;
  updatedAt?: number;
}

export interface EnsureFreshOptions {
  force?: boolean;
  skewMs?: number;
  leaseMs?: number;
  waitMs?: number;
  pollIntervalMs?: number;
  now?: number;
}

export interface UpstreamGrantStore<G> {
  put(familyId: string, grant: G, expiresAt?: number): Promise<void>;
  get(familyId: string): Promise<StoredUpstreamRecord<G> | undefined>;
  delete(familyId: string): Promise<void>;
  ensureFresh(
    familyId: string,
    refresh: (currentGrant: G) => Promise<{ grant: G; expiresAt?: number }>,
    options?: EnsureFreshOptions,
  ): Promise<G>;
}

export class MemoryUpstreamGrantStore<G> implements UpstreamGrantStore<G> {
  private readonly records = new Map<string, StoredUpstreamRecord<G>>();
  private readonly nowProvider: () => number;

  constructor(opts?: { now?: () => number }) {
    this.nowProvider = opts?.now ?? Date.now;
  }

  async put(familyId: string, grant: G, expiresAt?: number): Promise<void> {
    this.records.set(familyId, {
      grant,
      expiresAt,
      updatedAt: this.nowProvider(),
    });
  }

  async get(familyId: string): Promise<StoredUpstreamRecord<G> | undefined> {
    return this.records.get(familyId);
  }

  async delete(familyId: string): Promise<void> {
    this.records.delete(familyId);
  }

  async ensureFresh(
    familyId: string,
    refresh: (currentGrant: G) => Promise<{ grant: G; expiresAt?: number }>,
    options?: EnsureFreshOptions,
  ): Promise<G> {
    const record = this.records.get(familyId);
    if (!record) {
      throw new UpstreamRevokedError('No upstream grant found for session');
    }

    const now = options?.now ?? this.nowProvider();
    const skewMs = options?.skewMs ?? 300_000;
    const force = options?.force ?? false;

    const isExpiring = !record.expiresAt || record.expiresAt - skewMs <= now;
    if (!force && !isExpiring) {
      return record.grant;
    }

    try {
      const refreshed = await refresh(record.grant);
      this.records.set(familyId, {
        grant: refreshed.grant,
        expiresAt: refreshed.expiresAt,
        updatedAt: now,
      });
      return refreshed.grant;
    } catch (err) {
      if (kitCodeOf(err)) throw err;
      const classification = classifyUpstreamTokenResponse(
        0,
        err instanceof Error ? err.message : String(err),
      );
      if (classification === 'definitive') {
        this.records.delete(familyId);
        throw new UpstreamRevokedError(err instanceof Error ? err.message : String(err));
      }
      if (record.expiresAt && record.expiresAt > now) {
        return record.grant;
      }
      throw new UpstreamUnavailableError(err instanceof Error ? err.message : String(err));
    }
  }
}

export class FirestoreUpstreamGrantStore<G> implements UpstreamGrantStore<G> {
  private readonly db: Firestore;
  private readonly collection: string;
  private readonly nowProvider: () => number;

  constructor(opts: { db: Firestore; collection: string; now?: () => number }) {
    this.db = opts.db;
    this.collection = opts.collection;
    this.nowProvider = opts.now ?? Date.now;
  }

  async put(familyId: string, grant: G, expiresAt?: number): Promise<void> {
    const docRef = this.db.collection(this.collection).doc(docId(familyId));
    await docRef.set(
      stripUndefined({
        grant,
        expiresAt,
        updatedAt: this.nowProvider(),
      }),
      { merge: true },
    );
  }

  async get(familyId: string): Promise<StoredUpstreamRecord<G> | undefined> {
    const snap = await this.db.collection(this.collection).doc(docId(familyId)).get();
    return snap.exists ? (snap.data() as StoredUpstreamRecord<G>) : undefined;
  }

  async delete(familyId: string): Promise<void> {
    await this.db.collection(this.collection).doc(docId(familyId)).delete();
  }

  async ensureFresh(
    familyId: string,
    refresh: (currentGrant: G) => Promise<{ grant: G; expiresAt?: number }>,
    options?: EnsureFreshOptions,
  ): Promise<G> {
    const docRef = this.db.collection(this.collection).doc(docId(familyId));
    const now = options?.now ?? this.nowProvider();
    const skewMs = options?.skewMs ?? 300_000;
    const leaseMs = options?.leaseMs ?? 30_000;
    const waitMs = options?.waitMs ?? 10_000;
    const pollIntervalMs = options?.pollIntervalMs ?? 100;
    const force = options?.force ?? false;
    const leaseOwner = randomUUID();

    const claimResult = await this.db.runTransaction(async (transaction) => {
      const snap = await transaction.get(docRef);
      if (!snap.exists) {
        throw new UpstreamRevokedError('No upstream grant found for session');
      }

      const current = snap.data() as StoredUpstreamRecord<G>;
      const isExpiring = !current.expiresAt || current.expiresAt - skewMs <= now;

      if (!force && !isExpiring) {
        return { status: 'fresh' as const, grant: current.grant };
      }

      const activeLease = current.leaseUntil && current.leaseUntil > now;
      if (activeLease) {
        return { status: 'leased' as const, current };
      }

      transaction.set(
        docRef,
        stripUndefined({
          ...current,
          leaseUntil: now + leaseMs,
          leaseOwner,
          updatedAt: now,
        }),
        { merge: true },
      );

      return { status: 'claimed' as const, grant: current.grant };
    });

    if (claimResult.status === 'fresh') {
      return claimResult.grant;
    }

    if (claimResult.status === 'leased') {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await sleep(pollIntervalMs);
        const checkSnap = await docRef.get();
        if (!checkSnap.exists) {
          throw new UpstreamRevokedError('Grant document deleted while awaiting refresh');
        }
        const checkData = checkSnap.data() as StoredUpstreamRecord<G>;
        const refreshedCommitted =
          !checkData.leaseUntil || (checkData.expiresAt && checkData.expiresAt - skewMs > Date.now());
        if (refreshedCommitted) {
          return checkData.grant;
        }
      }

      const fallbackSnap = await docRef.get();
      if (fallbackSnap.exists) {
        const fallbackData = fallbackSnap.data() as StoredUpstreamRecord<G>;
        if (fallbackData.expiresAt && fallbackData.expiresAt > now) {
          return fallbackData.grant;
        }
      }
      throw new UpstreamUnavailableError('Timed out waiting for upstream token refresh');
    }

    // claimResult.status === 'claimed': instance holds the lease
    try {
      const refreshed = await refresh(claimResult.grant);
      const commitNow = options?.now ?? this.nowProvider();

      await this.db.runTransaction(async (transaction) => {
        const snap = await transaction.get(docRef);
        if (!snap.exists) {
          throw new UpstreamRevokedError('Grant document deleted during refresh');
        }
        transaction.set(
          docRef,
          stripUndefined({
            grant: refreshed.grant,
            expiresAt: refreshed.expiresAt,
            leaseUntil: null,
            leaseOwner: null,
            updatedAt: commitNow,
          }),
          { merge: true },
        );
      });

      return refreshed.grant;
    } catch (err) {
      await docRef
        .update({
          leaseUntil: null,
          leaseOwner: null,
        })
        .catch(() => { });

      if (kitCodeOf(err)) throw err;

      const classification = classifyUpstreamTokenResponse(
        0,
        err instanceof Error ? err.message : String(err),
      );
      if (classification === 'definitive') {
        await this.delete(familyId);
        throw new UpstreamRevokedError(err instanceof Error ? err.message : String(err));
      }

      const snap = await docRef.get();
      if (snap.exists) {
        const data = snap.data() as StoredUpstreamRecord<G>;
        if (data.expiresAt && data.expiresAt > now) {
          return data.grant;
        }
      }

      throw new UpstreamUnavailableError(err instanceof Error ? err.message : String(err));
    }
  }
}
