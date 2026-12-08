import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { OneBillClient } from '../onebill-client.js';
import { createServer } from '../server.js';

const connections: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((close) => close()));
});

async function harness(respond: (url: URL) => unknown) {
  const requests: URL[] = [];
  const onebill = new OneBillClient({
    host: 'https://example.invalid', clientId: 'client', clientSecret: 'secret', tenantId: 'tenant',
    session: { accessToken: 'token', username: 'operator' },
    adapter: async (config) => {
      const url = new URL(config.url!, config.baseURL);
      requests.push(url);
      return { status: 200, statusText: 'OK', headers: {}, config, data: respond(url) };
    },
  });
  const server = createServer(onebill, {});
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  connections.push(async () => { await client.close(); await server.close(); });
  return { client, requests };
}

const page = (orders: Array<Record<string, unknown>>) => ({
  totalCount: orders.length, startCount: 0, endCount: Math.max(0, orders.length - 1), status: 'OK', order: orders,
});

describe('list_orders account scope over MCP', () => {
  it('sends OneBill search fields and returns the requested account page', async () => {
    const { client, requests } = await harness((url) => {
      // OneBill ignores accountNumber but applies searchBy/searchString.
      if (url.searchParams.get('searchBy') === 'accountNumber' && url.searchParams.get('searchString') === 'A-1') {
        return page([{ accountNumber: 'A-1', orderNumber: 'ORDER-A' }]);
      }
      return page([{ accountNumber: 'B-2', orderNumber: 'ORDER-B' }]);
    });
    const listed = await client.listTools();
    const schema = listed.tools.find((tool) => tool.name === 'list_orders')?.inputSchema;
    expect(schema?.properties).toHaveProperty('account_number');
    expect(schema?.additionalProperties).toBe(false);
    const result = await client.callTool({ name: 'list_orders', arguments: { account_number: 'A-1', offset: 2, limit: 3 } });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0].text).order).toEqual([{ accountNumber: 'A-1', orderNumber: 'ORDER-A' }]);
    expect(requests).toHaveLength(1);
    expect(requests[0].searchParams.get('searchBy')).toBe('accountNumber');
    expect(requests[0].searchParams.get('searchString')).toBe('A-1');
    expect(requests[0].searchParams.get('startCount')).toBe('2');
    expect(requests[0].searchParams.get('resultCount')).toBe('3');
    expect(requests[0].searchParams.has('accountNumber')).toBe(false);
  });

  it('rejects invalid filters instead of returning an unfiltered page', async () => {
    const { client, requests } = await harness(() => page([{ accountNumber: 'B-2' }]));
    for (const args of [{}, { account_number: '' }, { account_number: '  ' }, { account_number: null }, { account_number: 123 }, { accountNumber: 'A-1' }, { all_accounts: false }, { all_accounts: 'true' }, { account_number: 'A-1', all_accounts: true }]) {
      const result = await client.callTool({ name: 'list_orders', arguments: args });
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    expect(requests).toHaveLength(0);
  });

  it('refuses failed validation, mixed or missing owners, and ambiguous envelopes', async () => {
    const bad = [
      { ...page([{ accountNumber: 'B-2', orderNumber: 'SECRET-B' }]), validationResponse: { successful: false } },
      page([{ accountNumber: 'A-1' }, { accountNumber: 'B-2', orderNumber: 'SECRET-B' }]),
      page([{ orderNumber: 'SECRET-B' }]),
      { totalCount: 0, status: 'OK', orders: [{ accountNumber: 'B-2', orderNumber: 'SECRET-B' }] },
      { totalCount: 1, status: 'OK' },
    ];
    for (const response of bad) {
      const { client } = await harness(() => response);
      const result = await client.callTool({ name: 'list_orders', arguments: { account_number: 'A-1' } });
      expect(result.isError, JSON.stringify(response)).toBe(true);
      expect(JSON.stringify(result)).not.toContain('SECRET-B');
    }
  });

  it('accepts a valid empty scoped page and preserves an unfiltered listing', async () => {
    const { client, requests } = await harness((url) => url.searchParams.has('searchBy')
      ? { totalCount: 0, startCount: 0, endCount: 0, status: 'OK' }
      : page([{ accountNumber: 'B-2' }]));
    const empty = await client.callTool({ name: 'list_orders', arguments: { account_number: 'A-1' } });
    expect(empty.isError).not.toBe(true);
    expect(JSON.parse((empty.content as Array<{ text: string }>)[0].text).totalCount).toBe(0);
    const all = await client.callTool({ name: 'list_orders', arguments: { all_accounts: true } });
    expect(all.isError).not.toBe(true);
    expect(JSON.parse((all.content as Array<{ text: string }>)[0].text).order).toEqual([{ accountNumber: 'B-2' }]);
    expect(requests[1].searchParams.has('searchBy')).toBe(false);
  });
});
