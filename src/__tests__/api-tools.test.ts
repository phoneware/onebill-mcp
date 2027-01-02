import { describe, expect, it, vi } from 'vitest';
import { OneBillClient } from '../onebill-client.js';
import { SealedCode } from '../auth/sealed-code.js';
import { MemoryCodeStore } from '../auth/stores.js';
import { createConfirmationService } from '../api/confirmation.js';
import { buildApiTools } from '../tools/api-tools.js';
import { logger } from '../utils/logger.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../server.js';

function harness() {
  const requests: Array<{ method?: string; url?: string; data?: unknown }> = [];
  const client = new OneBillClient({ host: 'https://example.invalid', clientId: 'client', clientSecret: 'secret', tenantId: 'tenant', session: { accessToken: 'token', username: 'alice' },
    adapter: async (config) => {
      requests.push({ method: config.method, url: config.url, data: config.data });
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

const DEVICE_SEARCH = 'get_proactive_api_devicemanagement_by_tenant_by_devicetype_by_customerid_by_devicestate_by_itemsperpage_by_carton_by_locationcode_by_currentpage_by_partneraccountnumber';
const DEVICE_PARAMS = { deviceType: '', customerId: '', deviceState: '', itemsPerPage: '5', carton: '', locationCode: '', currentPage: '', partnerAccountNumber: '' };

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
  it('returns the server-issued confirmation token intact through MCP redaction', async () => {
    const h = harness();
    const confirmations = createConfirmationService({ sealed: new SealedCode('test secret'), codes: new MemoryCodeStore() });
    const server = createServer(h.client, { env: { ONEBILL_ENABLE_WRITES: 'true' }, confirmation: confirmations });
    const client = new Client({ name: 'test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const result = await client.callTool({ name: 'preview_onebill_change', arguments: {
        operation_id: 'delete_subscriberservice_subscribers_by_accountnumber', path_params: { accountNumber: '123' }, reason: 'Account closed in provider',
      } });
      const content = result.content as Array<{ text: string }>;
      const preview = JSON.parse(content[0].text) as { confirmation_token: string; operation_id: string; method: string; path: string; account: { account: string; openSubscriptions: number | null }; warnings: string[] };
      expect(preview.confirmation_token).not.toBe('[REDACTED]');
      expect(preview.confirmation_token.length).toBeGreaterThan(32);
      expect(preview.operation_id).toBe('delete_subscriberservice_subscribers_by_accountnumber');
      expect(preview.method).toBe('DELETE');
      expect(preview.path).toBe('/rest/SubscriberService/v1/subscribers/123');
      expect(preview.account).toMatchObject({ account: '123', openSubscriptions: null });
      expect(preview.warnings.some((warning) => warning.includes('unverified'))).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('refuses to return a preview containing a sensitive path parameter', async () => {
    const h = harness();
    await expect(h.tool('preview_onebill_change').handler(h.client, {
      operation_id: 'delete_productservice_products_by_productcode',
      path_params: { productCode: 'Bearer secret-value' }, reason: 'Remove obsolete product',
    })).rejects.toThrow(/sensitive path parameter/);
    expect(h.requests.some((r) => r.method === 'delete')).toBe(false);
  });
  it('does not send a raw path whose normalized URL escapes /rest/', async () => {
    const h = harness();
    await expect(h.tool('call_onebill_api').handler(h.client, { path: '/rest/..\n/oauth/token' })).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });
  it('sends the normalized JSON body that was validated and previewed', async () => {
    const h = harness();
    const args = { operation_id: 'delete_subscriberservice_subscribers_by_accountnumber', path_params: { accountNumber: '123' }, reason: 'Account closed in provider', body: '{"value":1,"value":2}' };
    const preview = await h.tool('preview_onebill_change').handler(h.client, args) as { confirmation_token: string };
    await h.tool('execute_onebill_change').handler(h.client, { ...args, confirm: true, confirmation_token: preview.confirmation_token });
    expect(h.requests.find((r) => r.method === 'delete')?.data).toBe('{"value":2}');
  });
  it('accepts reordered subscriber addresses but refuses changed address data', async () => {
    const h = harness();
    vi.spyOn(h.client, 'getSubscriber').mockResolvedValue({ status: 'OK', accountNumber: '123', accountStatus: 'Active', accountBalance: { totalAmount: 0 } });
    vi.spyOn(h.client, 'getSubscriptions').mockResolvedValue({ status: 'Bad Request', resultSize: 0, validationResponse: { validationErrorInfo: [{ code: '10WS0001' }] } });
    let reverse = false;
    let changed = false;
    const request = vi.spyOn(h.client, 'request').mockImplementation(async (method) => {
      if (method === 'DELETE') return { status: 'OK' };
      reverse = !reverse;
      const addresses = [{ id: '1', city: changed ? 'Changed' : 'Mesa' }, { id: '2', city: 'Phoenix' }];
      return { status: 'OK', accountNumber: '123', address: reverse ? addresses : addresses.reverse() };
    });
    const args = { operation_id: 'delete_subscriberservice_subscribers_by_accountnumber', path_params: { accountNumber: '123' }, reason: 'Account closed in provider' };
    const preview = await h.tool('preview_onebill_change').handler(h.client, args) as { confirmation_token: string };
    const result = await h.tool('execute_onebill_change').handler(h.client, { ...args, confirm: true, confirmation_token: preview.confirmation_token });
    expect(result).toMatchObject({ outcome: 'applied' });
    expect(request.mock.calls.filter(([method]) => method === 'DELETE')).toHaveLength(1);
    const changedPreview = await h.tool('preview_onebill_change').handler(h.client, args) as { confirmation_token: string };
    changed = true;
    await expect(h.tool('execute_onebill_change').handler(h.client, { ...args, confirm: true, confirmation_token: changedPreview.confirmation_token })).rejects.toThrow(/does not match/);
    expect(request.mock.calls.filter(([method]) => method === 'DELETE')).toHaveLength(1);
  });
  it('rejects doubly encoded JSON bodies before preview or order validation', async () => {
    const h = harness();
    const body = JSON.stringify('{"cardNumber":"4111111111111111","cardNumber":null}');
    await expect(h.tool('preview_onebill_change').handler(h.client, {
      operation_id: 'delete_subscriberservice_subscribers_by_accountnumber',
      path_params: { accountNumber: '123' }, reason: 'Account closed in provider', body,
    })).rejects.toThrow(/JSON string/);
    await expect(h.tool('call_onebill_api').handler(h.client, {
      operation_id: 'post_orderservice_order_validate', body,
    })).rejects.toThrow(/JSON string/);
    expect(h.requests).toHaveLength(0);
  });
  it('refuses payment credentials even on the read-only order validation endpoint', async () => {
    const h = harness();
    await expect(h.tool('call_onebill_api').handler(h.client, { operation_id: 'post_orderservice_order_validate', body: { cardNumber: '4111111111111111' } })).rejects.toThrow();
    expect(h.requests).toHaveLength(0);
  });
  it('finds the current PUT record despite different placeholder spelling', async () => {
    const h = harness();
    const result = await h.tool('preview_onebill_change').handler(h.client, {
      operation_id: 'put_subscriberservice_subscribers_by_accountnumber', path_params: { accountNumber: '123' }, reason: 'Correct billing details', body: { accountNumber: '123' },
    }) as { omitted_fields: string[] };
    expect(result.omitted_fields).toContain('accountStatus');
  });
  it('filters prefix matches from cataloged account search results', async () => {
    const h = harness();
    vi.spyOn(h.client, 'request').mockResolvedValue({ status: 'OK', invoice: [{ accountNumber: '2860' }, { accountNumber: '28605' }] });
    const result = await h.tool('call_onebill_api').handler(h.client, { operation_id: 'get_invoiceservice_invoices', query: { accountNumber: '2860' } });
    expect(result).toMatchObject({ invoice: [{ accountNumber: '2860' }] });
  });
  it('filters subscriber and order account searches by exact number', async () => {
    const h = harness();
    const request = vi.spyOn(h.client, 'request');
    request.mockResolvedValueOnce({ status: 'OK', subscriber: [{ accountNumber: '47548' }] });
    const subscriber = await h.tool('call_onebill_api').handler(h.client, { operation_id: 'get_subscriberservice_subscribers', query: { searchBy: 'accountNumber', searchString: '4754' } });
    expect(subscriber).toMatchObject({ subscriber: [] });
    request.mockResolvedValueOnce({ status: 'OK', order: [{ accountNumber: '123' }, { accountNumber: '1234' }] });
    const order = await h.tool('call_onebill_api').handler(h.client, { path: '/rest/OrderService/v1/orders', query: { searchBy: 'accountNumber', searchString: '123' } });
    expect(order).toMatchObject({ order: [{ accountNumber: '123' }] });
  });
  it('audits the verified target and reason without recording a request body', async () => {
    const h = harness();
    const log = vi.spyOn(logger, 'info');
    const args = { operation_id: 'delete_subscriberservice_subscribers_by_accountnumber', path_params: { accountNumber: '123' }, reason: 'Account closed in provider' };
    const preview = await h.tool('preview_onebill_change').handler(h.client, args) as { confirmation_token: string };
    await h.tool('execute_onebill_change').handler(h.client, { ...args, confirm: true, confirmation_token: preview.confirmation_token });
    expect(log).toHaveBeenCalledWith('OneBill change requested', expect.objectContaining({ target: '123', reasonHash: expect.stringMatching(/^[a-f0-9]{64}$/) }));
    expect(JSON.stringify(log.mock.calls)).not.toContain(args.reason);
    log.mockRestore();
  });
  it('hashes an unverified account target in the audit log', async () => {
    const h = harness();
    const log = vi.spyOn(logger, 'info');
    const account = '9876';
    const args = { operation_id: 'put_subscriberservice_subscribers_by_accountnumber',
      path_params: { accountNumber: account }, reason: 'Correct billing details', body: { accountName: 'Updated' } };
    const preview = await h.tool('preview_onebill_change').handler(h.client, args) as { confirmation_token: string };
    await h.tool('execute_onebill_change').handler(h.client, { ...args, confirm: true, confirmation_token: preview.confirmation_token });
    expect(JSON.stringify(log.mock.calls)).not.toContain(account);
    log.mockRestore();
  });
  it('rejects a card-shaped unverified target before it can be audited', async () => {
    const h = harness();
    const log = vi.spyOn(logger, 'info');
    const account = '4111111111111111';
    await expect(h.tool('preview_onebill_change').handler(h.client, {
      operation_id: 'put_subscriberservice_subscribers_by_accountnumber',
      path_params: { accountNumber: account }, reason: 'Correct billing details', body: { accountName: 'Updated' },
    })).rejects.toThrow(/sensitive path parameter/);
    expect(JSON.stringify(log.mock.calls)).not.toContain(account);
    log.mockRestore();
  });
  it('sends nothing to OSS when the sign-in has no OSS access, and says so', async () => {
    const h = harness();
    const call = h.tool('call_onebill_api');
    expect(await call.handler(h.client, { operation_id: 'post_proactive_authentication_login' })).toEqual({ ossSignedIn: false });
    await expect(call.handler(h.client, { operation_id: DEVICE_SEARCH, path_params: DEVICE_PARAMS })).rejects.toThrow(/did not accept this sign-in for OSS/);
    expect(h.requests).toHaveLength(0);
  });
  it('refuses card data before any upstream mutation', async () => {
    const h = harness();
    await expect(h.tool('preview_onebill_change').handler(h.client, {
      operation_id: 'delete_subscriberservice_subscribers_by_accountnumber', path_params: { accountNumber: '123' }, reason: 'Account closed in provider', body: { cardNumber: '4111111111111111' },
    })).rejects.toThrow();
    expect(h.requests.some((r) => r.method === 'delete')).toBe(false);
  });
});
