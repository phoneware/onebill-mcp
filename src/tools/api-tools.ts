import { inBandRefusals, type OneBillClient } from '../onebill-client.js';
import type { JsonValue, OneBillSession } from '../types.js';
import { OneBillError } from '../types.js';
import { logger } from '../utils/logger.js';
import { createHash } from 'node:crypto';
import { OPERATIONS, lookupOperation, searchOperations, buildOperationPath, type ApiOperation } from '../api/catalog.js';
import { accountCheck } from '../api/account-check.js';
import { redactSensitive, validateWriteInput, validateFreeTextReason } from '../api/redact.js';
import type { ConfirmationService } from '../api/confirmation.js';
import type { ToolDefinition } from './catalog.js';

const text = (description: string) => ({ type: 'string', description });
const object = (description: string) => ({ type: 'object', description });
const properties = {
  operation_id: text('Exact operation ID returned by search_onebill_api.'),
  path_params: object('Values for the operation path parameters.'),
  query: object('OneBill query parameters.'),
  body: { description: 'Request body, when applicable.' },
};
const writeProperties = {
  ...properties,
  reason: text('Reason for this change. Do not include passwords or financial account numbers.'),
  confirm_billing_risk: { type: 'boolean', description: 'Explicitly confirm closing an account with a balance due or possible recurring charges.' },
};

/** Parse string-encoded JSON once and dispatch only the validated canonical value. */
function canonicalBody(body: JsonValue | undefined): JsonValue | undefined {
  if (typeof body !== 'string') return body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error('Request bodies must be valid JSON.');
  }
  if (typeof parsed === 'string') throw new Error('A JSON string cannot be used as a request body.');
  return parsed as JsonValue;
}

function requestArgs(client: OneBillClient, args: Record<string, JsonValue>, operation: ApiOperation) {
  const params = args.path_params ?? {};
  if (!params || typeof params !== 'object' || Array.isArray(params) || Object.values(params).some((v) => typeof v !== 'string')) throw new Error('path_params must contain string values.');
  if (Object.values(params).some((v) => typeof v === 'string' && /[\/\\\x00-\x1f\x7f]/.test(v))) throw new Error('Path parameters cannot contain slashes or control characters.');
  const path = buildOperationPath(operation, operation.system === 'oss'
    ? { ...params as Record<string, string>, tenant: client.tenantId }
    : params as Record<string, string>);
  const parsed = new URL(path, 'https://onebill.invalid');
  if (parsed.origin !== 'https://onebill.invalid' || parsed.pathname !== path || parsed.search || parsed.hash) throw new Error('Invalid operation path.');
  const query = args.query ?? {};
  if (!query || typeof query !== 'object' || Array.isArray(query) || Object.values(query).some((v) => !['string', 'number', 'boolean'].includes(typeof v))) throw new Error('query values must be strings, numbers or booleans.');
  return { path, query: query as Record<string, string | number | boolean>, body: canonicalBody(args.body) };
}

/** Vendor account filters match prefixes; return only rows bearing the exact requested account. */
function scopeReadResponse(path: string, query: Record<string, string | number | boolean>, response: JsonValue): JsonValue {
  let account: string | undefined;
  let key: 'subscriber' | 'invoice' | 'order' | undefined;
  if (/\/SubscriberService\/v1\/subscribers$/i.test(path) && String(query.searchBy ?? '').toLowerCase() === 'accountnumber' && query.searchString !== undefined) {
    account = String(query.searchString);
    key = 'subscriber';
  } else if (/\/InvoiceService\/v1\/invoices$/i.test(path) && query.accountNumber !== undefined) {
    account = String(query.accountNumber);
    key = 'invoice';
  } else if (/\/OrderService\/v1\/orders$/i.test(path) && String(query.searchBy ?? '').toLowerCase() === 'accountnumber' && query.searchString !== undefined) {
    account = String(query.searchString);
    key = 'order';
  }
  if (!key || account === undefined) return response;
  if (!account || !response || typeof response !== 'object' || Array.isArray(response)) throw new Error('Ambiguous account-scoped response.');
  const rows = response[key];
  if (rows === undefined && response.resultSize === 0 && response.status === 'OK') {
    return { status: 'OK', [key]: [], resultSize: 0 };
  }
  if (!Array.isArray(rows)) throw new Error('Ambiguous account-scoped response.');
  const matching = rows.filter((row) => row !== null && typeof row === 'object' && !Array.isArray(row) && row.accountNumber === account);
  return { status: response.status ?? null, [key]: matching, resultSize: matching.length,
    note: 'OneBill paginates prefix matches, so later pages may still contain exact matches.' };
}

function select(args: Record<string, JsonValue>): ApiOperation {
  if (typeof args.operation_id !== 'string') throw new Error('operation_id is required.');
  const operation = lookupOperation(args.operation_id);
  if (!operation) throw new Error('Unknown operation; use search_onebill_api.');
  return operation;
}

function reasonFor(args: Record<string, JsonValue>): string {
  return validateFreeTextReason(typeof args.reason === 'string' ? args.reason : '');
}

async function prepare(client: OneBillClient, args: Record<string, JsonValue>, operation: ApiOperation) {
  const request = requestArgs(client, args, operation);
  validateWriteInput({ path_params: args.path_params, query: request.query, body: request.body, reason: args.reason });
  const reason = reasonFor(args);
  const facts = await accountCheck(client, operation.method, request.path);
  if (facts && operation.method === 'DELETE' && /\/subscribers\/[^/]+$/i.test(request.path)) {
    const balance = facts.balance as { totalAmount?: number } | undefined;
    if (((balance?.totalAmount ?? 0) > 0 || facts.possibleRecurring === true) && args.confirm_billing_risk !== true) {
      throw new Error('Account balance due or possible recurring charges require separate explicit confirmation.');
    }
  }
  let current: unknown = null;
  let currentWarning: string | null = null;
  const canReadCurrent = ['PUT', 'DELETE'].includes(operation.method) &&
    OPERATIONS.some((entry) => entry.method === 'GET' &&
      entry.path.toLowerCase().replace(/\{[^}]+\}/g, '{}') === operation.path.toLowerCase().replace(/\{[^}]+\}/g, '{}') &&
      entry.system === operation.system);
  if (canReadCurrent) {
    try {
      current = await client.request('GET', request.path, { ossAuth: operation.system === 'oss' });
    } catch {
      currentWarning = 'The current record could not be read before this change.';
    }
  }
  // OneBill can return the same subscriber's addresses in a different order on
  // each GET. Address IDs identify records; request bodies are never reordered.
  if (facts?.verified === true && current && typeof current === 'object' && !Array.isArray(current) &&
      'accountNumber' in current && current.accountNumber === facts.account && 'address' in current && Array.isArray(current.address)) {
    const addresses = current.address;
    const ids = addresses.map((address: unknown) =>
      address && typeof address === 'object' && !Array.isArray(address) && 'id' in address &&
      (typeof address.id === 'string' || typeof address.id === 'number') ? String(address.id) : null);
    if (ids.every((id: string | null) => id !== null) && new Set(ids).size === ids.length) {
      current = { ...current, address: [...addresses].sort((a: { id: string | number }, b: { id: string | number }) =>
        String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0) };
    }
  }
  const body = request.body;
  const omittedFields = operation.method === 'PUT' && current && typeof current === 'object' && !Array.isArray(current) &&
    body && typeof body === 'object' && !Array.isArray(body)
    ? Object.keys(current).filter((key) => !Object.hasOwn(body, key)) : [];
  return { operation_id: operation.id, method: operation.method, ...request, reason,
    confirm_billing_risk: args.confirm_billing_risk === true, facts, current, currentWarning, omittedFields };
}

/** Searchable operation registry and distinct read, preview and mutation tools. */
export function buildApiTools(env: NodeJS.ProcessEnv, confirmation?: ConfirmationService, refresh?: () => Promise<OneBillSession | undefined>): ToolDefinition[] {
  const enabled = ['true', '1', 'yes'].includes((env.ONEBILL_ENABLE_WRITES ?? '').toLowerCase());
  const search: ToolDefinition = {
    name: 'search_onebill_api', title: 'Search OneBill operations', readOnly: true,
    description: 'Search documented OneBill operations by keyword, including reads and writes.',
    inputSchema: { type: 'object', properties: { query: text('Search terms.'), access: text('Optional read, write or session.'), limit: { type: 'integer' } }, required: ['query'] },
    handler: async (_client, args) => searchOperations(typeof args.query === 'string' ? args.query : '', typeof args.access === 'string' && ['read', 'write', 'session'].includes(args.access) ? args.access as ApiOperation['access'] : undefined, typeof args.limit === 'number' ? args.limit : 15),
  };
  const describe: ToolDefinition = {
    name: 'describe_onebill_api', title: 'Describe a OneBill operation', readOnly: true,
    description: 'Read the documented request template, examples and limitations for an operation.',
    inputSchema: { type: 'object', properties: { operation_id: properties.operation_id }, required: ['operation_id'] },
    handler: async (_client, args) => select(args),
  };
  const read: ToolDefinition = {
    name: 'call_onebill_api', title: 'Call a OneBill read operation', readOnly: true,
    description: 'Run a documented read operation or an existing raw /rest/ GET path. Writes require preview and execute.',
    inputSchema: { type: 'object', properties: { ...properties, path: text('Raw /rest/ path for a GET.') } },
    handler: async (client, args) => {
      if (typeof args.path === 'string' && args.operation_id === undefined) {
        const path = args.path;
        let decoded: string;
        try { decoded = decodeURIComponent(path); } catch { throw new Error('Invalid path encoding.'); }
        const resolved = new URL(path, 'https://onebill.invalid');
        if (/[\x00-\x1f\x7f]/.test(path) || !path.startsWith('/rest/') || decoded.includes('\\') ||
            decoded.split('/').some((part) => part === '..' || part === '.') || /%(?:2f|5c|25)/i.test(path) ||
            resolved.origin !== 'https://onebill.invalid' || !resolved.pathname.startsWith('/rest/') ||
            resolved.pathname !== path || resolved.search || resolved.hash) throw new Error('A safe /rest/ path is required.');
        const query = args.query ?? {};
        if (!query || typeof query !== 'object' || Array.isArray(query) || Object.values(query).some((v) => !['string', 'number', 'boolean'].includes(typeof v))) throw new Error('Invalid query.');
        const typedQuery = query as Record<string, string | number | boolean>;
        const binary = String(typedQuery.contentType ?? '').toLowerCase() === 'pdf';
        const response = await client.request('GET', path, { query: typedQuery, ...(binary ? { binary: true } : {}) });
        return scopeReadResponse(path, typedQuery, response);
      }
      if (args.path !== undefined) throw new Error('Specify operation_id or path, not both.');
      const operation = select(args);
      if (operation.access === 'session') {
        if (operation.system === 'oss') throw new Error('OneBill OSS sign-in is not connected.');
        if (args.body !== undefined || args.query !== undefined || args.path_params !== undefined) throw new Error('Session refresh does not accept credentials or arguments.');
        const session = refresh ? await refresh() : await client.refresh();
        if (!session) throw new Error('The OneBill session could not be refreshed.');
        client.updateSession(session);
        return { username: session.username, expiresAt: session.expiresAt };
      }
      if (operation.access !== 'read') throw new Error('This operation is not a read; use preview_onebill_change.');
      const request = requestArgs(client, args, operation);
      validateWriteInput({ query: request.query, body: request.body });
      const response = await client.request(operation.method, request.path, { query: request.query, body: request.body,
        idempotent: true, ossAuth: operation.system === 'oss', binary: String(request.query.contentType ?? '').toLowerCase() === 'pdf' });
      return scopeReadResponse(request.path, request.query, response);
    },
  };
  const preview: ToolDefinition = {
    name: 'preview_onebill_change', title: 'Preview a OneBill change', readOnly: true,
    description: 'Preview a documented change, inspect account effects and receive a short-lived confirmation token. Sends no write.',
    inputSchema: { type: 'object', properties: writeProperties, required: ['operation_id', 'reason'] },
    handler: async (client, args) => {
      if (!enabled || !confirmation) throw new Error('OneBill writes are disabled or confirmation storage is unavailable.');
      const actor = client.currentSession?.username;
      if (!actor) throw new Error('An authenticated OneBill identity is required.');
      const operation = select(args);
      if (operation.access !== 'write') throw new Error('This operation is not a write.');
      const request = await prepare(client, args, operation);
      const params = args.path_params && typeof args.path_params === 'object' && !Array.isArray(args.path_params) ? args.path_params : {};
      for (const [key, value] of Object.entries(params)) {
        const safe = redactSensitive({ [key]: value }) as Record<string, unknown>;
        const verifiedAccount = request.facts?.verified === true && value === request.facts.account;
        if (safe[key] !== value || (typeof value === 'string' && /(?:\d[\s-]*){12,}/.test(value) && !verifiedAccount)) {
          throw new Error('A sensitive path parameter cannot be safely shown in the preview.');
        }
      }
      const issued = confirmation.issue(actor, request);
      const undocumentedQuery = Object.keys(request.query).filter((key) => !operation.queryParams.includes(key));
      const warnings = [request.currentWarning,
        request.omittedFields.length ? 'PUT may replace fields omitted from the request.' : null,
        undocumentedQuery.length ? `Undocumented query keys: ${undocumentedQuery.join(', ')}.` : null,
        /password/i.test(JSON.stringify(request.body) ?? '') ? 'Password fields pass through the MCP client and conversation.' : null,
        request.facts?.openSubscriptions === null ? 'Subscription status is unverified: OneBill returned no matching object or invalid input.' : null,
        operation.method === 'DELETE' && /\/subscribers\/[^/]+$/i.test(request.path) ? 'Closing the subscriber cancels all subscriptions. Reopening the account may not restore them.' : null,
      ].filter(Boolean);
      return { operation_id: operation.id, method: operation.method, path: request.path, query: redactSensitive(request.query), body: redactSensitive(request.body), reason: request.reason,
        current: redactSensitive(request.current), account: redactSensitive(request.facts), omitted_fields: request.omittedFields, warnings,
        confirmation_token: issued.token, expires_at: issued.expiresAt };
    },
  };
  const execute: ToolDefinition = {
    name: 'execute_onebill_change', title: 'Execute a confirmed OneBill change', readOnly: false,
    description: 'Execute exactly the previewed OneBill change once, as the signed-in user. Requires explicit confirmation.',
    inputSchema: { type: 'object', properties: { ...writeProperties, confirmation_token: text('Confirmation token from the matching preview.'), confirm: { type: 'boolean', description: 'True only when the user explicitly approves the preview.' } }, required: ['operation_id', 'reason', 'confirmation_token', 'confirm'] },
    handler: async (client, args) => {
      if (!enabled || !confirmation) throw new Error('OneBill writes are disabled or confirmation storage is unavailable.');
      if (args.confirm !== true || typeof args.confirmation_token !== 'string') throw new Error('A preview token and explicit confirmation are required.');
      const actor = client.currentSession?.username;
      if (!actor) throw new Error('An authenticated OneBill identity is required.');
      const operation = select(args);
      if (operation.access !== 'write') throw new Error('This operation is not a write.');
      const request = await prepare(client, args, operation);
      const id = await confirmation.claim(actor, args.confirmation_token, request);
      const target = request.facts?.verified === true ? request.facts.account : createHash('sha256').update(request.path).digest('hex');
      const reasonHash = createHash('sha256').update(request.reason).digest('hex');
      logger.info('OneBill change requested', { user: actor, operation: operation.id, target, reasonHash, confirmationId: id, queryKeys: Object.keys(request.query) });
      const started = Date.now();
      try {
        const response = await client.request(operation.method, request.path, { query: request.query, body: request.body });
        const errors = inBandRefusals(response);
        const status = response && typeof response === 'object' && !Array.isArray(response) ? response.status : undefined;
        const outcome = errors.length || (typeof status === 'string' && !['OK', 'Success'].includes(status)) ? 'refused' : 'applied';
        logger.info('OneBill change outcome', { confirmationId: id, outcome, durationMs: Date.now() - started });
        return { outcome, response: redactSensitive(response) };
      } catch (error) {
        const status = error instanceof OneBillError ? error.status : undefined;
        const outcome = status !== undefined && status >= 400 && status < 500 ? 'refused' : 'unknown';
        logger.warn('OneBill change outcome', { confirmationId: id, outcome, status, durationMs: Date.now() - started });
        return { outcome, message: outcome === 'unknown' ? 'Read the affected record before attempting another change.' : 'OneBill refused the change.', status };
      }
    },
  };
  return enabled ? [search, describe, read, preview, execute] : [search, describe, read];
}

export { OPERATIONS };
