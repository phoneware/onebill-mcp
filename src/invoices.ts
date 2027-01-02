/**
 * Billing-run answers: totals by invoice date, one run against another, and one
 * invoice reduced to its charge lines.
 *
 * `amount` is OneBill's invoice amount for the cycle; it does not include a
 * balance carried forward from earlier invoices, so summing it totals a run.
 */

import type { OneBillClient } from './onebill-client.js';
import { nodes } from './subscription-report.js';
import type { JsonValue } from './types.js';

const PAGE_SIZE = 1000;
/** Past this many rows a range is refused rather than totalled from part of it. */
const MAX_ROWS = 50_000;

interface InvoiceRow {
  invoiceNumber: string;
  accountNumber: string;
  date: string;
  amount: number;
  due: number;
  status: string;
  currency: string;
}

type Row = Record<string, unknown>;

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function list(response: unknown, key: string): Row[] {
  if (!isRow(response) || response.status !== 'OK') throw new Error(`Unrecognized OneBill ${key} response.`);
  const rows = response[key];
  if (rows === undefined && response.resultSize === 0) return [];
  if (!Array.isArray(rows) || !rows.every(isRow)) throw new Error(`Unrecognized OneBill ${key} response.`);
  return rows;
}

function toInvoice(row: Row): InvoiceRow {
  const { invoiceNumber, accountNumber, invoiceDate, amount, dueAmount, status, currency } = row;
  if (typeof invoiceNumber !== 'string' || typeof accountNumber !== 'string' || typeof invoiceDate !== 'string' ||
      typeof amount !== 'number' || typeof dueAmount !== 'number') {
    throw new Error('OneBill returned an invoice without a number, account, date or amount.');
  }
  return {
    invoiceNumber,
    accountNumber,
    date: invoiceDate.slice(0, 10),
    amount,
    due: dueAmount,
    status: typeof status === 'string' ? status : 'Unknown',
    currency: typeof currency === 'string' ? currency : '',
  };
}

function day(value: string): string {
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`"${value}" is not a date in YYYY-MM-DD form.`);
  }
  return value;
}

async function invoicesBetween(client: OneBillClient, from: string, to: string): Promise<InvoiceRow[]> {
  const invoices = new Map<string, InvoiceRow>();
  // Only an empty page ends the scan: a server-side row cap must not read as the last page.
  for (let offset = 0; ; ) {
    if (offset >= MAX_ROWS) throw new Error('That range holds too many invoices to total. Narrow the dates.');
    const page = list(await client.getInvoicesByDate(from, to, { offset, limit: PAGE_SIZE }), 'invoice');
    for (const row of page) {
      const invoice = toInvoice(row);
      // The date filter is undocumented: never total rows it failed to apply to.
      if (invoice.date < from || invoice.date > to) {
        throw new Error('OneBill ignored the invoice date filter, so no total can be given.');
      }
      invoices.set(invoice.invoiceNumber, invoice);
    }
    if (page.length === 0) return [...invoices.values()];
    offset += page.length;
  }
}

/** Amounts in different currencies are never added together. */
function requireOneCurrency(invoices: InvoiceRow[]): string | null {
  const currencies = [...new Set(invoices.map((invoice) => invoice.currency))];
  if (currencies.length > 1) throw new Error(`These invoices mix currencies (${currencies.join(', ')}), so they cannot be added up.`);
  return currencies[0] ?? null;
}

const cents = (amount: number): number => Math.round(amount * 100);
const money = (value: number): number => value / 100;

function sum(invoices: InvoiceRow[]) {
  return {
    invoice_count: invoices.length,
    account_count: new Set(invoices.map((invoice) => invoice.accountNumber)).size,
    total_amount: money(invoices.reduce((total, invoice) => total + cents(invoice.amount), 0)),
    total_due: money(invoices.reduce((total, invoice) => total + cents(invoice.due), 0)),
  };
}

function groups(invoices: InvoiceRow[], key: (invoice: InvoiceRow) => string) {
  const grouped = new Map<string, InvoiceRow[]>();
  for (const invoice of invoices) {
    const name = key(invoice);
    const group = grouped.get(name);
    if (group) group.push(invoice);
    else grouped.set(name, [invoice]);
  }
  return grouped;
}

function window(offset: number | undefined, limit: number | undefined, fallback: number, max: number) {
  return { start: Math.max(0, offset ?? 0), size: Math.min(max, Math.max(1, limit ?? fallback)) };
}

export async function invoiceTotals(
  client: OneBillClient,
  options: { from: string; to: string; includeInvoices: boolean; offset?: number; limit?: number },
) {
  const from = day(options.from);
  const to = day(options.to);
  if (to < from) throw new Error('to_date is before from_date.');
  const invoices = await invoicesBetween(client, from, to);
  const result = {
    from_date: from,
    to_date: to,
    currency: requireOneCurrency(invoices),
    ...sum(invoices),
    by_date: [...groups(invoices, (invoice) => invoice.date)].sort(([a], [b]) => a.localeCompare(b))
      .map(([date, group]) => ({ date, ...sum(group) })),
    by_status: [...groups(invoices, (invoice) => invoice.status)]
      .map(([status, group]) => ({ status, ...sum(group) })),
  };
  if (!options.includeInvoices) return result;
  const { start, size } = window(options.offset, options.limit, 100, 500);
  const ordered = [...invoices].sort((a, b) => a.date.localeCompare(b.date) || a.invoiceNumber.localeCompare(b.invoiceNumber));
  return {
    ...result,
    invoices: ordered.slice(start, start + size).map((invoice) => ({
      invoiceNumber: invoice.invoiceNumber,
      accountNumber: invoice.accountNumber,
      invoiceDate: invoice.date,
      amount: invoice.amount,
      dueAmount: invoice.due,
      status: invoice.status,
    })),
    next_offset: start + size < ordered.length ? start + size : null,
  };
}

/** Company name by account number, for every account the signed-in user can see. */
async function accountNames(client: OneBillClient): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (let offset = 0; offset < MAX_ROWS; ) {
    const page = list(await client.listSubscribers({ offset, limit: PAGE_SIZE }), 'subscriber');
    for (const row of page) {
      const name = row.companyName ?? row.accountName;
      if (typeof row.accountNumber === 'string' && typeof name === 'string') names.set(row.accountNumber, name);
    }
    if (page.length === 0) break;
    offset += page.length;
  }
  return names;
}

export async function compareBillingRuns(
  client: OneBillClient,
  options: { previous: string; current?: string; top?: number },
) {
  const previousDate = day(options.previous);
  let currentDate = options.current === undefined ? undefined : day(options.current);
  if (currentDate === undefined) {
    const newest = list(await client.getLatestInvoices(50), 'invoice').map(toInvoice).map((invoice) => invoice.date);
    if (newest.length === 0) throw new Error('OneBill has no invoices to compare.');
    currentDate = newest.sort().at(-1)!;
  }
  if (currentDate === previousDate) throw new Error('The two runs must be different invoice dates.');
  const current = await invoicesBetween(client, currentDate, currentDate);
  const previous = await invoicesBetween(client, previousDate, previousDate);
  requireOneCurrency([...current, ...previous]);
  const now = groups(current, (invoice) => invoice.accountNumber);
  const before = groups(previous, (invoice) => invoice.accountNumber);
  const total = (group: InvoiceRow[] | undefined) => (group ?? []).reduce((acc, invoice) => acc + cents(invoice.amount), 0);

  const both = [...now.keys()].filter((account) => before.has(account))
    .map((account) => ({ account, previous: total(before.get(account)), current: total(now.get(account)) }))
    .filter((row) => row.previous !== row.current)
    .sort((a, b) => Math.abs(b.current - b.previous) - Math.abs(a.current - a.previous));
  const only = (from: Map<string, InvoiceRow[]>, other: Map<string, InvoiceRow[]>) =>
    [...from].filter(([account]) => !other.has(account))
      .map(([account, group]) => ({ account, amount: total(group) }))
      .sort((a, b) => b.amount - a.amount);
  const added = only(now, before);
  const missing = only(before, now);

  const names = await accountNames(client);
  const who = (account: string) => ({ accountNumber: account, companyName: names.get(account) ?? null });
  const { size } = window(0, options.top, 25, 200);
  const alone = (rows: Array<{ account: string; amount: number }>) => ({
    count: rows.length,
    total_amount: money(rows.reduce((acc, row) => acc + row.amount, 0)),
    accounts: rows.slice(0, 500).map((row) => ({ ...who(row.account), amount: money(row.amount) })),
  });
  return {
    current: { date: currentDate, ...sum(current) },
    previous: { date: previousDate, ...sum(previous) },
    change: {
      total_amount: money(total(current) - total(previous)),
      invoice_count: current.length - previous.length,
    },
    changed_account_count: both.length,
    largest_changes: both.slice(0, size).map((row) => ({
      ...who(row.account),
      previous: money(row.previous),
      current: money(row.current),
      change: money(row.current - row.previous),
    })),
    new_accounts: alone(added),
    missing_accounts: alone(missing),
  };
}

const HEADER_FIELDS = ['invoiceNumber', 'accountNumber', 'invoiceDate', 'invoiceDuedate', 'cycleStart', 'cycleEnd', 'currency'];
const SECTION_FIELDS = ['accountSummary', 'enhancedAccountSummary', 'arEvents'];

/** One row per charge line, across the account and any sub-accounts it pays for. */
function chargeLines(accounts: unknown, account: unknown, lines: Row[]): Row[] {
  for (const node of nodes(accounts)) {
    const owner = node.accountNumber ?? account;
    for (const element of nodes(node.invoiceElements)) {
      const items = nodes(element.lineItems);
      for (const item of items.length ? items : [element]) {
        lines.push({
          accountNumber: owner ?? null,
          charge: element.invoiceElementName ?? null,
          description: item.description ?? null,
          quantity: item.quantity ?? element.overAllQuantity ?? null,
          unitPrice: item.unitPrice ?? null,
          amount: item.amount ?? element.totalAmount ?? null,
          startDate: item.startDate ?? null,
          endDate: item.endDate ?? null,
        });
      }
    }
    chargeLines(node.accountInvoiceElements, owner, lines);
  }
  return lines;
}

/** OneBill's invoice detail runs to megabytes; keep the header, the summaries and a page of charge lines. */
export function invoiceDetail(response: JsonValue, offset?: number, limit?: number) {
  const invoice = isRow(response) ? response.invoice : undefined;
  if (!isRow(invoice) || nodes(invoice.accountInvoiceElements).length === 0) {
    throw new Error('Unrecognized OneBill invoice detail response.');
  }
  const pick = (keys: string[]) => Object.fromEntries(keys.filter((key) => invoice[key] !== undefined).map((key) => [key, invoice[key]]));
  const lines = chargeLines(invoice.accountInvoiceElements, invoice.accountNumber, []);
  const { start, size } = window(offset, limit, 200, 500);
  return {
    ...pick(HEADER_FIELDS),
    ...pick(SECTION_FIELDS),
    total_lines: lines.length,
    lines: lines.slice(start, start + size),
    next_offset: start + size < lines.length ? start + size : null,
  };
}
