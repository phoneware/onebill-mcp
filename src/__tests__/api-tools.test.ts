import { describe, expect, it, vi } from 'vitest';
import { OneBillClient } from '../onebill-client.js';
import { SealedCode } from '../auth/sealed-code.js';
import { MemoryCodeStore } from '../auth/stores.js';
import { createConfirmationService } from '../api/confirmation.js';
import { buildApiTools } from '../tools/api-tools.js';

function harness() {
  const requests: Array<{ method?: string; url?: string }> = [];
  const client = new OneBillClient({ host: 'https://example.invalid', clientId: 'client', clientSecret: 'secret', tenantId: 'tenant', session: { accessToken: 'token', username: 'alice' },
    adapter: async (config) => {
      requests.push({ method: config.method, url: config.url });
      const url = config.url ?? '';
      const data = url.endsWith('/subscriptions')
        ? { status: 'Bad Request', resultSize: 0, validationResponse: { validationErrorInfo: [{ code: '10WS0001' }] } }
        : config.method === 'delete' ? { status: 'OK' }
          : { status: 'OK', accountNumber: '123', accountStatus: 'Active', accountBalance: { totalAmount: 0 } };
      return { config, status: 200, statusText: 'OK', headers: {}, data };
    },
  });
  const confirmations = createConfirmationService({ sealed: new SealedCode('test secret'), codes: new MemoryCodeStore() });
  const tools = buildApiTools({ ONEBILL_ENABLE_WRITES: 'true' }, confirmations);
  return { client, requests, tool: (name: string) => {
    const found = tools.find((item) => item.name === name);
    if (!found) throw new Error(`Missing tool ${name}`);
    return found;
  } };
}

describe('documented OneBill writes', () => {
  it('previews a closure and sends exactly one delete after confirmation', async () => {
    const h = harness();
    const args = { operation_id: 'delete_subscriberservice_subscribers_by_accountnumber', path_params: { accountNumber: '123' }, reason: 'Account closed in provider' };
    const preview = await h.tool('preview_onebill_change').handler(h.client, args) as { confirmation_token: string };
    expect(h.requests.some((r) => r.method === 'delete')).toBe(false);
    const result = await h.tool('execute_onebill_change').handler(h.client, { ...args, confirm: true, confirmation_token: preview.confirmation_token });
    expect(result).toMatchObject({ outcome: 'applied' });
    expect(h.requests.filter((r) => r.method === 'delete')).toHaveLength(1);
    await expect(h.tool('execute_onebill_change').handler(h.client, { ...args, confirm: true, confirmation_token: preview.confirmation_token })).rejects.toThrow();
    expect(h.requests.filter((r) => r.method === 'delete')).toHaveLength(1);
  });
  it('refuses card data before any upstream mutation', async () => {
    const h = harness();
    await expect(h.tool('preview_onebill_change').handler(h.client, {
      operation_id: 'delete_subscriberservice_subscribers_by_accountnumber', path_params: { accountNumber: '123' }, reason: 'Account closed in provider', body: { cardNumber: '4111111111111111' },
    })).rejects.toThrow();
    expect(h.requests.some((r) => r.method === 'delete')).toBe(false);
  });
});
