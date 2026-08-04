#!/usr/bin/env node
/**
 * stdio entry point.
 *
 * Local and single-user: reads both the tenant credential and one user
 * credential from the environment, authenticates once at startup, and speaks
 * MCP over stdio. The hosted multi-user path is http-entry.ts.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { OneBillClient } from './onebill-client.js';
import { createServer } from './server.js';
import { readTenantConfig } from './config.js';
import { writesEnabled } from './tools/catalog.js';
import { logger } from './utils/logger.js';

async function main(): Promise<void> {
  const config = readTenantConfig();
  const username = process.env.ONEBILL_USERNAME;
  const password = process.env.ONEBILL_PASSWORD;

  if (!username || !password) {
    throw new Error(
      'stdio mode needs ONEBILL_USERNAME and ONEBILL_PASSWORD (the plaintext password; it is hashed before it leaves this process). ' +
        'For multi-user access without shared credentials, run the HTTP server instead.',
    );
  }

  const client = new OneBillClient(config);
  await client.authenticate(username, password);

  const server = createServer(client);
  await server.connect(new StdioServerTransport());
  logger.info('OneBill MCP server ready on stdio', {
    host: config.host,
    writes: writesEnabled(),
  });
}

main().catch((err) => {
  logger.error('Fatal startup error', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
