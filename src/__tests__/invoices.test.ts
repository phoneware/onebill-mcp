import { describe, expect, it } from 'vitest';
import { compareBillingRuns, invoiceDetail, invoiceTotals } from '../invoices.js';
import { OneBillClient } from '../onebill-client.js';

const invoice = (accountNumber: string, date: string, amount: number, status = 'Due') => ({
  invoiceNumber: `IN-${accountNumber}-${date}`, accountNumber, invoiceDate: `${date}T00:00:00-08:00`,
  amount, dueAmount: status === 'Paid' ? 0 : amount, status, currency: '$',
});

const BOOK = [
  invoice('100', '2027-01-02', 0.1), invoice('200', '2027-01-02', 0.2), invoice('400', '2027-01-02', 50),
  invoice('100', '2026-12-02', 10, 'Paid'), invoice('200', '2026-12-02', 0.2), invoice('300', '2026-12-02', 75),
];

/** A tenant that filters by date only when told both ends, as OneBill does. */
function tenant(filters = true, cap = 1000) {
  return new OneBillClient({
    host: 'https://example.invalid', clientId: 'c', clientSecret: 's', tenantId: 't',
    session: { accessToken: 'token', username: 'alice' },
    adapter: async (config) => {
      const url = new URL(config.url ?? '', 'https://example.invalid');
      const q = url.searchParams;
      const start = Number(q.get('startCount'));
      const size = Math.min(cap, Number(q.get('resultCount')));
      const from = filters ? q.get('fromDate') : null;
      const to = q.get('toDate');
      const all = url.pathname.endsWith('/subscribers')
        ? [{ accountNumber: '100', companyName: 'Alpha' }, { accountNumber: '300', companyName: 'Gamma' }]
        : BOOK.filter((row) => !from || !to || (row.invoiceDate.slice(0, 10) >= from && row.invoiceDate.slice(0, 10) <= to));
      const page = all.slice(start, start + size);
      const key = url.pathname.endsWith('/subscribers') ? 'subscriber' : 'invoice';
      return { config, status: 200, statusText: 'OK', headers: {}, data: { status: 'OK', resultSize: page.length, [key]: page } };
    },
  });
}

describe('invoice totals', () => {
  it('totals one run to the cent, split by date and status', async () => {
    expect(await invoiceTotals(tenant(), { from: '2027-01-02', to: '2027-01-02', includeInvoices: false })).toMatchObject({
      invoice_count: 3, account_count: 3, total_amount: 50.3, total_due: 50.3,
      by_date: [{ date: '2027-01-02', invoice_count: 3 }],
    });
  });

  it('totals every row when the server caps a page below what was asked', async () => {
    const result = await invoiceTotals(tenant(true, 2), { from: '2026-12-02', to: '2027-01-02', includeInvoices: false });
    expect(result).toMatchObject({ invoice_count: 6, total_amount: 135.5 });
  });

  it('refuses to total when OneBill ignores the date filter', async () => {
    await expect(invoiceTotals(tenant(false), { from: '2027-01-02', to: '2027-01-02', includeInvoices: false }))
      .rejects.toThrow(/ignored the invoice date filter/);
  });

  it('refuses dates that do not exist and reversed ranges', async () => {
    const options = { includeInvoices: false };
    await expect(invoiceTotals(tenant(), { ...options, from: '2026-02-30', to: '2026-03-01' })).rejects.toThrow(/YYYY-MM-DD/);
    await expect(invoiceTotals(tenant(), { ...options, from: '2027-01-02', to: '2026-12-02' })).rejects.toThrow(/before/);
  });
});

describe('billing run comparison', () => {
  it('finds the newest run and reports changed, new and missing accounts with names', async () => {
    const result = await compareBillingRuns(tenant(), { previous: '2026-12-02' });
    expect(result.current).toMatchObject({ date: '2027-01-02', total_amount: 50.3 });
    expect(result.change).toEqual({ total_amount: -34.9, invoice_count: 0 });
    expect(result.largest_changes).toEqual([{ accountNumber: '100', companyName: 'Alpha', previous: 10, current: 0.1, change: -9.9 }]);
    expect(result.new_accounts.accounts).toEqual([{ accountNumber: '400', companyName: null, amount: 50 }]);
    expect(result.missing_accounts.accounts).toEqual([{ accountNumber: '300', companyName: 'Gamma', amount: 75 }]);
  });
});

describe('invoice detail', () => {
  const response = { invoice: {
    invoiceNumber: 'IN-1', accountNumber: '100', payInvoiceURL: 'https://pay.example.invalid',
    accountInvoiceElements: [{ accountNumber: '100', invoiceElements: [
      { invoiceElementName: 'Seat', lineItems: [{ description: 'Monthly', amount: 20 }, { description: 'Setup', amount: 5 }] },
    ], accountInvoiceElements: [{ accountNumber: '101', invoiceElements: [{ invoiceElementName: 'Fee', totalAmount: 1 }] }] }],
  } };

  it('flattens sub-account charge lines and pages them', () => {
    const first = invoiceDetail(response, 0, 2);
    expect(first).toMatchObject({ invoiceNumber: 'IN-1', total_lines: 3, next_offset: 2 });
    expect(first.lines.map((line) => [line.accountNumber, line.charge, line.amount])).toEqual([['100', 'Seat', 20], ['100', 'Seat', 5]]);
    expect(invoiceDetail(response, 2, 2)).toMatchObject({ lines: [{ accountNumber: '101', charge: 'Fee', amount: 1 }], next_offset: null });
    expect(first).not.toHaveProperty('payInvoiceURL');
  });
});

describe('a single-item invoice', () => {
  it('reads lists OneBill wrote as bare objects', () => {
    const detail = invoiceDetail({ invoice: { accountNumber: '100', accountInvoiceElements: {
      invoiceElements: { invoiceElementName: 'Seat', totalAmount: 25, lineItems: { amount: 20 } },
    } } });
    expect(detail.lines).toMatchObject([{ accountNumber: '100', charge: 'Seat', amount: 20 }]);
  });
});

describe('OSS sign-in', () => {
  const signIn = async (oss: unknown) => {
    const seen: Array<{ url: string; data: unknown }> = [];
    const client = new OneBillClient({
      host: 'https://example.invalid', clientId: 'c', clientSecret: 's', tenantId: 'acme',
      adapter: async (config) => {
        seen.push({ url: config.url ?? '', data: config.data });
        const data = config.url?.startsWith('/proactive') ? oss : { access_token: 'billing' };
        return { config, status: 200, statusText: 'OK', headers: {}, data };
      },
    });
    return { session: await client.authenticate('pat', 'p4ss'), seen };
  };

  it('signs in with base64 values and keeps the OSS token', async () => {
    const { session, seen } = await signIn({ status: 'Success', accessToken: 'device' });
    expect(session).toMatchObject({ accessToken: 'billing', ossAccessToken: 'device' });
    expect(JSON.parse(seen[1].data as string)).toEqual({ tenantId: 'YWNtZQ==', username: 'cGF0', password: 'cDRzcw==' });
  });

  it('still signs in to billing when OSS refuses the user', async () => {
    const { session } = await signIn({ status: 'Failed', accessToken: null });
    expect(session.accessToken).toBe('billing');
    expect(session).not.toHaveProperty('ossAccessToken');
  });
});
