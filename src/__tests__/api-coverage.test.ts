/**
 * Every documented OneBill operation must be usable through the connector: a
 * read is sent, a write is previewed and then sent, a session operation answers.
 * An operation that is refused, filtered or unroutable fails here by name.
 */
import { describe, expect, it } from 'vitest';
import { OPERATIONS } from '../api/catalog.js';
import { createConfirmationService } from '../api/confirmation.js';
import { SealedCode } from '../auth/sealed-code.js';
import { MemoryCodeStore } from '../auth/stores.js';
import { OneBillClient } from '../onebill-client.js';
import { buildApiTools } from '../tools/api-tools.js';

async function run(operation: (typeof OPERATIONS)[number]) {
  const sent: string[] = [];
  const client = new OneBillClient({
    host: 'https://example.invalid', clientId: 'client', clientSecret: 'secret', tenantId: 'tenant',
    session: { accessToken: 'token', refreshToken: 'refresh', ossAccessToken: 'oss', username: 'alice' },
    adapter: async (config) => {
      sent.push(`${config.method?.toUpperCase()} ${config.url?.split('?')[0]}`);
      // A closure first reads the account's subscriptions; this is OneBill's answer for "none".
      const data = config.url?.endsWith('/subscriptions')
        ? { status: 'Bad Request', resultSize: 0, validationResponse: { validationErrorInfo: [{ code: '10WS0001' }] } }
        : { status: 'OK', access_token: 'next', accountNumber: '123', accountStatus: 'Active', accountBalance: { totalAmount: 0 } };
      return { config, status: 200, statusText: 'OK', headers: {}, data };
    },
  });
  const tools = buildApiTools({ ONEBILL_ENABLE_WRITES: 'true' },
    createConfirmationService({ sealed: new SealedCode('test secret'), codes: new MemoryCodeStore() }));
  const tool = (name: string) => tools.find((item) => item.name === name)!;
  const pathParams = Object.fromEntries(operation.pathParams.filter((key) => key !== 'tenant').map((key) => [key, '123']));
  const target = `${operation.method} ${operation.path.replace(/\{([^{}]+)\}/g, (_, key: string) => (key === 'tenant' ? 'tenant' : '123'))}`;

  if (operation.access === 'session') {
    await tool('call_onebill_api').handler(client, { operation_id: operation.id });
    return;
  }
  const args = { operation_id: operation.id, path_params: pathParams };
  if (operation.access === 'read') {
    await tool('call_onebill_api').handler(client, args);
  } else {
    const change = { ...args, body: {}, reason: 'Coverage of a documented operation', confirm_billing_risk: true };
    const preview = await tool('preview_onebill_change').handler(client, change) as { confirmation_token: string };
    await tool('execute_onebill_change').handler(client, { ...change, confirm: true, confirmation_token: preview.confirmation_token });
  }
  expect(sent).toContain(target);
}

describe('documented OneBill API coverage', () => {
  it.each(OPERATIONS.map((operation) => [`${operation.method} ${operation.path}`, operation] as const))('%s', async (_, operation) => {
    await run(operation);
  });
});
