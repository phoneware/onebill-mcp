/**
 * MCP server wiring: list tools, dispatch calls, translate failures.
 *
 * Uses the low-level Server rather than the convenience wrapper so the tool
 * list is built per-session and upstream errors keep
 * their OneBill detail instead of collapsing into a generic transport error.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { MAX_BINARY_BYTES, type OneBillClient } from './onebill-client.js';
import { getToolCatalog, type ToolDefinition } from './tools/catalog.js';
import { OneBillError, RefusalError } from './types.js';
import type { JsonValue, OneBillSession } from './types.js';
import { logger } from './utils/logger.js';
import { redactSensitive } from './api/redact.js';
import type { ConfirmationService } from './api/confirmation.js';

export const SERVER_NAME = 'onebill';
export const SERVER_VERSION = '0.3.1';

// Subscriber payloads can occur in named tools, summaries, arbitrary REST reads,
// and upstream error bodies. Filter at the common output boundary.
function safeJson(value: unknown): string {
  return JSON.stringify(redactSensitive(value), null, 2);
}

/** What a failed OneBill call most likely means, so the model can act without a second round trip. */
function hintFor(err: OneBillError): string | undefined {
  if (err.isAuthFailure) {
    return 'The OneBill session was rejected, or the signed-in user’s OneBill role does not allow this. Reconnect to sign in again; if it repeats, the role is the limit.';
  }
  if (err.status === 400) return 'OneBill rejected the request. The upstream body says which field or rule.';
  if (err.status === 404) return 'OneBill has no record at this path. Check the account, invoice or order number, or the report name.';
  if (err.status === 429 || err.status === 502 || err.status === 503 || err.status === 504) {
    return 'OneBill was unavailable or throttling even after retries. Try again shortly.';
  }
  if (err.status === undefined) return 'OneBill could not be reached. Try again shortly.';
  return undefined;
}

export const SERVER_INSTRUCTIONS = [
  'OneBill is the billing platform behind Phoneware invoicing, collections, and suspension.',
  'These tools read billing accounts (subscribers), invoices, documents, and orders.',
  'Account numbers are plain numbers, as returned by find_subscriber, and are the key every tool takes; start with find_subscriber when you only have a company name.',
  'Two facts that explain most billing disputes: payments apply to the oldest outstanding invoice regardless of customer intent,',
  'and collections is not balance-sensitive, so a one cent residual runs the full notice cycle to suspension.',
  'Use account_summary for "what is going on with this customer" rather than chaining calls.',
  'For what a billing run totalled use invoice_totals with its invoice date, and compare_billing_runs for what changed between two runs; do not add up list_invoices account by account.',
  'Account closure is restricted to authorized users and cancels all subscriptions. Use validate_order to check new subscription lines without placing an order.',
  'Enter new subscription lines as orders in Omni.',
].join(' ');

export interface CreateServerOptions {
  env?: NodeJS.ProcessEnv;
  onUpstream401?: () => Promise<OneBillSession | undefined>;
  confirmation?: ConfirmationService;
}

function isOptionsObject(val: unknown): val is CreateServerOptions {
  return typeof val === 'object' && val !== null && ('env' in val || 'onUpstream401' in val || 'confirmation' in val);
}

/** Build a Server exposing the catalog for the given client. */
export function createServer(
  client: OneBillClient,
  opts?: CreateServerOptions | NodeJS.ProcessEnv,
): Server {
  const options = isOptionsObject(opts) ? opts : undefined;
  const env: NodeJS.ProcessEnv = options?.env ?? (opts && !isOptionsObject(opts) ? (opts as NodeJS.ProcessEnv) : process.env);
  const onUpstream401 = options?.onUpstream401;

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );

  const catalog = getToolCatalog(env, options?.confirmation, onUpstream401);
  const byName = new Map<string, ToolDefinition>(catalog.map((t) => [t.name, t]));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: catalog.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: {
        title: tool.title,
        readOnlyHint: tool.readOnly,
        destructiveHint: !tool.readOnly,
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = byName.get(request.params.name);
    if (!tool) {
      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${request.params.name}`);
    }

    const args = (request.params.arguments ?? {}) as Record<string, JsonValue>;

    const executeCall = async () => {
      return tool.handler(client, args);
    };

    try {
      let result: unknown;
      try {
        result = await executeCall();
      } catch (firstErr) {
        if (tool.readOnly && firstErr instanceof OneBillError && firstErr.isAuthFailure && onUpstream401) {
          logger.info('Tool call encountered upstream 401; attempting forced leased refresh and single retry', {
            tool: tool.name,
          });
          const refreshed = await onUpstream401();
          if (refreshed) {
            // Update client session so the retry carries the new bearer token
            client.updateSession(refreshed);
            result = await executeCall();
          } else {
            throw firstErr;
          }
        } else {
          throw firstErr;
        }
      }

      if (result && typeof result === 'object' && '__onebillResource' in result) {
        const query = args.query;
        const requestedPdf = (tool.name === 'get_invoice' && args.format === 'pdf') ||
          (tool.name === 'call_onebill_api' && query && typeof query === 'object' && !Array.isArray(query) &&
            typeof query.contentType === 'string' && query.contentType.toLowerCase() === 'pdf');
        if (!requestedPdf) throw new Error('Unexpected OneBill binary resource');
        const resource = result.__onebillResource;
        if (!resource || typeof resource !== 'object' ||
            !('mimeType' in resource) || typeof resource.mimeType !== 'string' ||
            !('base64' in resource) || typeof resource.base64 !== 'string' ||
            resource.base64.length > Math.ceil(MAX_BINARY_BYTES / 3) * 4 ||
            !/^[A-Za-z0-9+/]*={0,2}$/.test(resource.base64) ||
            Buffer.byteLength(resource.base64, 'base64') > MAX_BINARY_BYTES ||
            Buffer.from(resource.base64, 'base64').toString('base64') !== resource.base64) {
          throw new Error('Invalid OneBill binary resource');
        }
        return {
          content: [{
            type: 'resource' as const,
            resource: { uri: 'onebill://document', mimeType: resource.mimeType, blob: resource.base64 },
          }],
        };
      }
      if (tool.name === 'preview_onebill_change' && result && typeof result === 'object' &&
          'confirmation_token' in result && typeof result.confirmation_token === 'string') {
        const safe = redactSensitive(result);
        if (!safe || typeof safe !== 'object' || Array.isArray(safe)) throw new Error('Invalid preview output');
        if (!('operation_id' in result) || typeof result.operation_id !== 'string' ||
            !('path' in result) || typeof result.path !== 'string' ||
            !('method' in result) || typeof result.method !== 'string') throw new Error('Invalid preview metadata');
        return { content: [{ type: 'text' as const, text: JSON.stringify({
          ...safe, operation_id: result.operation_id, method: result.method, path: result.path,
          confirmation_token: result.confirmation_token,
        }, null, 2) }] };
      }
      return {
        content: [{ type: 'text' as const, text: safeJson(result) }],
      };
    } catch (err) {
      // A OneBill failure is information, not a crash: hand the model the
      // status and the upstream body so it can tell "no such account" from
      // "your session expired" without a second round trip.
      if (err instanceof OneBillError) {
        logger.warn('OneBill call failed', { tool: tool.name, status: err.status });
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: safeJson(
                {
                  error: err.message,
                  status: err.status,
                  path: err.path,
                  upstream: err.body ?? null,
                  hint: hintFor(err),
                },
              ),
            },
          ],
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      logger.warn('Tool call failed', { tool: tool.name, reason: err instanceof RefusalError ? err.reason : 'other' });
      const safeMessage = redactSensitive(message);
      return { isError: true, content: [{ type: 'text' as const, text: typeof safeMessage === 'string' ? safeMessage : 'Operation failed.' }] };
    }
  });

  server.onerror = () => logger.error('MCP server error');
  return server;
}
