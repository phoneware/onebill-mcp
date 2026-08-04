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
import { OneBillError } from './types.js';
import type { JsonValue } from './types.js';
import { logger } from './utils/logger.js';

export const SERVER_NAME = 'onebill';
export const SERVER_VERSION = '0.1.0';

export const SERVER_INSTRUCTIONS = [
  'OneBill is the billing platform behind Phoneware invoicing, collections, and suspension.',
  'These tools read billing accounts (subscribers), invoices, documents, and orders.',
  'Account numbers look like SR1707 and are the key every tool takes; start with find_subscriber when you only have a company name.',
  'Two facts that explain most billing disputes: payments apply to the oldest outstanding invoice regardless of customer intent,',
  'and collections is not balance-sensitive, so a one cent residual runs the full notice cycle to suspension.',
  'Use account_summary for "what is going on with this customer" rather than chaining calls.',
].join(' ');

/** Build a Server exposing the catalog for the given client. */
export function createServer(client: OneBillClient, env: NodeJS.ProcessEnv = process.env): Server {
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
    try {
      const result = await tool.handler(client, args);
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
                  hint: err.isAuthFailure
                    ? 'The OneBill session was rejected. Reconnect to sign in again.'
                    : undefined,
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
