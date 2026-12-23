/**
 * MCP server wiring: list tools, dispatch calls, translate failures.
 *
 * Uses the low-level Server rather than the convenience wrapper so the tool
 * list can be built per-session (writes on or off) and so upstream errors keep
 * their OneBill detail instead of collapsing into a generic transport error.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import type { OneBillClient } from './onebill-client.js';
import { getToolCatalog, type ToolDefinition } from './tools/catalog.js';
import { assertWriteIntent, withoutGuardFields } from './tools/guard.js';
import { OneBillError } from './types.js';
import type { JsonValue, OneBillSession } from './types.js';
import { logger } from './utils/logger.js';

export const SERVER_NAME = 'onebill';
export const SERVER_VERSION = '0.2.2';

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

/**
 * Ask the signed-in user to approve one write. Clients without elicitation fall back to the
 * confirm and reason arguments alone. A client that supports elicitation but fails or declines
 * the prompt is a refusal: a write never proceeds on an error.
 */
async function userApproves(server: Server, tool: ToolDefinition, args: Record<string, JsonValue>, reason: string): Promise<boolean> {
  if (!server.getClientCapabilities()?.elicitation) return true;
  try {
    const result = await server.elicitInput({
      message:
        `Approve "${tool.title}" in OneBill?\n\n${JSON.stringify(withoutGuardFields(args), null, 2)}\n\nReason: ${reason}`,
      requestedSchema: {
        type: 'object',
        properties: { approve: { type: 'boolean', title: 'Approve this change', default: false } },
        required: ['approve'],
      },
    });
    return result.action === 'accept' && result.content?.approve === true;
  } catch (err) {
    logger.warn('Write approval prompt failed; refusing the write', { tool: tool.name, error: String(err) });
    return false;
  }
}

export const SERVER_INSTRUCTIONS = [
  'OneBill is the billing platform behind Phoneware invoicing, collections, and suspension.',
  'These tools read billing accounts (subscribers), invoices, documents, and orders.',
  'Account numbers look like SR1707 and are the key every tool takes; start with find_subscriber when you only have a company name.',
  'Two facts that explain most billing disputes: payments apply to the oldest outstanding invoice regardless of customer intent,',
  'and collections is not balance-sensitive, so a one cent residual runs the full notice cycle to suspension.',
  'Use account_summary for "what is going on with this customer" rather than chaining calls.',
  'Tools that change data (payments, orders, bills, invoice reprints) need confirm: true and a reason, and the user may be asked to approve; show the user what will change first.',
  'To add a subscription line run validate_order, then create_order. Quantity changes and cancellations are not available here.',
].join(' ');

export interface CreateServerOptions {
  env?: NodeJS.ProcessEnv;
  onUpstream401?: () => Promise<OneBillSession | undefined>;
}

function isOptionsObject(val: unknown): val is CreateServerOptions {
  return typeof val === 'object' && val !== null && ('env' in val || 'onUpstream401' in val);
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

  const catalog = getToolCatalog(env);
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
      if (!tool.readOnly) {
        const reason = assertWriteIntent(args);
        if (!(await userApproves(server, tool, args, reason))) {
          return {
            isError: true,
            content: [{ type: 'text' as const, text: 'The user did not approve this change, so nothing was sent to OneBill.' }],
          };
        }
      }
      let result: unknown;
      try {
        result = await executeCall();
      } catch (firstErr) {
        if (firstErr instanceof OneBillError && firstErr.isAuthFailure && onUpstream401) {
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

      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    } catch (err) {
      // A OneBill failure is information, not a crash: hand the model the
      // status and the upstream body so it can tell "no such account" from
      // "your session expired" without a second round trip.
      if (err instanceof OneBillError) {
        logger.warn('OneBill call failed', { tool: tool.name, status: err.status, path: err.path });
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  error: err.message,
                  status: err.status,
                  path: err.path,
                  upstream: err.body ?? null,
                  hint: hintFor(err),
                },
                null,
                2,
              ),
            },
          ],
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      logger.warn('Tool call failed', { tool: tool.name, error: message });
      return { isError: true, content: [{ type: 'text' as const, text: message }] };
    }
  });

  server.onerror = (error) => logger.error('MCP server error', { error: String(error) });
  return server;
}
