import { describe, expect, it } from 'vitest';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import { OneBillClient } from '../onebill-client.js';
import { getToolCatalog } from '../tools/catalog.js';

const CONFIG = { host: 'https://phoneware.mycloudbill.com', clientId: 'c', clientSecret: 's', tenantId: 'phoneware' };

const offer = (id: string, name: string, quantity = '1.0000000000') => ({
  name,
  subsOfferId: id,
  quantity,
  subscriptionCharge: [{ type: 'REC', name: 'MONTHLY' }],
});

const subscription = (id: string, state: string, name: string, attributes: Record<string, string> = {}) => ({
  subscriptionId: id,
  subscriptionIdentifier: `SUB${id}`,
  state,
  quantity: '1.0000000000',
  activationStartDate: '2025-01-01T00:00:00-08:00',
  subscriptionOffer: [offer(id, name)],
  subsServiceAttribute: Object.entries(attributes).map(([parameter, value]) => ({ parameter, value })),
});

const line = (offerId: string, code: string, price: number, recurring = true) => ({
  subsOfferId: offerId,
  productCode: `${code}-Retail`,
  productName: `${code} product`,
  priceplanCode: code,
  priceplanName: `${code} plan`,
  unitPrice: price,
  amount: price,
  isRecurringEvent: recurring,
});

/** OneBill collapses one-element lists to the bare object; a child account nests under its parent. */
const invoiceDocument = (lines: ReturnType<typeof line>[], childLines: ReturnType<typeof line>[] = []) => ({
  status: 'OK',
  invoice: {
    accountInvoiceElements: {
      invoiceElements: lines.map((item) => ({ lineItems: item })),
      ...(childLines.length ? { accountInvoiceElements: [{ invoiceElements: { lineItems: childLines } }] } : {}),
    },
  },
});

interface Account {
  subscriptions: unknown;
  invoices?: Array<{ invoiceNumber: string; accountNumber: string; invoiceDate: string }>;
  documents?: Record<string, unknown>;
}

function clientFor(account: Account) {
  const seen: string[] = [];
  const adapter = async (config: AxiosRequestConfig): Promise<AxiosResponse> => {
    const url = config.url ?? '';
    seen.push(url);
    let data: unknown = account.subscriptions;
    if (url.startsWith('/rest/InvoiceService/v1/invoices?')) data = { invoice: account.invoices ?? [] };
    const single = /^\/rest\/InvoiceService\/v1\/invoices\/([^?]+)\?contentType=json$/.exec(url);
    if (single) data = account.documents?.[single[1]];
    return { data, status: 200, statusText: 'OK', headers: {}, config: config as never };
  };
  return { client: new OneBillClient({ ...CONFIG, adapter, session: { accessToken: 't', username: 'u' } }), seen };
}

const report = (client: OneBillClient, args: Record<string, unknown> = {}) =>
  getToolCatalog({} as NodeJS.ProcessEnv)
    .find((tool) => tool.name === 'subscription_report')!
    .handler(client, { account_number: 'SR1707', ...args } as never) as Promise<{
    subscriptions: number;
    without_codes: number;
    codes_from_invoices: string[];
    active_summary: Array<Record<string, unknown>>;
    rows?: Array<Record<string, unknown>>;
  }>;

const invoice = (invoiceNumber: string, invoiceDate: string, accountNumber = 'SR1707') => ({
  invoiceNumber,
  invoiceDate,
  accountNumber,
});

describe('subscription_report', () => {
  it('joins each subscription to the codes and recurring price on the invoice line with its subsOfferId', async () => {
    const { client } = clientFor({
      subscriptions: {
        status: 'OK',
        subscriptions: [
          subscription('1', 'ACTIVE', 'IP Line', { 'Wholesale USOC Code': 'WNIP', 'Telephone Number': '5550100' }),
          subscription('2', 'ACTIVE', 'IP Line'),
          subscription('3', 'CLOSED', 'Old Fax'),
        ],
      },
      invoices: [invoice('INV-2', '2026-12-01')],
      documents: {
        'INV-2': invoiceDocument([line('1', 'WNIP', 25), line('1', 'WNIP', 9, false)], [line('2', 'WNIP', 25)]),
      },
    });

    const result = await report(client);

    expect(result.rows?.[0]).toMatchObject({
      subscription_identifier: 'SUB1',
      status: 'ACTIVE',
      quantity: 1,
      product_code: 'WNIP-Retail',
      price_plan_code: 'WNIP',
      price_plan_name: 'WNIP plan',
      recurring_unit_price: 25,
      recurring_amount: 25,
      wholesale_usoc: 'WNIP',
      telephone_number: '5550100',
    });
    expect(result.without_codes).toBe(1);
    expect(result.active_summary).toEqual([
      { price_plan_code: 'WNIP', product_code: 'WNIP-Retail', name: 'WNIP plan', subscriptions: 2, quantity: 2, recurring_amount: 50 },
    ]);
  });

  it('reads an older invoice only for an active subscription the newest one does not bill', async () => {
    const { client, seen } = clientFor({
      subscriptions: { status: 'OK', subscriptions: [subscription('1', 'ACTIVE', 'IP Line'), subscription('2', 'ACTIVE', 'DID')] },
      invoices: [invoice('OLD', '2026-10-01'), invoice('NEW', '2026-12-01'), invoice('MID', '2026-11-01')],
      documents: {
        NEW: invoiceDocument([line('1', 'NEWCODE', 30)]),
        MID: invoiceDocument([line('1', 'OLDCODE', 20), line('2', 'WDIDN', 1)]),
      },
    });

    const result = await report(client);

    expect(result.codes_from_invoices).toEqual(['NEW', 'MID']);
    expect(result.rows?.map((row) => row.price_plan_code)).toEqual(['NEWCODE', 'WDIDN']);
    expect(seen.filter((url) => url.includes('contentType=json'))).toHaveLength(2);
  });

  it('never guesses a code, and stops after three invoices', async () => {
    const empty = invoiceDocument([line('99', 'OTHER', 1)]);
    const { client } = clientFor({
      subscriptions: { status: 'OK', subscriptions: subscription('1', 'ACTIVE', 'IP Line') },
      invoices: ['A', 'B', 'C', 'D'].map((n, i) => invoice(n, `2026-0${9 - i}-01`)),
      documents: { A: empty, B: empty, C: empty, D: empty },
    });

    const result = await report(client);

    expect(result.codes_from_invoices).toEqual(['A', 'B', 'C']);
    expect(result.without_codes).toBe(1);
    expect(result.rows?.[0]).toMatchObject({ name: 'IP Line', price_plan_code: null, recurring_amount: null });
  });

  it('ignores another account’s invoices, which OneBill returns when it drops a filter', async () => {
    const { client, seen } = clientFor({
      subscriptions: { status: 'OK', subscriptions: [subscription('1', 'ACTIVE', 'IP Line')] },
      invoices: [invoice('THEIRS', '2026-12-15', 'SR9999'), invoice('OURS', '2026-12-01')],
      documents: { OURS: invoiceDocument([line('1', 'WNIP', 25)]) },
    });

    const result = await report(client);

    expect(result.codes_from_invoices).toEqual(['OURS']);
    expect(seen.join(' ')).not.toContain('THEIRS');
  });

  it('filters by state and can return the totals without the rows', async () => {
    const { client } = clientFor({
      subscriptions: { status: 'OK', subscriptions: [subscription('1', 'ACTIVE', 'IP Line'), subscription('2', 'CLOSED', 'Fax')] },
      invoices: [invoice('I', '2026-12-01')],
      documents: { I: invoiceDocument([line('1', 'WNIP', 25)]) },
    });

    const result = await report(client, { status: 'closed', summary_only: true });

    expect(result.subscriptions).toBe(1);
    expect(result.rows).toBeUndefined();
    expect(result.active_summary).toEqual([]);
  });

  it('refuses to report an empty account when OneBill did not answer OK', async () => {
    const { client } = clientFor({
      subscriptions: { validationResponse: { successful: false, validationErrorInfo: [{ code: 'S1', message: 'Invalid account' }] } },
    });
    await expect(report(client)).rejects.toThrow(/did not return subscriptions.*S1 Invalid account/);
  });

  it('says an unmatched account may be missing or empty, and never reports it as empty', async () => {
    const { client } = clientFor({
      subscriptions: {
        status: 'Bad Request',
        resultSize: 0,
        validationResponse: { validationErrorInfo: [{ code: '10WS0001', message: 'No Matching Object Found' }] },
      },
    });
    await expect(report(client)).rejects.toThrow(/either does not exist or has no subscriptions.*find_subscriber/);
  });

  it('refuses a missing account number', async () => {
    const { client, seen } = clientFor({ subscriptions: {} });
    await expect(report(client, { account_number: ' ' })).rejects.toThrow(/account_number/);
    expect(seen).toHaveLength(0);
  });
});
