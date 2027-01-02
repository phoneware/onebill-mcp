/**
 * Shared types.
 *
 * A deliberate note on shapes: OneBill publishes a developer guide but no
 * machine-readable spec, and its REST services return loosely-typed JSON that
 * varies by tenant configuration. We therefore type the *envelope* (what we
 * send, how we page, what an error looks like) and pass response bodies
 * through as `unknown`/`JsonValue` rather than inventing field-level
 * interfaces that would quietly rot. Tools shape what they need and no more.
 */

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** Credentials and addressing for one OneBill tenant. */
export interface OneBillConfig {
  /** e.g. https://app.onebillsoftware.com */
  host: string;
  clientId: string;
  clientSecret: string;
  /** X-OB-Tenant-Identifier; defaults to clientId when unset. */
  tenantId: string;
  /**
   * Optional `proxy_accountNumber`. OneBill lets one top-level login act on
   * behalf of a channel partner, which is how a dealer brand (TVC, Tech4Life)
   * is addressed without a separate credential. Unset means the tenant's own
   * top-level scope.
   */
  proxyAccountNumber?: string;
}

/** A user's OneBill session, obtained through the password grant. */
export interface OneBillSession {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms. Undefined when OneBill omits expires_in. */
  expiresAt?: number;
  username: string;
  /** OSS (device management) bearer, present only when OneBill accepted an OSS sign-in too. */
  ossAccessToken?: string;
}

export interface PageOptions {
  /** Zero-based offset. OneBill calls this startCount. */
  offset?: number;
  /** Page size. OneBill calls this resultCount. */
  limit?: number;
}

export interface SubscriberSearch extends PageOptions {
  query: string;
  /** OneBill searchBy field: companyName (default) or accountNumber. */
  by?: string;
  orderBy?: string;
  ascending?: boolean;
}

/** Fixed, data-free codes for why a tool refused; safe to write to logs, unlike the message. */
export type RefusalReason =
  | 'confirmation_expired'
  | 'confirmation_mismatch'
  | 'confirmation_already_used'
  | 'balance_confirmation_required'
  | 'account_check_refused'
  | 'oss_unavailable';

export class RefusalError extends Error {
  constructor(
    readonly reason: RefusalReason,
    message: string,
  ) {
    super(message);
    this.name = 'RefusalError';
  }
}

/** Error thrown for any non-2xx OneBill response. */
export class OneBillError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly path: string,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'OneBillError';
  }

  /** True when the upstream rejected our token and a re-auth may help. */
  get isAuthFailure(): boolean {
    return this.status === 401 || this.status === 403;
  }
}
