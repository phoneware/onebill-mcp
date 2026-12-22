/**
 * The tool catalog.
 *
 * Shaped around the questions people actually bring to billing ("what does
 * this customer owe", "why did they get suspended", "send me that invoice")
 * rather than mirroring OneBill's service decomposition. One question should
 * cost one tool call where possible, which is why `account_summary` exists at
 * all: subscriber, invoices, and documents in a single answer.
 *
 * Writes are separated deliberately. Reprinting an invoice can email a
 * customer and generating a bill creates a real, collectable document, so both
 * sit behind ONEBILL_ENABLE_WRITES and are annotated destructive.
 */

import { inBandRefusals, readAllPages, type OneBillClient, type OrderElement } from '../onebill-client.js';
import type { JsonValue } from '../types.js';
import { guardWriteTool } from './guard.js';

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
  description:
    'Order elements: {type, referenceId (the price plan ID, not its code), actionType, quantity, fulfilledDate, ' +
    'term, termMode, shipAddId, overrideCharge[{chargeId, chargeType, amount}]}. Only these fields are sent.',
  items: { type: 'object' },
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
    handler: async (client, args) =>
      client.searchSubscribers({
        query: requireString(args, 'query'),
        by: typeof args.by === 'string' ? args.by : undefined,
        limit: optionalInt(args, 'limit'),
        offset: optionalInt(args, 'offset'),
      }),
  },
  {
    name: 'get_subscriber',
    title: 'Get a billing account',
    description:
      'Full detail for one billing account by account number: contacts, addresses, status, and billing configuration.',
    inputSchema: {
      type: 'object',
      properties: { account_number: str('Account number, e.g. SR1707') },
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
        account_number: str('Account number, e.g. SR1707'),
        limit: int('Max invoices, default 10', 10),
        offset: int('Zero-based offset for paging, default 0', 0),
        all_pages: allPagesFlag,
      },
      required: ['account_number'],
    },
    readOnly: true,
    handler: async (client, args) => {
      const account = requireString(args, 'account_number');
      if (args.all_pages === true) {
        return readAllPages(
          (offset, limit) => client.getInvoices(account, { offset, limit }),
          ALL_PAGES_SIZE,
          optionalInt(args, 'offset') ?? 0,
        );
      }
      return client.getInvoices(account, { limit: optionalInt(args, 'limit'), offset: optionalInt(args, 'offset') });
    },
  },
  {
    name: 'get_invoice',
    title: 'Get one invoice',
    description:
      'One invoice by invoice number. Defaults to the XML representation, which carries the line items; ' +
      'ask for pdf when the customer needs the document itself.',
    inputSchema: {
      type: 'object',
      properties: {
        invoice_number: str('Invoice number'),
        format: str('xml (default, has line items) or pdf'),
      },
      required: ['invoice_number'],
    },
    readOnly: true,
    handler: async (client, args) =>
      client.getInvoice(
        requireString(args, 'invoice_number'),
        args.format === 'pdf' ? 'pdf' : 'xml',
      ),
  },
  {
    name: 'list_documents',
    title: 'List an account’s documents',
    description:
      'Documents OneBill holds for an account: invoices, statements, and notices, including the collections ' +
      'notices that precede a suspension.',
    inputSchema: {
      type: 'object',
      properties: { account_number: str('Account number, e.g. SR1707') },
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
        account_number: str('Account number, e.g. SR1707'),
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
        client.getInvoices(account, { limit }),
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
      'Every subscription on one billing account in a single call: ProductCode, ProductName, PricePlanCode ' +
      '(the USOC), PricePlanName, plan type, quantity, status, cost and recurring price. Use this to quote or ' +
      'audit what an account owns instead of parsing invoice XML and looking up each product. Results page ' +
      'with start_count and result_count; raise result_count to pull more rows per call. The account number is ' +
      'the plain number shown in OneBill (e.g. 2938), as given by find_subscriber.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        account_number: str('Account number, e.g. 2938'),
        status: str('Subscription status filter; omit for all statuses'),
        start_count: int('Zero-based row to start from, default 0', 0),
        result_count: int('Rows to return, default 50', 50),
        all_pages: allPagesFlag,
        include_cancelled_provisioning: {
          type: 'boolean',
          description: 'Include provisioning attributes for cancelled and pending subscriptions, default false',
        },
      },
      required: ['account_number'],
    },
    readOnly: true,
    handler: async (client, args) => {
      const account = requireString(args, 'account_number');
      const status = typeof args.status === 'string' && args.status.trim() !== '' ? args.status : undefined;
      const includeCancelledProvisioning = args.include_cancelled_provisioning === true;
      if (args.all_pages === true) {
        return readAllPages(
          (startCount, resultCount) =>
            client.subscriptionReport(account, { startCount, resultCount, status, includeCancelledProvisioning }),
          ALL_PAGES_SIZE,
          optionalInt(args, 'start_count') ?? 0,
        );
      }
      return client.subscriptionReport(account, {
        startCount: optionalInt(args, 'start_count'),
        resultCount: optionalInt(args, 'result_count'),
        status,
        includeCancelledProvisioning,
      });
    },
  },
  {
    name: 'validate_order',
    title: 'Check an order without placing it',
    description:
      'Dry-run a subscription change (add, change quantity, cancel) for one account: OneBill checks the order ' +
      'against its business rules and saves nothing. Returns ok true, or ok false with the refusals. Always run ' +
      'this before create_order. Order-level flags cannot be passed, so this can never place an order.',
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
  {
    name: 'run_onebill_report',
    title: 'Run any OneBill report',
    description:
      'Run a OneBill report by its name as it appears in the web app (Customer > Subscribers > account > ' +
      'Reports, or the Reports menus), for reports no named tool covers. Read-only: it renders the report and ' +
      'never exports or emails it. Parameters are the report’s own report_* fields, for example ' +
      '{"report_account_number": "2938", "report_startCount": 0, "report_resultCount": 50}; "%25" means "all". ' +
      'Prefer a named tool such as subscription_report when one exists.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        report_name: str('Report name exactly as OneBill shows it, e.g. Subscription Report'),
        parameters: {
          type: 'object',
          description: 'report_* parameters as a flat object',
          additionalProperties: { type: ['string', 'number', 'boolean', 'null'] },
        },
      },
      required: ['report_name'],
    },
    readOnly: true,
    handler: async (client, args) => {
      const reportName = requireString(args, 'report_name');
      if (!/^[A-Za-z0-9][A-Za-z0-9 _&().,'/-]{0,99}$/.test(reportName)) {
        throw new Error('"report_name" must be a report name as OneBill shows it');
      }
      const raw = args.parameters;
      if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
        throw new Error('"parameters" must be a flat object of report_* fields');
      }
      const parameters: Record<string, string | number | boolean | null> = {};
      for (const [key, value] of Object.entries((raw ?? {}) as Record<string, JsonValue>)) {
        if (!/^report_[A-Za-z0-9_]+$/.test(key)) {
          throw new Error(`parameter "${key}" must start with report_`);
        }
        if (value !== null && typeof value === 'object') {
          throw new Error(`parameter "${key}" must be a string, number, boolean, or null`);
        }
        parameters[key] = value as string | number | boolean | null;
      }
      return client.runReport(reportName, parameters);
    },
  },
  {
    name: 'call_onebill_api',
    title: 'Call any OneBill read endpoint',
    description:
      'Escape hatch for OneBill REST paths no named tool covers. GET only, and the path must start with /rest/. ' +
      'OneBill’s surface varies by tenant configuration, so reach for this when a named tool does not exist ' +
      'rather than assuming the data is unavailable. Example path: /rest/BillingService/v1/bills',
    inputSchema: {
      type: 'object',
      properties: {
        path: str('REST path beginning with /rest/'),
        query: {
          type: 'object',
          description: 'Optional query parameters as a flat object',
          additionalProperties: { type: ['string', 'number', 'boolean'] },
        },
      },
      required: ['path'],
    },
    readOnly: true,
    handler: async (client, args) => {
      const path = requireString(args, 'path');
      if (!path.startsWith('/rest/')) {
        throw new Error('path must start with /rest/ (this tool is read-only and scoped to the REST API)');
      }
      const query =
        args.query && typeof args.query === 'object' && !Array.isArray(args.query)
          ? (args.query as Record<string, string | number | boolean>)
          : undefined;
      return client.request('GET', path, { query });
    },
  },
];

// ---------------------------------------------------------------------------
// Write tools — registered only when ONEBILL_ENABLE_WRITES is truthy
// ---------------------------------------------------------------------------

const WRITE_TOOLS: ToolDefinition[] = [
  {
    name: 'reprint_invoice',
    title: 'Reprint an invoice',
    description:
      'Reprint an existing invoice, keeping its number. Depending on tenant configuration this can re-send the ' +
      'invoice email to the customer, so treat it as a customer-visible action, not a read.',
    inputSchema: {
      type: 'object',
      properties: { invoice_number: str('Invoice number to reprint') },
      required: ['invoice_number'],
    },
    readOnly: false,
    handler: async (client, args) => client.modifyInvoice(requireString(args, 'invoice_number'), 'reprint'),
  },
  {
    name: 'regenerate_invoice',
    title: 'Regenerate an invoice',
    description:
      'Rebuild an invoice from current data, retaining its number and dates. Use when a bill was produced from ' +
      'wrong inputs and the customer needs a corrected document with the same identity.',
    inputSchema: {
      type: 'object',
      properties: { invoice_number: str('Invoice number to regenerate') },
      required: ['invoice_number'],
    },
    readOnly: false,
    handler: async (client, args) => client.modifyInvoice(requireString(args, 'invoice_number'), 'regenerate'),
  },
  {
    name: 'post_payment',
    title: 'Record a payment',
    description:
      'Record a payment received outside OneBill (a check or cash), for one account or one invoice, never both. ' +
      'An account-level payment is applied to the oldest open invoice regardless of what the customer intended, so ' +
      'prefer invoice_number when the customer named an invoice. Card and direct-debit charges are not supported here.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        method: str('CASH or ECHECK'),
        amount: { type: 'number', description: 'Payment amount in dollars, greater than zero' },
        account_number: str('Account-level payment: the account number. Omit when paying one invoice.'),
        invoice_number: str('Invoice-level payment: the invoice number. Omit when paying at account level.'),
        payment_date: str('Date the payment was made, as OneBill expects (YYYY-MM-DD). Optional'),
        description: str('Free-text description. Optional'),
        reference_number: str('Check number, wire or ACH reference. Optional'),
      },
      required: ['method', 'amount'],
    },
    readOnly: false,
    handler: async (client, args) => {
      const method = requireString(args, 'method').toUpperCase();
      if (method !== 'CASH' && method !== 'ECHECK') throw new Error('"method" must be CASH or ECHECK');
      const optional = (key: string) =>
        typeof args[key] === 'string' && (args[key] as string).trim() !== '' ? (args[key] as string).trim() : undefined;
      return client.postPayment({
        method,
        amount: Number(args.amount),
        accountNumber: optional('account_number'),
        invoiceNumber: optional('invoice_number'),
        date: optional('payment_date'),
        description: optional('description'),
        referenceNumber: optional('reference_number'),
      });
    },
  },
  {
    name: 'create_order',
    title: 'Change an account’s subscriptions',
    description:
      'Place an order that adds, changes or cancels subscriptions on one account. It runs validate_order first and ' +
      'places nothing if OneBill refuses; the refusals come back instead. A real order can bill the customer, so ' +
      'show the user the validated elements before calling.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { account_number: str('Account number, e.g. 2938'), elements: ORDER_ELEMENT_SCHEMA },
      required: ['account_number', 'elements'],
    },
    readOnly: false,
    handler: async (client, args) => {
      const account = requireString(args, 'account_number');
      const elements = requireElements(args);
      const problems = inBandRefusals(await client.validateOrder(account, elements));
      if (problems.length > 0) return { placed: false, problems };
      return { placed: true, response: await client.createOrder(account, elements) };
    },
  },
  {
    name: 'generate_bill',
    title: 'Generate a bill',
    description:
      'Bill an account now, creating a real invoice the customer will owe. Off-cycle billing only; the monthly ' +
      'run happens on its own. Confirm the account and the intent before calling this.',
    inputSchema: {
      type: 'object',
      properties: {
        account_number: str('Account number to bill'),
        bill_immediately: { type: 'boolean', description: 'Default true', default: true },
      },
      required: ['account_number'],
    },
    readOnly: false,
    handler: async (client, args) =>
      client.generateBill(requireString(args, 'account_number'), {
        billImmediately: args.bill_immediately !== false,
      }),
  },
];

/** True when write tools should be exposed at all. */
export function writesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.ONEBILL_ENABLE_WRITES ?? '').toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

/** The tool set for this deployment. */
export function getToolCatalog(env: NodeJS.ProcessEnv = process.env): ToolDefinition[] {
  return writesEnabled(env) ? [...READ_TOOLS, ...WRITE_TOOLS.map(guardWriteTool)] : [...READ_TOOLS];
}

export { READ_TOOLS, WRITE_TOOLS };
