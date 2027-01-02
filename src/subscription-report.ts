/**
 * The Subscription Report: what an account owns, with the codes it is billed under.
 *
 * OneBill's subscription records carry quantity, state and service attributes but no product or
 * price plan code. Its invoices carry both, on lines that name the same `subsOfferId`. This joins
 * the two over the supported REST API. The web app's own report is not reachable with an API token:
 * it sits behind a cookie login.
 *
 * A code is never guessed. A subscription no read invoice bills has null codes and is counted.
 */

import { inBandRefusals, type OneBillClient } from './onebill-client.js';
import { OneBillError, type JsonValue } from './types.js';

/** How many invoices, newest first, may be read looking for a subscription's codes. */
const MAX_INVOICES = 3;

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => value !== null && typeof value === 'object' && !Array.isArray(value);

/** OneBill writes a one-element list as the bare object. */
export const nodes = (value: unknown): Node[] => (Array.isArray(value) ? value.filter(isNode) : isNode(value) ? [value] : []);

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : typeof value === 'number' ? String(value) : null;

const amount = (value: unknown): number => (Number.isFinite(Number(value)) ? Number(value) : 0);

const cents = (value: number): number => Math.round(value * 100) / 100;

interface Billed {
  productCode: string | null;
  productName: string | null;
  pricePlanCode: string;
  pricePlanName: string | null;
  recurringUnitPrice: number | null;
  recurringAmount: number | null;
}

/**
 * Every charge line of an invoice, by position: `invoiceElements[].lineItems[]`, on this account and
 * any child account nested under it. Tax lines reuse the name `lineItems` deeper down and are not
 * walked.
 */
function chargeLines(node: unknown, out: Node[] = []): Node[] {
  for (const account of nodes(node)) {
    for (const element of nodes(account.invoiceElements)) out.push(...nodes(element.lineItems));
    chargeLines(account.accountInvoiceElements, out);
  }
  return out;
}

/** Add one invoice's codes and recurring prices, keyed by subsOfferId. A newer invoice already read wins. */
function addBilled(document: unknown, billed: Map<string, Billed>): void {
  const invoice = isNode(document) && isNode(document.invoice) ? document.invoice : undefined;
  const found = new Map<string, Billed>();
  for (const line of chargeLines(invoice?.accountInvoiceElements)) {
    const offer = text(line.subsOfferId);
    const pricePlanCode = text(line.priceplanCode);
    if (offer === null || pricePlanCode === null) continue;
    let entry = found.get(offer);
    if (!entry) {
      entry = {
        productCode: text(line.productCode),
        productName: text(line.productName),
        pricePlanCode,
        pricePlanName: text(line.priceplanName),
        recurringUnitPrice: null,
        recurringAmount: null,
      };
      found.set(offer, entry);
    }
    if (line.isRecurringEvent === true || line.isRecurringEvent === 'true') {
      entry.recurringUnitPrice = amount(line.unitPrice);
      entry.recurringAmount = cents((entry.recurringAmount ?? 0) + amount(line.amount));
    }
  }
  for (const [offer, entry] of found) if (!billed.has(offer)) billed.set(offer, entry);
}

/** This account's invoice numbers, newest first. OneBill ignores query parameters it does not know. */
function invoiceNumbers(response: unknown, accountNumber: string): string[] {
  return nodes(isNode(response) ? response.invoice : undefined)
    .filter((invoice) => text(invoice.accountNumber) === accountNumber)
    .sort((a, b) => Date.parse(String(b.invoiceDate)) - Date.parse(String(a.invoiceDate)))
    .map((invoice) => text(invoice.invoiceNumber))
    .filter((number): number is string => number !== null);
}

const attribute = (subscription: Node, parameter: string): string | null =>
  text(nodes(subscription.subsServiceAttribute).find((entry) => entry.parameter === parameter)?.value);

export async function subscriptionReport(
  client: OneBillClient,
  accountNumber: string,
  options: { status?: string; summaryOnly?: boolean } = {},
): Promise<JsonValue> {
  const response: unknown = await client.getSubscriptions(accountNumber);
  if (!isNode(response) || response.status !== 'OK') {
    const refusals = inBandRefusals(response);
    // OneBill answers a missing account and an account with no subscriptions identically.
    const unmatched = refusals.some((refusal) => refusal.startsWith('10WS0001'))
      ? '. The account either does not exist or has no subscriptions; confirm the number with find_subscriber'
      : '';
    throw new OneBillError(
      `OneBill did not return subscriptions for account ${accountNumber}${refusals.length ? `: ${refusals.join('; ')}` : ''}${unmatched}`,
      200,
      '/rest/SubscriberService/v1/subscribers/{account}/subscriptions',
      response,
    );
  }

  const offers = nodes(response.subscriptions).flatMap((subscription) =>
    nodes(subscription.subscriptionOffer).map((offer) => ({ subscription, offer })),
  );

  const needed = offers
    .filter(({ subscription }) => subscription.state !== 'CLOSED')
    .map(({ offer }) => text(offer.subsOfferId));
  const billed = new Map<string, Billed>();
  const invoicesRead: string[] = [];
  if (offers.length > 0) {
    const numbers = invoiceNumbers(await client.getInvoices(accountNumber, { limit: 50 }), accountNumber);
    for (const number of numbers.slice(0, MAX_INVOICES)) {
      addBilled(await client.getInvoice(number, 'json'), billed);
      invoicesRead.push(number);
      if (needed.every((offer) => offer !== null && billed.has(offer))) break;
    }
  }

  const rows = offers
    .map(({ subscription, offer }) => {
      const codes = billed.get(text(offer.subsOfferId) ?? '');
      return {
        subscription_id: text(subscription.subscriptionId),
        subscription_identifier: text(subscription.subscriptionIdentifier),
        status: text(subscription.state),
        name: text(offer.name),
        quantity: amount(offer.quantity ?? subscription.quantity),
        product_code: codes?.productCode ?? null,
        product_name: codes?.productName ?? null,
        price_plan_code: codes?.pricePlanCode ?? null,
        price_plan_name: codes?.pricePlanName ?? null,
        recurring_unit_price: codes?.recurringUnitPrice ?? null,
        recurring_amount: codes?.recurringAmount ?? null,
        charge_types: [...new Set(nodes(offer.subscriptionCharge).map((charge) => String(charge.type)))],
        wholesale_usoc: attribute(subscription, 'Wholesale USOC Code'),
        telephone_number: attribute(subscription, 'Telephone Number'),
        start_date: text(subscription.activationStartDate),
        end_date: text(subscription.activationEndDate),
      };
    })
    .filter((row) => options.status === undefined || row.status?.toUpperCase() === options.status.toUpperCase());

  const groups = new Map<
    string,
    { price_plan_code: string | null; product_code: string | null; name: string | null; subscriptions: number; quantity: number; recurring_amount: number }
  >();
  for (const row of rows) {
    if (row.status !== 'ACTIVE') continue;
    const key = JSON.stringify([row.price_plan_code, row.product_code, row.price_plan_code === null ? row.name : null]);
    const group = groups.get(key) ?? {
      price_plan_code: row.price_plan_code,
      product_code: row.product_code,
      name: row.price_plan_name ?? row.name,
      subscriptions: 0,
      quantity: 0,
      recurring_amount: 0,
    };
    group.subscriptions += 1;
    group.quantity += row.quantity;
    group.recurring_amount = cents(group.recurring_amount + (row.recurring_amount ?? 0));
    groups.set(key, group);
  }

  return {
    account_number: accountNumber,
    subscriptions: rows.length,
    without_codes: rows.filter((row) => row.price_plan_code === null).length,
    codes_from_invoices: invoicesRead,
    active_summary: [...groups.values()],
    ...(options.summaryOnly ? {} : { rows }),
  };
}
