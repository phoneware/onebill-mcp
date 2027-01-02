import { describe, expect, it, vi } from 'vitest';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import { OneBillClient, readAllPages, inBandRefusals, rowsOf } from '../onebill-client.js';
import { getToolCatalog } from '../tools/catalog.js';

const CONFIG = { host: 'https://phoneware.mycloudbill.com', clientId: 'c', clientSecret: 's', tenantId: 'phoneware' };
const SESSION = { accessToken: 'ob-token', username: 'csr.user' };

type Reply = { status: number; data?: unknown; headers?: Record<string, string> };

/** A client whose adapter plays back the given replies in order and records every request. */
function scripted(replies: Reply[]) {
  const seen: Array<{ method?: string; url?: string; data: unknown }> = [];
  let index = 0;
  const adapter = async (config: AxiosRequestConfig): Promise<AxiosResponse> => {
    seen.push({ method: config.method?.toUpperCase(), url: config.url, data: config.data });
    const reply = replies[Math.min(index++, replies.length - 1)];
    return { data: reply.data ?? {}, status: reply.status, statusText: '', headers: reply.headers ?? {}, config: config as never };
  };
  const sleeps: number[] = [];
  const client = new OneBillClient({ ...CONFIG, adapter, session: SESSION, sleep: async (ms) => void sleeps.push(ms) });
  return { client, seen, sleeps };
}

describe('orders', () => {
  const fulfilledDate = '2026-12-23T00:00:00-07:00';
  const elements = [{ type: 2, referenceId: 77, quantity: 2, fulfilledDate }];

  it('sends a placed, not yet invoiced order with only the new line', async () => {
    const { client, seen } = scripted([{ status: 200, data: {} }]);
    await client.validateOrder('2938', elements);
    expect(JSON.parse(seen[0].data as string)).toEqual({
      accountNumber: '2938',
      orderState: 1005,
      billThisOrder: false,
      orderElement: [{ type: 2, referenceId: 77, quantity: 2, fulfilledDate, actionType: 'New' }],
    });
    expect(seen[0].url).toBe('/rest/OrderService/v1/order/validate');
  });

  it('validate_order is a read and reports refusals instead of throwing', async () => {
    const refusal = { validationResponse: { validationErrorInfo: [{ code: 'X1', message: 'nope' }] } };
    const { client } = scripted([{ status: 200, data: refusal }]);
    const tool = getToolCatalog({} as NodeJS.ProcessEnv).find((t) => t.name === 'validate_order')!;
    expect(tool.readOnly).toBe(true);
    expect(await tool.handler(client, { account_number: '2938', elements })).toMatchObject({ ok: false, problems: ['X1 nope'] });
  });
});

describe('in-band refusals', () => {
  it('turns an HTTP 200 whose validationResponse refuses into an error', async () => {
    const refusal = { validationResponse: { successful: false, validationErrorInfo: [{ code: 'P1', message: 'Invoice already paid' }] } };
    const { client } = scripted([{ status: 200, data: refusal }]);
    await expect(client.postPayment({ method: 'CASH', amount: 5, invoiceNumber: 'IN-1' })).rejects.toThrow(/Invoice already paid/);
  });

  it('treats a write answered with any status but OK as a refusal', async () => {
    const { client } = scripted([{ status: 200, data: { status: 'FAILED' } }]);
    await expect(client.postPayment({ method: 'CASH', amount: 5, invoiceNumber: 'IN-1' })).rejects.toThrow(/status FAILED/);
  });

  it('reads a clean body as no refusals', () => {
    expect(inBandRefusals({ validationResponse: { successful: true } })).toEqual([]);
    expect(inBandRefusals({ orderNumber: 'ORD-1' })).toEqual([]);
    expect(inBandRefusals(null)).toEqual([]);
    expect(inBandRefusals({ validationResponse: { successful: false } })).toHaveLength(1);
  });
});

describe('retry', () => {
  it('retries a read through a 503 and then succeeds', async () => {
    const { client, seen, sleeps } = scripted([{ status: 503 }, { status: 503 }, { status: 200, data: { ok: 1 } }]);
    await expect(client.request('GET', '/rest/x')).resolves.toEqual({ ok: 1 });
    expect(seen).toHaveLength(3);
    expect(sleeps).toEqual([300, 1200]);
  });

  it('gives up after two retries and surfaces the last status', async () => {
    const { client, seen } = scripted([{ status: 502 }]);
    await expect(client.request('GET', '/rest/x')).rejects.toMatchObject({ status: 502 });
    expect(seen).toHaveLength(3);
  });

  it('honours Retry-After, capped at five seconds', async () => {
    const { client, sleeps } = scripted([{ status: 429, headers: { 'retry-after': '2' } }, { status: 429, headers: { 'retry-after': '600' } }, { status: 200 }]);
    await client.request('GET', '/rest/x');
    expect(sleeps).toEqual([2000, 5000]);
  });

  it('does not retry a client error', async () => {
    const { client, seen } = scripted([{ status: 404 }]);
    await expect(client.request('GET', '/rest/x')).rejects.toMatchObject({ status: 404 });
    expect(seen).toHaveLength(1);
  });

  it('never retries a write, even on a 503, because it could apply twice', async () => {
    const { client, seen } = scripted([{ status: 503 }, { status: 200 }]);
    await expect(client.postPayment({ method: 'CASH', amount: 5, accountNumber: '2938' })).rejects.toMatchObject({ status: 503 });
    expect(seen).toHaveLength(1);
  });

  it('retries an order validation, which is a POST that only reads', async () => {
    const { client, seen } = scripted([{ status: 503 }, { status: 200, data: {} }]);
    await client.validateOrder('SR1707', [{ referenceId: 77, quantity: 1, fulfilledDate: '2026-12-23T00:00:00-07:00' }]);
    expect(seen).toHaveLength(2);
  });
});

describe('paging', () => {
  const page = (n: number) => ({ totalCount: 999, invoice: Array.from({ length: n }, (_, i) => ({ i })) });

  it('reads until a short page and reports it complete', async () => {
    const fetchPage = vi.fn().mockResolvedValueOnce(page(50)).mockResolvedValueOnce(page(50)).mockResolvedValueOnce(page(7));
    const result = (await readAllPages(fetchPage, 50)) as { invoice: unknown[]; paging: unknown };
    expect(result.invoice).toHaveLength(107);
    expect(result.paging).toEqual({ pages: 3, rows: 107, complete: true });
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([0, 50, 100]);
  });

  it('stops at the page cap and says it is incomplete, with where to resume', async () => {
    const fetchPage = vi.fn().mockResolvedValue(page(50));
    const result = (await readAllPages(fetchPage, 50)) as { paging: { complete: boolean; nextOffset: number } };
    expect(fetchPage).toHaveBeenCalledTimes(40);
    expect(result.paging).toMatchObject({ complete: false, nextOffset: 2000 });
  });

  it('does not guess when rows cannot be identified', async () => {
    const fetchPage = vi.fn().mockResolvedValue({ a: [1], b: [2] });
    const result = (await readAllPages(fetchPage, 50)) as { paging: string };
    expect(fetchPage).toHaveBeenCalledOnce();
    expect(result.paging).toMatch(/could not be identified/);
  });

  it('finds rows only when exactly one top-level array exists', () => {
    expect(rowsOf({ invoice: [1], totalDueAmount: 0 })).toEqual({ key: 'invoice', rows: [1] });
    expect(rowsOf({ a: [], b: [] })).toBeUndefined();
    expect(rowsOf([1])).toBeUndefined();
  });
});
