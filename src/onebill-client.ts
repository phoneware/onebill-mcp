/**
 * OneBill REST client.
 *
 * Auth model, which is unusual enough to spell out: OneBill exposes an OAuth2
 * *password* grant at `/oauth/token`, where the password is sent as a lowercase
 * hex SHA-256 digest rather than plaintext, the client id/secret ride in the
 * query string, and every subsequent request carries an `X-OB-Tenant-Identifier`
 * header. Get any one of those wrong and the server answers a flat
 * `400 invalid_grant: Bad Credentials` with nothing to distinguish a bad
 * password from a bad tenant, so `authenticate()` fails loudly with the pieces
 * it used.
 *
 * The grant lives here and nowhere else. The MCP layer never sees a password:
 * it hands this client a username and password once, at login, and afterwards
 * carries only the opaque bearer OneBill issued.
 */

import axios, { AxiosError, type AxiosInstance, type AxiosRequestConfig, type Method } from 'axios';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  JsonValue,
  OneBillConfig,
  OneBillSession,
  PageOptions,
  SubscriberSearch,
} from './types.js';
import { OneBillError, RefusalError } from './types.js';
import { logger } from './utils/logger.js';

/** The most pages one all-pages read will fetch: a runaway loop must not hammer OneBill. */
export const MAX_PAGES = 40;

/** Maximum upstream binary document size, before base64 encoding. */
export const MAX_BINARY_BYTES = 5 * 1024 * 1024;

/**
 * The rows of one list response: the single top-level array in it. OneBill names that array per
 * endpoint (`invoice`, `order`, `subscriber`) and its `totalCount` is not reliable, so the array is
 * found by shape. More than one array, or none, means the rows cannot be identified safely.
 */
export function rowsOf(page: unknown): { key: string; rows: unknown[] } | undefined {
  if (page === null || typeof page !== 'object' || Array.isArray(page)) return undefined;
  const arrays = Object.entries(page).filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]));
  return arrays.length === 1 ? { key: arrays[0][0], rows: arrays[0][1] } : undefined;
}

/**
 * Read every page of a list. `startCount` is a row offset and a short page is the only dependable
 * end marker, so it stops at the first page with fewer rows than asked for. When a response has no
 * identifiable rows it returns that page untouched with `paging` saying so, rather than guessing.
 */
export async function readAllPages(
  fetchPage: (offset: number, limit: number) => Promise<JsonValue>,
  pageSize: number,
  start = 0,
): Promise<JsonValue> {
  let offset = start;
  let first: JsonValue | undefined;
  let key = '';
  const collected: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const response = await fetchPage(offset, pageSize);
    const found = rowsOf(response);
    if (!found) {
      if (first === undefined) {
        return { paging: 'rows could not be identified in the response, so only the first page was read', page: response };
      }
      break;
    }
    first ??= response;
    key = found.key;
    collected.push(...found.rows);
    if (found.rows.length < pageSize) {
      return { ...(first as Record<string, JsonValue>), [key]: collected as JsonValue[], paging: { pages: page, rows: collected.length, complete: true } };
    }
    offset += pageSize;
  }
  return {
    ...((first ?? {}) as Record<string, JsonValue>),
    [key]: collected as JsonValue[],
    paging: { pages: MAX_PAGES, rows: collected.length, complete: false, nextOffset: offset },
  };
}

/** OneBill answers a path the API token does not reach with its web login page, as HTTP 200. */
function isWebPage(body: unknown): boolean {
  if (typeof body !== 'string') return false;
  let rest = body.trimStart();
  // Leading comments are skipped one at a time: a single regex over them can backtrack exponentially.
  while (rest.startsWith('<!--')) {
    const end = rest.indexOf('-->');
    if (end < 0) return false;
    rest = rest.slice(end + 3).trimStart();
  }
  return /^<(?:!doctype\s+html|html)[\s>]/i.test(rest);
}

/**
 * The fields of one order element this client will send. An order here only adds new lines: changing or
 * cancelling an existing subscription needs its identifier, and OneBill has not confirmed how it behaves
 * (whether quantity is the new total or a difference, how it prorates). A request that asks for more is
 * refused rather than trimmed and sent.
 */
const ORDER_ELEMENT_FIELDS = [
  'type',
  'referenceId',
  'actionType',
  'quantity',
  'fulfilledDate',
  'term',
  'termMode',
  'shipAddId',
] as const;

export type OrderElement = Partial<Record<(typeof ORDER_ELEMENT_FIELDS)[number], string | number>> & {
  overrideCharge?: Array<{ chargeId: string | number; chargeType: string; amount: number }>;
};

/**
 * OneBill's order states: 1005 (Pending Billing) is the one its guide uses to place an order, and
 * the one Phoneware's ordering app sends in production. 1001 is a draft and 1002 a quote.
 */
const ORDER_STATE_PLACE = 1005;

/**
 * The order-level fields are fixed here and never come from the caller: the order is placed, and it
 * is not invoiced on the spot (billThisOrder false), so it lands on the next bill.
 */
function orderBody(accountNumber: string, elements: OrderElement[]): JsonValue {
  return {
    accountNumber,
    orderState: ORDER_STATE_PLACE,
    billThisOrder: false,
    orderElement: elements.map((element) => {
      const unsupported = Object.keys(element).filter(
        (key) => key !== 'overrideCharge' && !(ORDER_ELEMENT_FIELDS as readonly string[]).includes(key),
      );
      if (unsupported.length > 0) {
        throw new Error(`Order element fields not supported: ${unsupported.join(', ')}. Nothing was sent to OneBill.`);
      }
      if (element.actionType !== undefined && element.actionType !== 'New') {
        throw new Error(
          'Only actionType "New" is supported. Changing or cancelling an existing subscription has to be done in OneBill. Nothing was sent.',
        );
      }
      if (element.referenceId === undefined || !(Number(element.quantity) > 0)) {
        throw new Error('Each order element needs referenceId (the price plan ID) and a quantity above zero.');
      }
      if (typeof element.fulfilledDate !== 'string' || element.fulfilledDate.trim() === '') {
        throw new Error('Each order element needs fulfilledDate, the date billing starts. OneBill refuses an order without it.');
      }
      const out: Record<string, JsonValue> = {};
      for (const field of ORDER_ELEMENT_FIELDS) {
        const value = element[field];
        if (value !== undefined) out[field] = value;
      }
      out.actionType = 'New';
      if (Array.isArray(element.overrideCharge)) {
        out.overrideCharge = element.overrideCharge.map((c) => ({
          chargeId: c.chargeId,
          chargeType: c.chargeType,
          amount: c.amount,
        }));
      }
      return out;
    }),
  };
}

/** OneBill hashes passwords client-side; the wire never carries the plaintext. */
export function hashPassword(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

/**
 * What OneBill said went wrong. A structured OAuth body names itself. Anything else (a retired host
 * answering 405 or 404 in plain text, a gateway page) is reported as its HTTP status and first
 * line, so a wrong host or a dead endpoint never reads as "unknown error".
 */
function upstreamDetail(status: number, body: unknown): string {
  const structured = body as { error?: string; error_description?: string } | null | undefined;
  const named = structured?.error_description ?? structured?.error;
  if (typeof named === 'string' && named !== '') return named;
  const text = typeof body === 'string' ? body.trim().split('\n')[0].slice(0, 120) : '';
  return text === '' ? `HTTP ${status}` : `HTTP ${status}: ${text}`;
}

export interface OneBillClientOptions extends OneBillConfig {
  /** Reuse an existing session instead of logging in again. */
  session?: OneBillSession;
  timeoutMs?: number;
  /**
   * Axios adapter override. Tests inject one to assert on the exact request
   * OneBill would receive, which matters here: the auth call is easy to get
   * subtly wrong and the server's only complaint is "Bad Credentials".
   */
  adapter?: AxiosRequestConfig['adapter'];
  clock?: () => number;
  /** Wait between retries. Tests inject a no-op so a retry costs no wall-clock time. */
  sleep?: (ms: number) => Promise<void>;
}

/** Waits before each retry of a safe call: two retries, so three attempts in all. */
const RETRY_DELAYS_MS = [300, 1200];
/** The longest a Retry-After header can stretch one wait; an agent call should not hang for minutes. */
const MAX_RETRY_AFTER_MS = 5_000;

/** A failure worth another try: no answer at all (network, timeout), throttling, or a gateway hiccup. */
function isTransient(status: number | undefined): boolean {
  return status === undefined || status === 429 || status === 502 || status === 503 || status === 504;
}

function retryAfterMs(headers: unknown): number | undefined {
  const raw = (headers as Record<string, unknown> | undefined)?.['retry-after'];
  const seconds = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : NaN;
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : undefined;
}

/** What a OneBill in-band refusal looks like: HTTP 200 whose validationResponse says no. */
export function inBandRefusals(body: unknown): string[] {
  const validation = (body as { validationResponse?: { successful?: unknown; validationErrorInfo?: unknown } } | null)
    ?.validationResponse;
  if (validation === null || typeof validation !== 'object') return [];
  const info = Array.isArray(validation.validationErrorInfo) ? validation.validationErrorInfo : [];
  const lines = info.map((entry: { code?: unknown; message?: unknown }) =>
    [entry?.code, entry?.message].filter((part) => typeof part === 'string' && part !== '').join(' '),
  );
  if (lines.length > 0) return lines;
  return validation.successful === false ? ['validation failed with no detail'] : [];
}

export class OneBillClient {
  private readonly http: AxiosInstance;
  private readonly config: OneBillConfig;
  private session?: OneBillSession;
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: OneBillClientOptions) {
    this.config = {
      host: options.host.replace(/\/+$/, ''),
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      tenantId: options.tenantId || options.clientId,
      proxyAccountNumber: options.proxyAccountNumber,
    };
    this.session = options.session;
    this.clock = options.clock ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => delay(ms));
    this.http = axios.create({
      baseURL: this.config.host,
      timeout: options.timeoutMs ?? 30_000,
      // We handle status codes ourselves so errors carry the path and body.
      validateStatus: () => true,
      ...(options.adapter ? { adapter: options.adapter } : {}),
    });
  }

  /** The current session, if authenticated. */
  get currentSession(): OneBillSession | undefined {
    return this.session;
  }

  /** Update the active session in place (e.g. after a forced leased refresh on 401). */
  updateSession(session: OneBillSession): void {
    this.session = session;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-OB-Tenant-Identifier': this.config.tenantId,
      // Present only when acting for a channel partner; OneBill treats the
      // header's absence as "the tenant itself", not as an empty partner.
      ...(this.config.proxyAccountNumber
        ? { proxy_accountNumber: this.config.proxyAccountNumber }
        : {}),
      ...extra,
    };
    if (this.session?.accessToken) {
      headers.Authorization = `Bearer ${this.session.accessToken}`;
    }
    return headers;
  }

  // -------------------------------------------------------------------------
  // Authentication
  // -------------------------------------------------------------------------

  /**
   * Exchange a username and password for a OneBill session.
   *
   * `password` is the plaintext the user typed; it is hashed here and the
   * plaintext is never stored, logged, or returned.
   */
  async authenticate(username: string, password: string): Promise<OneBillSession> {
    const params = new URLSearchParams({
      grant_type: 'password',
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      username,
      password: hashPassword(password),
      scope: 'trust',
    });

    const response = await this.http.request({
      method: 'POST',
      url: `/oauth/token?${params.toString()}`,
      data: null,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-OB-Tenant-Identifier': this.config.tenantId,
      },
    });

    if (response.status < 200 || response.status >= 300) {
      const body = response.data as { error?: string; error_description?: string } | undefined;
      // OneBill returns invalid_client for a bad app credential and
      // invalid_grant for a bad user credential. Surfacing which one it was
      // saves an hour of guessing.
      const detail = upstreamDetail(response.status, body);
      throw new OneBillError(
        `OneBill authentication failed (${detail}). Tenant "${this.config.tenantId}", user "${username}".`,
        response.status,
        '/oauth/token',
        body,
      );
    }

    if (typeof response.data?.access_token !== 'string') {
      // Same rule as refresh: a 2xx answer without a bearer is a failure, never a session.
      throw new OneBillError('OneBill authentication returned no access token', 502, '/oauth/token', response.data);
    }

    const data = response.data as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
    };

    this.session = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: data.expires_in ? this.clock() + data.expires_in * 1000 : undefined,
      username,
    };
    const ossAccessToken = await this.ossSignIn(username, password);
    if (ossAccessToken) this.session.ossAccessToken = ossAccessToken;
    logger.info('OneBill authentication succeeded', {
      username,
      expiresIn: data.expires_in,
      oss: ossAccessToken !== undefined,
    });
    return this.session;
  }

  /**
   * OneBill OSS has its own sign-in (all three values base64, per its developer guide) and its own
   * token. Only the sign-in screen ever holds the password, so it is done here. A tenant or user
   * without OSS is normal and never fails the billing sign-in.
   */
  private async ossSignIn(username: string, password: string): Promise<string | undefined> {
    const encode = (value: string) => Buffer.from(value, 'utf8').toString('base64');
    try {
      const response = await this.http.request({
        method: 'POST',
        url: '/proactive/rest/authentication/login',
        data: { tenantId: encode(this.config.tenantId), username: encode(username), password: encode(password) },
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        timeout: 10_000,
        maxRedirects: 0,
      });
      const data = response.data as { status?: unknown; accessToken?: unknown } | undefined;
      return data?.status === 'Success' && typeof data.accessToken === 'string' && data.accessToken !== ''
        ? data.accessToken
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** True when there is a session and it is not past its expiry. */
  isSessionValid(skewMs = 30_000): boolean {
    if (!this.session?.accessToken) return false;
    if (!this.session.expiresAt) return true;
    return this.clock() + skewMs < this.session.expiresAt;
  }

  /**
   * Refresh the per-user OneBill session.
   *
   * Implements packages/onebill-client/src/client.ts:342-378 semantics:
   * 1. If no refresh token exists, throws an error.
   * 2. Preserves existing refresh token if response omits refresh_token.
   * 3. Sets expiresAt if expires_in is returned. If unknown, expiresAt remains undefined.
   */
  async refresh(currentSession?: OneBillSession): Promise<OneBillSession> {
    const session = currentSession ?? this.session;
    if (!session?.refreshToken) {
      throw new OneBillError(
        `Cannot refresh OneBill session without a refresh token for user "${session?.username ?? "unknown"}".`,
        400,
        "/oauth/token",
        { error: "invalid_grant", error_description: "Missing refresh token" },
      );
    }

    const params = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      refresh_token: session.refreshToken,
    });

    const response = await this.http.request({
      method: "POST",
      url: `/oauth/token?${params.toString()}`,
      data: null,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-OB-Tenant-Identifier": this.config.tenantId,
      },
    });

    if (response.status < 200 || response.status >= 300) {
      const body = response.data as { error?: string; error_description?: string } | undefined;
      const detail = upstreamDetail(response.status, body);
      throw new OneBillError(
        `OneBill refresh failed (${detail}). Tenant "${this.config.tenantId}", user "${session.username}".`,
        response.status,
        "/oauth/token",
        body,
      );
    }

    if (typeof response.data?.access_token !== 'string') {
      // A 2xx answer without a bearer is a failure, never a session. Keeping the body lets a refusal
      // carried in a 200 classify as one. 502 keeps a bodiless answer transient.
      throw new OneBillError('OneBill refresh returned no access token', 502, '/oauth/token', response.data);
    }

    const data = response.data as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
    };

    const newSession: OneBillSession = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? session.refreshToken,
      expiresAt: data.expires_in ? this.clock() + data.expires_in * 1000 : undefined,
      username: session.username,
    };

    // The refresh grant is billing only; the OSS token from sign-in rides along unchanged.
    if (session.ossAccessToken) newSession.ossAccessToken = session.ossAccessToken;
    this.session = newSession;
    logger.info("OneBill session refresh succeeded", {
      username: newSession.username,
      expiresIn: data.expires_in,
    });
    return newSession;
  }

  // -------------------------------------------------------------------------
  // Raw request plumbing
  // -------------------------------------------------------------------------

  /**
   * Issue a request against a OneBill REST path.
   *
   * Exposed because OneBill's surface is wider than any curated catalog and
   * varies per tenant; `call_onebill_api` uses this for GETs that no named
   * tool covers.
   */
  async request<T = JsonValue>(
    method: Method,
    path: string,
    options: {
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      /** A POST that only reads (an order validation), so a transient failure may be retried like a GET. */
      idempotent?: boolean;
      /** Use the OSS token, with OSS's tenant-prefixed authorization format. */
      ossAuth?: boolean;
      /** Preserve binary document bytes for an MCP embedded resource. */
      binary?: boolean;
    } = {},
  ): Promise<T> {
    if (!path.startsWith('/')) path = `/${path}`;
    if (options.ossAuth && !this.session?.ossAccessToken) {
      throw new RefusalError('oss_unavailable',
        'OneBill did not accept this sign-in for OSS (device management). Nothing was sent. Reconnect once OneBill grants the user OSS access.');
    }

    const query = options.query
      ? Object.entries(options.query)
          .filter(([, v]) => v !== undefined && v !== '')
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
          .join('&')
      : '';
    const url = query ? `${path}?${query}` : path;

    // Only reads are retried. Repeating a payment or an order after an ambiguous failure could
    // apply it twice, so a write gets exactly one attempt.
    const retryable = method.toUpperCase() === 'GET' || options.idempotent === true;
    const attempts = retryable ? RETRY_DELAYS_MS.length + 1 : 1;

    for (let attempt = 1; ; attempt++) {
      let failure: OneBillError;
      let waitMs: number | undefined;
      try {
        const response = await this.http.request({
          method,
          url,
          data: options.body,
          headers: options.ossAuth
            ? { ...this.headers(), Authorization: `${this.config.tenantId} ${this.session!.ossAccessToken}` }
            : this.headers(),
          timeout: retryable ? undefined : 120_000,
          ...(!retryable ? { maxRedirects: 0 } : {}),
          ...(options.binary ? { responseType: 'arraybuffer', maxContentLength: MAX_BINARY_BYTES } : {}),
        });
        const ok = response.status >= 200 && response.status < 300;
        if (ok && options.binary) {
          const bytes = Buffer.from(response.data);
          if (bytes.length > MAX_BINARY_BYTES) {
            throw new OneBillError('OneBill binary response exceeds the 5 MiB limit', response.status, path);
          }
          const header = response.headers['content-type'];
          const mimeType = typeof header === 'string' ? header.split(';', 1)[0].trim().toLowerCase() : 'application/octet-stream';
          if (mimeType === 'text/html' || isWebPage(bytes.subarray(0, 1024).toString('utf8'))) {
            throw new OneBillError('OneBill returned a web page, not a document', response.status, path);
          }
          if (!['application/pdf', 'application/octet-stream'].includes(mimeType) ||
              !bytes.subarray(0, 4).equals(Buffer.from('%PDF'))) {
            throw new OneBillError('OneBill returned an invalid PDF document', response.status, path);
          }
          return { __onebillResource: { mimeType, base64: bytes.toString('base64') } } as T;
        }
        // A web page is never data: it is kilobytes of markup that would read as an answer.
        const webPage = isWebPage(response.data);
        // A subscriber response must be structured so the MCP output filter can
        // remove credentials. Never pass an opaque subscriber body through.
        const subscriberPath = /subscribers?/i.test(decodeURIComponent(path));
        if (ok && !webPage && subscriberPath && typeof response.data === 'string') {
          throw new OneBillError('OneBill returned an unstructured subscriber response', response.status, path);
        }
        if (ok && !webPage) return response.data as T;
        failure = new OneBillError(
          ok
            ? `OneBill ${method} ${path} answered with a web page, not data. The API token does not reach this path.`
            : `OneBill ${method} ${path} failed with ${response.status}`,
          response.status,
          path,
          options.binary || webPage || (subscriberPath && typeof response.data === 'string') ? undefined : response.data,
        );
        waitMs = retryAfterMs(response.headers);
      } catch (err) {
        if (err instanceof OneBillError) throw err;
        const axiosErr = err as AxiosError;
        failure = new OneBillError(
          `OneBill ${method} ${path} failed: ${axiosErr.message}`,
          axiosErr.response?.status,
          path,
          options.binary ? undefined : axiosErr.response?.data,
        );
      }
      if (attempt >= attempts || !isTransient(failure.status)) throw failure;
      const delay = waitMs ?? RETRY_DELAYS_MS[attempt - 1];
      logger.warn('OneBill call failed transiently; retrying', { method, status: failure.status, attempt });
      await this.sleep(delay);
    }
  }

  /**
   * A write whose HTTP 200 can still be a refusal: OneBill reports validation failures inside the
   * body. Without this a rejected payment or order reads as success to the model.
   */
  private async write<T = JsonValue>(
    method: Method,
    path: string,
    body: unknown,
  ): Promise<T> {
    const response = await this.request<T>(method, path, { body });
    const refusals = inBandRefusals(response);
    // Every successful write answers status "OK"; anything else is a refusal, even with no detail.
    const status = (response as { status?: unknown } | null)?.status;
    if (refusals.length === 0 && typeof status === 'string' && status !== 'OK' && status !== 'Success') {
      refusals.push(`status ${status}`);
    }
    if (refusals.length > 0) {
      throw new OneBillError(`OneBill refused ${method} ${path}: ${refusals.join('; ')}`, 200, path, response);
    }
    return response;
  }

  // -------------------------------------------------------------------------
  // Subscribers
  // -------------------------------------------------------------------------

  /** One subscriber (a billing account) by its account number, a plain number as returned by find_subscriber. */
  getSubscriber(accountNumber: string): Promise<JsonValue> {
    return this.request('GET', `/rest/SubscriberService/v1/subscribers/${encodeURIComponent(accountNumber)}`);
  }

  /** The configured OneBill tenant, used in OSS device-list paths. */
  get tenantId(): string {
    return this.config.tenantId;
  }

  /**
   * Search subscribers. `by` selects the OneBill field to match against. On the current OneBill
   * host `companyName` matches a partial, case-insensitive name and `accountNumber` matches
   * exactly, while `accountName` matches nothing. A `fieldType` parameter makes the endpoint
   * answer 404, so it is not sent.
   */
  searchSubscribers(search: SubscriberSearch): Promise<JsonValue> {
    return this.request('GET', '/rest/SubscriberService/v1/subscribers', {
      query: {
        searchString: search.query,
        searchBy: search.by ?? 'companyName',
        orderBy: search.orderBy ?? 'accountName',
        ascending: search.ascending !== false,
        countRequired: true,
        startCount: search.offset ?? 0,
        resultCount: search.limit ?? 10,
      },
    });
  }

  /** One page of every account, unfiltered. A search with an empty term answers with no rows. */
  listSubscribers(page: Required<PageOptions>): Promise<JsonValue> {
    return this.request('GET', '/rest/SubscriberService/v1/subscribers', {
      query: { startCount: page.offset, resultCount: page.limit },
    });
  }

  /** Documents attached to a subscriber: invoices, statements, notices. */
  getSubscriberDocuments(accountNumber: string): Promise<JsonValue> {
    return this.request(
      'GET',
      `/rest/SubscriberService/v1/subscribers/${encodeURIComponent(accountNumber)}/documents`,
    );
  }

  // -------------------------------------------------------------------------
  // Invoices
  // -------------------------------------------------------------------------

  /** Invoices for one account, newest first as OneBill returns them. */
  getInvoices(accountNumber: string, page: PageOptions = {}): Promise<JsonValue> {
    return this.request('GET', '/rest/InvoiceService/v1/invoices', {
      query: {
        accountNumber,
        startCount: page.offset ?? 0,
        resultCount: page.limit ?? 10,
      },
    });
  }

  /**
   * One page of every account's invoices dated `fromDate` to `toDate` (YYYY-MM-DD, both inclusive).
   * The filter is not in the developer guide, and OneBill ignores it unless both ends are given.
   */
  getInvoicesByDate(fromDate: string, toDate: string, page: Required<PageOptions>): Promise<JsonValue> {
    return this.request('GET', '/rest/InvoiceService/v1/invoices', {
      query: { fromDate, toDate, startCount: page.offset, resultCount: page.limit },
    });
  }

  /** The newest invoices on the tenant, OneBill's own order. */
  getLatestInvoices(limit: number): Promise<JsonValue> {
    return this.request('GET', '/rest/InvoiceService/v1/invoices', { query: { startCount: 0, resultCount: limit } });
  }

  /** One invoice as a document (`pdf`) or as its structured detail (`json`). */
  getInvoice(invoiceNumber: string, contentType: 'pdf' | 'json' = 'json'): Promise<JsonValue> {
    return this.request('GET', `/rest/InvoiceService/v1/invoices/${encodeURIComponent(invoiceNumber)}`, {
      query: { contentType },
      binary: contentType === 'pdf',
    });
  }

  /**
   * Reprint or regenerate an invoice.
   *
   * Both are real, customer-visible operations: depending on tenant
   * configuration a reprint can re-send the invoice email, and a regenerate
   * rebuilds the document from current data. Neither is a read.
   */
  modifyInvoice(
    invoiceNumber: string,
    modificationType: 'reprint' | 'regenerate',
    retain: {
      invoiceNumber?: boolean;
      dueDate?: boolean;
      invoiceDate?: boolean;
      autoPayDate?: boolean;
      previousDue?: boolean;
    } = {},
  ): Promise<JsonValue> {
    // Reprint defaults to preserving only the number; regenerate preserves the
    // whole envelope so the customer sees the same dates on a corrected bill.
    const isRegenerate = modificationType === 'regenerate';
    return this.write('PUT', `/rest/InvoiceService/v1/invoices/${encodeURIComponent(invoiceNumber)}/modify`, {
      modificationType,
      retainInvoiceNumber: retain.invoiceNumber ?? true,
      retainDueDate: retain.dueDate ?? isRegenerate,
      retainInvoiceDate: retain.invoiceDate ?? isRegenerate,
      retainAutoPayDate: retain.autoPayDate ?? isRegenerate,
      retainPreviousDue: retain.previousDue ?? isRegenerate,
    });
  }

  /** Generate a bill for an account. Creates a real invoice. */
  generateBill(
    accountNumber: string,
    options: { billImmediately?: boolean; invoiceNumber?: string; billGroupId?: string } = {},
  ): Promise<JsonValue> {
    return this.write('POST', `/rest/SubscriberService/v1/subscribers/${encodeURIComponent(accountNumber)}/bill`, {
      billImmediately: options.billImmediately !== false,
      ...(options.invoiceNumber === undefined ? {} : { invoiceNumber: options.invoiceNumber }),
      ...(options.billGroupId === undefined ? {} : { billGroupId: options.billGroupId }),
    });
  }

  /**
   * Record a payment received outside OneBill. Account-level or invoice-level, never both, because
   * OneBill applies an account-level payment to the oldest open invoice and an invoice-level one to
   * exactly that invoice. Only CASH and ECHECK are accepted: CC and DIRECT DEBIT can drive a charge
   * through a payment gateway, which is not what "record this check" means.
   */
  postPayment(payment: {
    method: 'CASH' | 'ECHECK';
    amount: number;
    accountNumber?: string;
    invoiceNumber?: string;
    date?: string;
    description?: string;
    referenceNumber?: string;
  }): Promise<JsonValue> {
    if ((payment.accountNumber === undefined) === (payment.invoiceNumber === undefined)) {
      throw new Error('Pass exactly one of account_number (account-level) or invoice_number (invoice-level)');
    }
    if (!Number.isFinite(payment.amount) || payment.amount <= 0) {
      throw new Error('"amount" must be a positive number');
    }
    return this.write('POST', '/rest/PaymentService/v1/payment', {
      paymentMethod: payment.method,
      paymentAmount: payment.amount,
      ...(payment.accountNumber === undefined ? {} : { accountNumber: payment.accountNumber }),
      ...(payment.invoiceNumber === undefined ? {} : { invoiceNumber: payment.invoiceNumber }),
      ...(payment.date === undefined ? {} : { paymentDate: payment.date }),
      ...(payment.description === undefined ? {} : { description: payment.description }),
      ...(payment.referenceNumber === undefined ? {} : { referenceNumber: payment.referenceNumber }),
    });
  }

  // -------------------------------------------------------------------------
  // Order elements: subscription adds, changes and cancellations
  // -------------------------------------------------------------------------

  /**
   * Validate an order without saving it: OneBill's guide says this call commits nothing. The body is
   * the same one createOrder sends, rebuilt from a closed list of element fields. OneBill answers
   * HTTP 200 with the refusals in `validationResponse`.
   */
  async validateOrder(accountNumber: string, elements: OrderElement[]): Promise<JsonValue> {
    return this.request('POST', '/rest/OrderService/v1/order/validate', {
      body: orderBody(accountNumber, elements),
      idempotent: true,
    });
  }

  /** Place an order. The caller validates first; this sends the same closed-field body to the order service. */
  async createOrder(accountNumber: string, elements: OrderElement[]): Promise<JsonValue> {
    return this.write('POST', '/rest/OrderService/v1/order', orderBody(accountNumber, elements));
  }

  // -------------------------------------------------------------------------
  // Orders
  // -------------------------------------------------------------------------

  /** Orders, optionally narrowed to one account. */
  async getOrders(accountNumber: string | undefined, page: PageOptions = {}): Promise<JsonValue> {
    if (accountNumber !== undefined && (typeof accountNumber !== 'string' || accountNumber.trim() === '')) {
      throw new Error('The account number must be a non-empty string');
    }
    const response = await this.request('GET', '/rest/OrderService/v1/orders', {
      query: {
        searchBy: accountNumber === undefined ? undefined : 'accountNumber',
        searchString: accountNumber,
        startCount: page.offset ?? 0,
        resultCount: page.limit ?? 10,
      },
    });
    if (accountNumber === undefined) return response;

    if (response === null || typeof response !== 'object' || Array.isArray(response) ||
        response.status !== 'OK' ||
        Object.keys(response).some(key => !['totalCount', 'startCount', 'endCount', 'status', 'order', 'validationResponse'].includes(key)) ||
        typeof response.totalCount !== 'number' || !Number.isInteger(response.totalCount) || response.totalCount < 0) {
      throw new Error('OneBill returned an ambiguous account order response');
    }
    const validation = response.validationResponse;
    if (validation !== undefined &&
        (validation === null || typeof validation !== 'object' || Array.isArray(validation) || validation.successful !== true)) {
      throw new Error('OneBill rejected the account order search');
    }
    const orders = response.order;
    if (orders === undefined && response.totalCount === 0) return response;
    if (!Array.isArray(orders) || orders.length > response.totalCount) {
      throw new Error('OneBill returned an ambiguous account order response');
    }
    if (orders.some(order => order === null || typeof order !== 'object' || Array.isArray(order) || order.accountNumber !== accountNumber)) {
      throw new Error('OneBill returned an order whose account could not be verified');
    }
    return response;
  }

  // -------------------------------------------------------------------------
  // Users
  // -------------------------------------------------------------------------

  getUser(userName: string): Promise<JsonValue> {
    return this.request('GET', `/rest/UserService/v1/users/${encodeURIComponent(userName)}`);
  }

  searchUsers(by: 'userName' | 'userRole', value: string): Promise<JsonValue> {
    return this.request('GET', '/rest/UserService/v1/users', {
      query: { searchBy: by, searchString: value },
    });
  }

  getUserRoles(): Promise<JsonValue> {
    return this.request('GET', '/rest/UserService/v1/users/roles');
  }

  // -------------------------------------------------------------------------
  // Subscriptions
  // -------------------------------------------------------------------------

  /** Every subscription on an account, with its state, quantity and service attributes. No codes or prices. */
  getSubscriptions(accountNumber: string): Promise<JsonValue> {
    return this.request('GET', `/rest/SubscriberService/v1/subscribers/${encodeURIComponent(accountNumber)}/subscriptions`);
  }
}
