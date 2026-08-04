#!/usr/bin/env node
/** Cloud Run entry point. */

import { createApp } from './http-server.js';
import { writesEnabled } from './tools/catalog.js';
import { logger } from './utils/logger.js';

const port = Number(process.env.PORT ?? 8080);

createApp()
  .then(({ app, config, baseUrl }) => {
    app.listen(port, () => {
      logger.info('OneBill MCP server listening', {
        port,
        baseUrl: baseUrl.href,
        onebillHost: config.host,
        writes: writesEnabled(),
      });
    });
  })
  .catch((err) => {
    logger.error('Failed to start', { error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  });
