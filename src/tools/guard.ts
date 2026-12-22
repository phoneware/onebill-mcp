/**
 * The write guard. Every tool that changes OneBill data passes through it, so no write tool can
 * forget to ask.
 *
 * Two layers, because they answer different questions:
 *  - `confirm: true` and a `reason` are required arguments. They make the model state that the
 *    user agreed and why, and they put both in the audit log. A model can supply them, so by
 *    themselves they prove nothing about the human.
 *  - Where the MCP client supports elicitation, the server also asks the signed-in user to approve
 *    the exact call (see server.ts). That prompt is the human gate.
 */

import type { JsonValue } from '../types.js';
import { logger } from '../utils/logger.js';
import type { ToolDefinition } from './catalog.js';

export const MIN_REASON_LENGTH = 10;

/** Throws unless the call carries an explicit confirmation and a real reason. Returns the reason. */
export function assertWriteIntent(args: Record<string, JsonValue>): string {
  if (args.confirm !== true) {
    throw new Error(
      'This changes OneBill data. Show the user exactly what will change, get their agreement, then call again with "confirm": true.',
    );
  }
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  if (reason.length < MIN_REASON_LENGTH) {
    throw new Error(`"reason" is required: say in a sentence why this change is being made (at least ${MIN_REASON_LENGTH} characters).`);
  }
  return reason;
}

/** The arguments a write tool acts on: everything except the guard's own fields. */
export function withoutGuardFields(args: Record<string, JsonValue>): Record<string, JsonValue> {
  const { confirm: _confirm, reason: _reason, ...rest } = args;
  return rest;
}

/** Wrap a write tool so it demands confirmation, logs who changed what and why, and then runs. */
export function guardWriteTool(tool: ToolDefinition): ToolDefinition {
  if (tool.readOnly) return tool;
  return {
    ...tool,
    description:
      `${tool.description} Changes OneBill data: requires confirm: true after the user has agreed, and a reason. ` +
      'Where the client supports it, the user is also asked to approve the call.',
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        confirm: { type: 'boolean', description: 'Must be true. Set it only after the user has agreed to this exact change.' },
        reason: { type: 'string', description: 'Why this change is being made, in a sentence. Recorded in the audit log.' },
      },
      required: [...(tool.inputSchema.required ?? []), 'confirm', 'reason'],
    },
    handler: async (client, args) => {
      const reason = assertWriteIntent(args);
      const actionArgs = withoutGuardFields(args);
      logger.info('OneBill write', {
        tool: tool.name,
        user: client.currentSession?.username,
        reason,
        args: actionArgs,
      });
      return tool.handler(client, actionArgs);
    },
  };
}
