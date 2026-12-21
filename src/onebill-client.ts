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
import type {
  JsonValue,
  OneBillConfig,
  OneBillSession,
  PageOptions,
  SubscriberSearch,
} from './types.js';
import { OneBillError } from './types.js';
import { logger } from './utils/logger.js';

/** What OneBill's report parameters call "all": a URL-encoded `%`, sent literally as the page does. */
const ALL = '%25';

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
}

export class OneBillClient {
  private readonly http: AxiosInstance;
  private readonly config: OneBillConfig;
  private session?: OneBillSession;
  private readonly clock: () => number;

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
    logger.info('OneBill authentication succeeded', {
      username,
      expiresIn: data.expires_in,
    });
    return this.session;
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
    options: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {},
  ): Promise<T> {
    if (!path.startsWith('/')) path = `/${path}`;

    const query = options.query
      ? Object.entries(options.query)
          .filter(([, v]) => v !== undefined && v !== '')
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
          .join('&')
      : '';
    const url = query ? `${path}?${query}` : path;

    try {
      const response = await this.http.request({
        method,
        url,
        data: options.body,
        headers: this.headers(),
      });

      if (response.status < 200 || response.status >= 300) {
        throw new OneBillError(
          `OneBill ${method} ${path} failed with ${response.status}`,
          response.status,
          path,
          response.data,
        );
      }
      return response.data as T;
    } catch (err) {
      if (err instanceof OneBillError) throw err;
      const axiosErr = err as AxiosError;
      throw new OneBillError(
        `OneBill ${method} ${path} failed: ${axiosErr.message}`,
        axiosErr.response?.status,
        path,
        axiosErr.response?.data,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Subscribers
  // -------------------------------------------------------------------------

  /** One subscriber (a billing account) by its account number, e.g. "SR1707". */
  getSubscriber(accountNumber: string): Promise<JsonValue> {
    return this.request('GET', `/rest/SubscriberService/v1/subscribers/${encodeURIComponent(accountNumber)}`);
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

  /** One invoice rendered as xml or pdf. */
  getInvoice(invoiceNumber: string, contentType: 'xml' | 'pdf' = 'xml'): Promise<JsonValue> {
    return this.request('GET', `/rest/InvoiceService/v1/invoices/${encodeURIComponent(invoiceNumber)}`, {
      query: { contentType },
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
    return this.request('PUT', `/rest/InvoiceService/v1/invoices/${encodeURIComponent(invoiceNumber)}/modify`, {
      body: {
        modificationType,
        retainInvoiceNumber: retain.invoiceNumber ?? true,
        retainDueDate: retain.dueDate ?? isRegenerate,
        retainInvoiceDate: retain.invoiceDate ?? isRegenerate,
        retainAutoPayDate: retain.autoPayDate ?? isRegenerate,
        retainPreviousDue: retain.previousDue ?? isRegenerate,
      },
    });
  }

  /** Generate a bill for an account. Creates a real invoice. */
  generateBill(
    accountNumber: string,
    options: { billImmediately?: boolean; invoiceNumber?: string; billGroupId?: string } = {},
  ): Promise<JsonValue> {
    return this.request('POST', `/rest/SubscriberService/v1/subscribers/${encodeURIComponent(accountNumber)}/bill`, {
      body: {
        billImmediately: options.billImmediately !== false,
        invoiceNumber: options.invoiceNumber ?? '',
        billGroupId: options.billGroupId ?? '',
      },
    });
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
  // Reports
  // -------------------------------------------------------------------------

  /**
   * Run a OneBill report the way the web app does: the `ui-rest` gateway on the same host, with the
   * same bearer and tenant header as `/rest/`. This is the only non-`/rest/` path the client
   * reaches. It is always a report render: `isExportCall` is pinned false, so nothing is exported
   * or emailed, and the report name travels as data, never as part of the path.
   *
   * Parameters are the page's own `report_*` names. `%` means "all" and must be sent as the literal
   * `%25` the page sends, which is why the defaults below use it.
   */
  runReport(
    reportName: string,
    parameters: Record<string, string | number | boolean | null>,
  ): Promise<JsonValue> {
    return this.request('POST', '/ui-rest/GatewayService/report/displayReports', {
      body: {
        reportDTO: { reportName },
        reportParameterDTOLst: Object.entries(parameters).map(([parameterName, parameterValue]) => ({
          parameterName,
          parameterValue,
        })),
        isTriggerProcedure: true,
        isExportCall: false,
        isOneView: true,
      },
    });
  }

  /**
   * The Subscription Report for one account: every subscription with ProductCode, ProductName,
   * PricePlanCode (the USOC), PricePlanName, plan type, quantity, status, cost and recurring price.
   * `status`, `partner`, `sellerType` and `accountSubType` default to "all".
   */
  subscriptionReport(
    accountNumber: string,
    options: {
      startCount?: number;
      resultCount?: number;
      status?: string;
      includeCancelledProvisioning?: boolean;
    } = {},
  ): Promise<JsonValue> {
    return this.runReport('Subscription Report', {
      report_account_number: accountNumber,
      report_subscription_status: options.status ?? ALL,
      report_partner_filter: ALL,
      report_seller_type: ALL,
      report_partyRoleId: null,
      report_startCount: options.startCount ?? 0,
      report_resultCount: options.resultCount ?? 50,
      report_accountSubType: ALL,
      report_provisioningAttributesForCancelledPendingSubscriptions:
        options.includeCancelledProvisioning ?? false,
    });
  }
}
