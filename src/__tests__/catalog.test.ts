import { describe, expect, it, vi } from 'vitest';
import { getToolCatalog, READ_TOOLS } from '../tools/catalog.js';
import type { OneBillClient } from '../onebill-client.js';

function tool(name: string) {
  const found = READ_TOOLS.find((t) => t.name === name);
  if (!found) throw new Error(`no such tool: ${name}`);
  return found;
}

/** A client stub that records calls and returns whatever it is told to. */
function fakeClient(overrides: Partial<Record<keyof OneBillClient, unknown>> = {}) {
  return {
    searchSubscribers: vi.fn().mockResolvedValue({ ok: true }),
    getSubscriber: vi.fn().mockResolvedValue({ accountNumber: 'SR1707' }),
    getInvoices: vi.fn().mockResolvedValue({ invoices: [] }),
    getInvoice: vi.fn().mockResolvedValue({ invoice: 'x' }),
    getSubscriberDocuments: vi.fn().mockResolvedValue({ documents: [] }),
    getOrders: vi.fn().mockResolvedValue({ orders: [] }),
    searchUsers: vi.fn().mockResolvedValue({ users: [] }),
    request: vi.fn().mockResolvedValue({ raw: true }),
    getSubscriptions: vi.fn().mockResolvedValue({ status: 'OK', subscriptions: [] }),
    modifyInvoice: vi.fn().mockResolvedValue({ done: true }),
    generateBill: vi.fn().mockResolvedValue({ invoiceNumber: 'INV-9' }),
    ...overrides,
  } as unknown as OneBillClient;
}

describe('read-only catalog', () => {
  it('never exposes billing mutations, even with legacy write configuration', () => {
    for (const env of [{}, { ONEBILL_ENABLE_WRITES: 'true' }]) {
      const tools = getToolCatalog(env as NodeJS.ProcessEnv);
      const names = tools.map((item) => item.name);
      for (const name of ['post_payment', 'create_order', 'generate_bill', 'reprint_invoice', 'regenerate_invoice']) {
        expect(names).not.toContain(name);
      }
      expect(names).toEqual(expect.arrayContaining(['list_invoices', 'validate_order', 'subscription_report', 'call_onebill_api']));
      expect(tools.every((item) => item.readOnly)).toBe(true);
    }
  });
});

describe('exact account matching', () => {
  it('excludes subscriber prefix matches', async () => {
    const client = fakeClient({ searchSubscribers: vi.fn().mockResolvedValue({
      status: 'OK', subscriber: [{ accountNumber: '47548' }, { accountNumber: '47549' }],
    }) });
    const result = await tool('find_subscriber').handler(client, { query: '4754', by: 'accountNumber' });
    expect(result).toMatchObject({ subscriber: [], totalCount: 0 });
  });

  it('excludes invoices for a longer account number', async () => {
    const client = fakeClient({ getInvoices: vi.fn().mockResolvedValue({
      status: 'OK', invoice: [{ accountNumber: '28605' }, { accountNumber: '2860' }],
    }) });
    const result = await tool('list_invoices').handler(client, { account_number: '2860' });
    expect(result).toMatchObject({ invoice: [{ accountNumber: '2860' }] });
  });

  it('returns an empty invoice list when OneBill omits the array', async () => {
    const client = fakeClient({ getInvoices: vi.fn().mockResolvedValue({ status: 'OK', resultSize: 0 }) });
    const result = await tool('list_invoices').handler(client, { account_number: '123' });
    expect(result).toMatchObject({ invoice: [], resultSize: 0 });
  });
});

describe('argument validation', () => {
  it('rejects a missing account number rather than calling OneBill', async () => {
    const client = fakeClient();
    await expect(tool('get_subscriber').handler(client, {})).rejects.toThrow(/account_number/);
    expect(client.getSubscriber).not.toHaveBeenCalled();
  });

  it('rejects a blank query', async () => {
    await expect(tool('find_subscriber').handler(fakeClient(), { query: '   ' })).rejects.toThrow(/query/);
  });

  it('rejects a find_user search field OneBill does not support', async () => {
    await expect(
      tool('find_user').handler(fakeClient(), { by: 'email', value: 'a@b.c' }),
    ).rejects.toThrow(/userName or userRole/);
  });
});

describe('call_onebill_api', () => {
  it('refuses paths outside /rest/', async () => {
    const client = fakeClient();
    await expect(tool('call_onebill_api').handler(client, { path: '/oauth/token' })).rejects.toThrow(/\/rest\//);
    expect(client.request).not.toHaveBeenCalled();
  });

  it('issues a GET for an allowed path and passes query through', async () => {
    const client = fakeClient();
    await tool('call_onebill_api').handler(client, {
      path: '/rest/BillingService/v1/bills',
      query: { accountNumber: 'SR1707' },
    });
    expect(client.request).toHaveBeenCalledWith('GET', '/rest/BillingService/v1/bills', {
      query: { accountNumber: 'SR1707' },
    });
  });

  it('ignores a non-object query instead of failing the call', async () => {
    const client = fakeClient();
    await tool('call_onebill_api').handler(client, { path: '/rest/x', query: 'nope' });
    expect(client.request).toHaveBeenCalledWith('GET', '/rest/x', { query: undefined });
  });
});

describe('account_summary', () => {
  it('gathers subscriber, invoices, and documents in one answer', async () => {
    const client = fakeClient();
    const result = (await tool('account_summary').handler(client, { account_number: 'SR1707' })) as Record<
      string,
      unknown
    >;
    expect(result.account_number).toBe('SR1707');
    expect(result.subscriber).toEqual({ accountNumber: 'SR1707' });
    expect(client.getInvoices).toHaveBeenCalledWith('SR1707', { limit: 5 });
  });

  it('reports a failed section instead of failing the whole summary', async () => {
    const client = fakeClient({
      getSubscriberDocuments: vi.fn().mockRejectedValue(new Error('documents service down')),
    } as never);

    const result = (await tool('account_summary').handler(client, { account_number: 'SR1707' })) as Record<
      string,
      { error?: string }
    >;

    expect(result.subscriber).toEqual({ accountNumber: 'SR1707' });
    expect(result.documents.error).toContain('documents service down');
  });
});

describe('catalog shape', () => {
  it('gives every tool a description long enough to route on', () => {
    for (const t of READ_TOOLS) {
      expect(t.description.length, `${t.name} description`).toBeGreaterThan(40);
      expect(t.inputSchema.type).toBe('object');
    }
  });

  it('has unique tool names', () => {
    const names = READ_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
