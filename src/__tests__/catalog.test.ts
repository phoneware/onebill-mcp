import { describe, expect, it, vi } from 'vitest';
import { getToolCatalog, writesEnabled, READ_TOOLS, WRITE_TOOLS } from '../tools/catalog.js';
import type { OneBillClient } from '../onebill-client.js';

function tool(name: string) {
  const found = [...READ_TOOLS, ...WRITE_TOOLS].find((t) => t.name === name);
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
    runReport: vi.fn().mockResolvedValue({ rows: [] }),
    subscriptionReport: vi.fn().mockResolvedValue({ rows: [] }),
    modifyInvoice: vi.fn().mockResolvedValue({ done: true }),
    generateBill: vi.fn().mockResolvedValue({ invoiceNumber: 'INV-9' }),
    ...overrides,
  } as unknown as OneBillClient;
}

describe('write gating', () => {
  it('hides write tools unless the deployment opts in', () => {
    const names = getToolCatalog({} as NodeJS.ProcessEnv).map((t) => t.name);
    expect(names).not.toContain('generate_bill');
    expect(names).not.toContain('reprint_invoice');
    expect(names).toContain('list_invoices');
  });

  it('exposes them when ONEBILL_ENABLE_WRITES is set', () => {
    const names = getToolCatalog({ ONEBILL_ENABLE_WRITES: 'true' } as NodeJS.ProcessEnv).map((t) => t.name);
    expect(names).toContain('generate_bill');
    expect(names).toContain('regenerate_invoice');
  });

  it('accepts only affirmative values', () => {
    expect(writesEnabled({ ONEBILL_ENABLE_WRITES: 'false' } as NodeJS.ProcessEnv)).toBe(false);
    expect(writesEnabled({ ONEBILL_ENABLE_WRITES: '0' } as NodeJS.ProcessEnv)).toBe(false);
    expect(writesEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(writesEnabled({ ONEBILL_ENABLE_WRITES: 'YES' } as NodeJS.ProcessEnv)).toBe(true);
  });

  it('marks every write tool as not read-only', () => {
    expect(WRITE_TOOLS.every((t) => t.readOnly === false)).toBe(true);
    expect(READ_TOOLS.every((t) => t.readOnly === true)).toBe(true);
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

describe('subscription_report', () => {
  it('asks for one account and defaults paging to the first page', async () => {
    const client = fakeClient();
    await tool('subscription_report').handler(client, { account_number: '2938' });
    expect(client.subscriptionReport).toHaveBeenCalledWith('2938', {
      startCount: undefined,
      resultCount: undefined,
      status: undefined,
      includeCancelledProvisioning: false,
    });
  });

  it('passes paging through and refuses a missing account', async () => {
    const client = fakeClient();
    await tool('subscription_report').handler(client, {
      account_number: '2938',
      start_count: 50,
      result_count: 500,
    });
    expect(client.subscriptionReport).toHaveBeenCalledWith('2938', expect.objectContaining({ startCount: 50, resultCount: 500 }));
    await expect(tool('subscription_report').handler(client, {})).rejects.toThrow(/account_number/);
  });
});

describe('run_onebill_report', () => {
  it('runs a named report with report_* parameters', async () => {
    const client = fakeClient();
    await tool('run_onebill_report').handler(client, {
      report_name: 'Subscription Report',
      parameters: { report_account_number: '2938', report_startCount: 0, report_partyRoleId: null },
    });
    expect(client.runReport).toHaveBeenCalledWith('Subscription Report', {
      report_account_number: '2938',
      report_startCount: 0,
      report_partyRoleId: null,
    });
  });

  it('rejects parameters that are not report_* fields, nested values, or a path-like name', async () => {
    const client = fakeClient();
    const run = (args: Record<string, unknown>) => tool('run_onebill_report').handler(client, args as never);
    await expect(run({ report_name: 'X', parameters: { isExportCall: true } })).rejects.toThrow(/report_/);
    await expect(run({ report_name: 'X', parameters: { report_a: { b: 1 } } })).rejects.toThrow(/string, number/);
    await expect(run({ report_name: '../../rest/x' })).rejects.toThrow(/report name/);
    await expect(run({ report_name: 'X', parameters: ['a'] })).rejects.toThrow(/flat object/);
    expect(client.runReport).not.toHaveBeenCalled();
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
    for (const t of [...READ_TOOLS, ...WRITE_TOOLS]) {
      expect(t.description.length, `${t.name} description`).toBeGreaterThan(40);
      expect(t.inputSchema.type).toBe('object');
    }
  });

  it('has unique tool names', () => {
    const names = [...READ_TOOLS, ...WRITE_TOOLS].map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
