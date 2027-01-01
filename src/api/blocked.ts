import { RefusalError } from '../types.js';

/**
 * Billing changes this connector never sends (payment posting, order creation, bill-now and invoice
 * changes). Matched on method and endpoint, so every operation ID, documented variant or client
 * call that reaches one is refused.
 */
const BLOCKED: ReadonlyArray<[method: string, path: RegExp, what: string]> = [
  ['POST', /^\/rest\/paymentservice\/v\d+\/payment$/, 'Payment posting'],
  ['POST', /^\/rest\/orderservice\/v\d+\/order$/, 'Order creation (orders, quotes, drafts and subscription changes)'],
  ['POST', /^\/rest\/subscriberservice\/v\d+\/subscribers\/[^/]+\/bill$/, 'Bill-now'],
  ['POST', /^\/rest\/billingservice\/v\d+\/transactionlevelbillnow$/, 'Bill-now'],
  ['PUT', /^\/rest\/invoiceservice\/v\d+\/invoices\/[^/]+\/modify$/, 'Invoice modification'],
];

/** A quote update is also how a quote becomes an order. `reRate` is a different operation. */
const QUOTE_UPDATE = /^\/rest\/orderservice\/v\d+\/orders\/(?!rerate$)[^/]+$/;
/** The order states a quote update may carry: 1002 quote, 1009 and 1022 discarded. */
const QUOTE_STATES: readonly string[] = ['1002', '1009', '1022'];

/** Throw before a blocked change is previewed or sent. Reads always pass. */
export function assertAllowed(method: string, path: string, body: unknown): void {
  const verb = method.toUpperCase();
  if (verb === 'GET') return;
  const endpoint = decodeURIComponent(path.split(/[?#]/)[0])
    .toLowerCase()
    .replace(/;[^/]*/g, '')
    .replace(/\/{2,}/g, '/')
    .replace(/\/$/, '');
  let what = BLOCKED.find(([blockedVerb, pattern]) => blockedVerb === verb && pattern.test(endpoint))?.[2];
  if (!what && verb === 'PUT' && QUOTE_UPDATE.test(endpoint) &&
      !QUOTE_STATES.includes(String((body as { orderState?: unknown } | null | undefined)?.orderState))) {
    what = 'Order creation (a quote update is only sent with orderState 1002, 1009 or 1022)';
  }
  if (what) {
    throw new RefusalError('operation_blocked', `${what} is blocked in this OneBill connector. Nothing was sent to OneBill.`);
  }
}
