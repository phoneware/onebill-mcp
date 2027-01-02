/**
 * The tool catalog.
 *
 * Shaped around the questions people actually bring to billing ("what does
 * this customer owe", "why did they get suspended", "send me that invoice")
 * rather than mirroring OneBill's service decomposition. One question should
 * cost one tool call where possible, which is why `account_summary` exists at
 * all: subscriber, invoices, and documents in a single answer.
 *
 * Billing mutations are not exposed by this connector.
 */

import { inBandRefusals, readAllPages, type OneBillClient, type OrderElement } from '../onebill-client.js';
import type { JsonValue, OneBillSession } from '../types.js';
import { subscriptionReport } from '../subscription-report.js';
import { compareBillingRuns, invoiceDetail, invoiceTotals } from '../invoices.js';
import { buildApiTools } from './api-tools.js';
import type { ConfirmationService } from '../api/confirmation.js';

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    additionalProperties?: boolean;
    required?: string[];
  };
  /** False for anything that changes state or sends mail. */
  readOnly: boolean;
  handler: (client: OneBillClient, args: Record<string, JsonValue>) => Promise<unknown>;
}

const str = (description: string) => ({ type: 'string', description });
const int = (description: string, def?: number) => ({
  type: 'integer',
  description,
  ...(def === undefined ? {} : { default: def }),
});

function requireString(args: Record<string, JsonValue>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`"${key}" is required and must be a non-empty string`);
  }
  return value;
}

/** The order elements a caller passed: a non-empty list of flat objects. Field filtering happens in the client. */
function requireElements(args: Record<string, JsonValue>): OrderElement[] {
  const value = args.elements;
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) {
    throw new Error('"elements" must be a list of 1 to 50 order elements');
  }
  for (const element of value) {
    if (element === null || typeof element !== 'object' || Array.isArray(element)) {
      throw new Error('each order element must be an object');
    }
  }
  return value as unknown as OrderElement[];
}

const ORDER_ELEMENT_SCHEMA = {
  type: 'array',
  description: 'The new subscription lines to add, one element per price plan. Any other field is refused.',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      type: { type: 'integer', description: '2 for a product, 1 for a bundle' },
      referenceId: {
        type: 'integer',
        description: 'The price plan ID, not its code: pricePlanInfos[].id from /rest/ProductService/v1/products/{product_code}',
      },
      actionType: { type: 'string', enum: ['New'], description: 'Only New is supported' },
      quantity: { type: 'number', description: 'How many to add, above zero' },
      fulfilledDate: str(
        'The date billing starts, with its offset, e.g. 2026-12-23T00:00:00-07:00. OneBill refuses an order without it',
      ),
      term: { type: 'integer', description: 'Term length. Optional' },
      termMode: str('D, M or Y. Required with term'),
      shipAddId: { type: 'integer', description: 'Shipping address ID from get_subscriber. Optional' },
      overrideCharge: {
        type: 'array',
        description: 'Charge amounts to override for this line. Optional',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            chargeId: { type: 'integer' },
            chargeType: { type: 'string' },
            amount: { type: 'number' },
          },
          required: ['chargeId', 'chargeType', 'amount'],
        },
      },
    },
    required: ['referenceId', 'quantity', 'fulfilledDate'],
  },
};

/** OneBill caps a page at 50 rows, so an all-pages read asks for exactly that. */
const ALL_PAGES_SIZE = 50;

const allPagesFlag = {
  type: 'boolean',
  description:
    'Read every page (50 rows at a time, up to 2000 rows) instead of one, starting at the offset. The result says ' +
    'whether it is complete. Default false.',
};

function optionalInt(args: Record<string, JsonValue>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`"${key}" must be a number`);
  return Math.trunc(n);
}

/** OneBill's account-number filter is a prefix search, including for invoices. */
function exactInvoicePage(response: JsonValue, account: string): JsonValue {
  if (!response || typeof response !== 'object' || Array.isArray(response)) throw new Error('Unrecognized invoice response.');
  const page = response.page && typeof response.page === 'object' && !Array.isArray(response.page) ? response.page : response;
  if (page.status === 'OK' && page.resultSize === 0 && page.invoice === undefined) return { status: 'OK', invoice: [], resultSize: 0, paging: response.paging ?? null };
  if (!Array.isArray(response.invoice)) throw new Error('Unrecognized invoice response.');
  const invoice = response.invoice.filter((row) =>
    row !== null && typeof row === 'object' && !Array.isArray(row) && row.accountNumber === account);
  return { status: response.status ?? null, invoice, resultSize: invoice.length, paging: response.paging ?? null,
    note: 'Pagination is over OneBill prefix matches; a page may be empty even when later pages contain exact matches.' };
}

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

const READ_TOOLS: ToolDefinition[] = [
  {
    name: 'find_subscriber',
    title: 'Find a billing account',
    description:
      'Search OneBill billing accounts (subscribers) by company name (partial, any case) or account number. ' +
      'Start here when you have a company name and need the account number that every other tool takes.',
    inputSchema: {
      type: 'object',
      properties: {
        query: str('What to search for, e.g. part of a company name or an account number'),
        by: str('Field to search: companyName (default, partial match), accountNumber (exact)'),
        limit: int('Max results, default 10', 10),
        offset: int('Zero-based offset for paging, default 0', 0),
      },
      required: ['query'],
    },
    readOnly: true,
    handler: async (client, args) => {
      const query = requireString(args, 'query');
      if (args.by !== 'accountNumber') return client.searchSubscribers({
        query, by: typeof args.by === 'string' ? args.by : undefined,
        limit: optionalInt(args, 'limit'), offset: optionalInt(args, 'offset'),
      });
      const response = await readAllPages(
        (offset, limit) => client.searchSubscribers({ query, by: 'accountNumber', offset, limit }),
        ALL_PAGES_SIZE,
      );
      if (response && typeof response === 'object' && !Array.isArray(response) &&
          response.page && typeof response.page === 'object' && !Array.isArray(response.page) &&
          response.page.status === 'OK' && response.page.resultSize === 0) {
        return { status: 'OK', subscriber: [], totalCount: 0, resultSize: 0 };
      }
      if (!response || typeof response !== 'object' || Array.isArray(response) ||
          !Array.isArray(response.subscriber) || !response.paging ||
          typeof response.paging !== 'object' || Array.isArray(response.paging) || response.paging.complete !== true) {
        throw new Error('Could not establish an exact account match from the complete OneBill search.');
      }
      const subscribers = response.subscriber.filter((row) =>
        row !== null && typeof row === 'object' && !Array.isArray(row) && row.accountNumber === query);
      return { ...response, subscriber: subscribers, totalCount: subscribers.length, resultSize: subscribers.length };
    },
  },
  {
    name: 'get_subscriber',
    title: 'Get a billing account',
    description:
      'Full detail for one billing account by account number: contacts, addresses, status, and billing configuration.',
    inputSchema: {
      type: 'object',
      properties: { account_number: str('Account number: a plain number, as returned by find_subscriber') },
      required: ['account_number'],
    },
    readOnly: true,
    handler: async (client, args) => client.getSubscriber(requireString(args, 'account_number')),
  },
  {
    name: 'list_invoices',
    title: 'List invoices for an account',
    description:
      'Invoices for one billing account. Use this to answer "what do they owe", "when was the last bill", ' +
      'or to find the invoice number a payment should have been applied to.',
    inputSchema: {
      type: 'object',
      properties: {
        account_number: str('Account number: a plain number, as returned by find_subscriber'),
        limit: int('Max invoices, default 10', 10),
        offset: int('Zero-based offset for paging, default 0', 0),
        all_pages: allPagesFlag,
      },
      required: ['account_number'],
    },
    readOnly: true,
    handler: async (client, args) => {
      const account = requireString(args, 'account_number');
      const offset = optionalInt(args, 'offset') ?? 0;
      const response = args.all_pages === true
        ? await readAllPages((start, limit) => client.getInvoices(account, { offset: start, limit }), ALL_PAGES_SIZE, offset)
        : await client.getInvoices(account, { limit: optionalInt(args, 'limit'), offset });
      return exactInvoicePage(response, account);
    },
  },
  {
    name: 'get_invoice',
    title: 'Get one invoice',
    description:
      'One invoice by invoice number: dates, account summary, payments and one row per charge line. Large invoices ' +
      'page through their lines with offset and limit. Ask for pdf when the customer needs the document itself.',
    inputSchema: {
      type: 'object',
      properties: {
        invoice_number: str('Invoice number'),
        format: str('json (default, has line items) or pdf'),
        offset: int('Zero-based first charge line, default 0', 0),
        limit: int('Max charge lines, default 200, at most 500', 200),
      },
      required: ['invoice_number'],
    },
    readOnly: true,
    handler: async (client, args) => {
      const number = requireString(args, 'invoice_number');
      if (args.format === 'pdf') return client.getInvoice(number, 'pdf');
      return invoiceDetail(await client.getInvoice(number), optionalInt(args, 'offset'), optionalInt(args, 'limit'));
    },
  },
  {
    name: 'invoice_totals',
    title: 'Total invoiced by date',
    description:
      'Total invoiced across every account on one invoice date or a date range: invoice count, amount billed and ' +
      'amount still due, by date and status. Use this for "what did the billing run total".',
    inputSchema: {
      type: 'object',
      properties: {
        from_date: str('First invoice date, YYYY-MM-DD'),
        to_date: str('Last invoice date, YYYY-MM-DD; default from_date'),
        include_invoices: { type: 'boolean', description: 'Also list the invoices (number, account, date, amounts)' },
        offset: int('Zero-based first listed invoice, default 0', 0),
        limit: int('Max listed invoices, default 100, at most 500', 100),
      },
      required: ['from_date'],
    },
    readOnly: true,
    handler: async (client, args) => {
      const from = requireString(args, 'from_date');
      return invoiceTotals(client, {
        from,
        to: typeof args.to_date === 'string' && args.to_date ? args.to_date : from,
        includeInvoices: args.include_invoices === true,
        offset: optionalInt(args, 'offset'),
        limit: optionalInt(args, 'limit'),
      });
    },
  },
  {
    name: 'compare_billing_runs',
    title: 'Compare two billing runs',
    description:
      'Compare the invoices of two invoice dates: both totals, the accounts whose amount changed most, and the ' +
      'accounts that are new or missing. current_date defaults to the newest invoice date.',
    inputSchema: {
      type: 'object',
      properties: {
        previous_date: str('Invoice date of the earlier run, YYYY-MM-DD'),
        current_date: str('Invoice date of the later run, YYYY-MM-DD; default the newest invoice date'),
        top: int('How many of the largest changes to list, default 25, at most 200', 25),
      },
      required: ['previous_date'],
    },
    readOnly: true,
    handler: async (client, args) =>
      compareBillingRuns(client, {
        previous: requireString(args, 'previous_date'),
        current: typeof args.current_date === 'string' && args.current_date ? args.current_date : undefined,
        top: optionalInt(args, 'top'),
      }),
  },
  {
    name: 'list_documents',
    title: 'List an account’s documents',
    description:
      'Documents OneBill holds for an account: invoices, statements, and notices, including the collections ' +
      'notices that precede a suspension.',
    inputSchema: {
      type: 'object',
      properties: { account_number: str('Account number: a plain number, as returned by find_subscriber') },
      required: ['account_number'],
    },
    readOnly: true,
    handler: async (client, args) => client.getSubscriberDocuments(requireString(args, 'account_number')),
  },
  {
    name: 'list_orders',
    title: 'List orders',
    description: 'List orders for account_number, or explicitly set all_accounts=true to list every account visible to the signed-in user.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        account_number: str('Billing account number; required unless all_accounts is true'),
        all_accounts: { type: 'boolean', description: 'Set true to list orders across all accounts visible to the signed-in user' },
        limit: int('Max orders, default 10', 10),
        offset: int('Zero-based offset for paging, default 0', 0),
      },
    },
    readOnly: true,
    handler: async (client, args) => {
      if (Object.keys(args).some((key) => !['account_number', 'all_accounts', 'limit', 'offset'].includes(key))) {
        throw new Error('list_orders received an unknown argument');
      }
      if (args.all_accounts !== undefined && typeof args.all_accounts !== 'boolean') {
        throw new Error('"all_accounts" must be a boolean');
      }
      const hasAccount = Object.hasOwn(args, 'account_number');
      if (hasAccount && args.all_accounts === true) {
        throw new Error('Choose an account number or all_accounts, not both');
      }
      if (!hasAccount && args.all_accounts !== true) {
        throw new Error('Provide "account_number" or explicitly set "all_accounts" to true');
      }
      return client.getOrders(hasAccount ? requireString(args, 'account_number') : undefined, {
        limit: optionalInt(args, 'limit'),
        offset: optionalInt(args, 'offset'),
      });
    },
  },
  {
    name: 'account_summary',
    title: 'Billing summary for an account',
    description:
      'One call for the whole billing picture: the account, its recent invoices, and its documents. ' +
      'Use this when someone asks "what is going on with this customer" instead of chaining three tools. ' +
      'Partial failures are reported per section rather than failing the whole answer.',
    inputSchema: {
      type: 'object',
      properties: {
        account_number: str('Account number: a plain number, as returned by find_subscriber'),
        invoice_limit: int('How many recent invoices to include, default 5', 5),
      },
      required: ['account_number'],
    },
    readOnly: true,
    handler: async (client, args) => {
      const account = requireString(args, 'account_number');
      const limit = optionalInt(args, 'invoice_limit') ?? 5;
      const [subscriber, invoices, documents] = await Promise.allSettled([
        client.getSubscriber(account),
        client.getInvoices(account, { limit }).then((response) => exactInvoicePage(response, account)),
        client.getSubscriberDocuments(account),
      ]);
      const unwrap = (r: PromiseSettledResult<JsonValue>) =>
        r.status === 'fulfilled' ? r.value : { error: String((r as PromiseRejectedResult).reason) };
      return {
        account_number: account,
        subscriber: unwrap(subscriber),
        recent_invoices: unwrap(invoices),
        documents: unwrap(documents),
      };
    },
  },
  {
    name: 'find_user',
    title: 'Find a OneBill user',
    description:
      'Find portal users by username or role. These are OneBill logins (staff and customer self-care), ' +
      'not billing accounts. For a customer’s account use find_subscriber.',
    inputSchema: {
      type: 'object',
      properties: {
        by: str('userName or userRole'),
        value: str('Value to match'),
      },
      required: ['by', 'value'],
    },
    readOnly: true,
    handler: async (client, args) => {
      const by = requireString(args, 'by');
      if (by !== 'userName' && by !== 'userRole') {
        throw new Error('"by" must be userName or userRole');
      }
      return client.searchUsers(by, requireString(args, 'value'));
    },
  },
  {
    name: 'subscription_report',
    title: 'Subscriptions on an account, with USOCs',
    description:
      'Every subscription on one billing account in a single call, with product_code, price_plan_code (the ' +
      'USOC), names, quantity, status, recurring price, wholesale USOC and telephone number, plus ' +
      'active_summary totals by price plan. Use this to quote or audit what an account owns instead of parsing ' +
      'invoices and looking up each product. Codes and prices come from the account’s latest invoices, so a ' +
      'subscription not yet billed has null codes and is counted in without_codes. The account number is the ' +
      'plain number shown in OneBill, as given by find_subscriber.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        account_number: str('Account number: a plain number, as returned by find_subscriber'),
        status: str('Only subscriptions in this state, e.g. ACTIVE or CLOSED; omit for all'),
        summary_only: { type: 'boolean', description: 'Return the totals by price plan without the rows, default false' },
      },
      required: ['account_number'],
    },
    readOnly: true,
    handler: async (client, args) =>
      subscriptionReport(client, requireString(args, 'account_number'), {
        status: typeof args.status === 'string' && args.status.trim() !== '' ? args.status.trim() : undefined,
        summaryOnly: args.summary_only === true,
      }),
  },
  {
    name: 'validate_order',
    title: 'Check an order without placing it',
    description:
      'Ask OneBill to check an order for new subscription lines on one account against its business rules, without ' +
      'placing it. Returns ok true, or ok false with the refusals. ' +
      'It calls OneBill’s validate endpoint, which saves nothing.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { account_number: str('Account number, e.g. 2938'), elements: ORDER_ELEMENT_SCHEMA },
      required: ['account_number', 'elements'],
    },
    readOnly: true,
    handler: async (client, args) => {
      const response = await client.validateOrder(requireString(args, 'account_number'), requireElements(args));
      const problems = inBandRefusals(response);
      return problems.length > 0 ? { ok: false, problems, response } : { ok: true, response };
    },
  },
  ...buildApiTools({}),
];

/** Reads are always available; write execution is controlled separately. */
export function getToolCatalog(env: NodeJS.ProcessEnv = process.env, confirmation?: ConfirmationService, refresh?: () => Promise<OneBillSession | undefined>): ToolDefinition[] {
  const genericNames: Record<string, true> = { search_onebill_api: true, describe_onebill_api: true, call_onebill_api: true };
  return [...READ_TOOLS.filter((tool) => !genericNames[tool.name]), ...buildApiTools(env, confirmation, refresh)];
}

export { READ_TOOLS };
