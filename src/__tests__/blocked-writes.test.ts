import { describe, expect, it } from 'vitest';
import { OneBillClient } from '../onebill-client.js';
import { SealedCode } from '../auth/sealed-code.js';
import { MemoryCodeStore } from '../auth/stores.js';
import { createConfirmationService } from '../api/confirmation.js';
import { assertAllowed } from '../api/blocked.js';
import { OPERATIONS } from '../api/catalog.js';
import { buildApiTools } from '../tools/api-tools.js';

function harness() {
  const requests: Array<{ method?: string; url?: string }> = [];
  const client = new OneBillClient({ host: 'https://example.invalid', clientId: 'client', clientSecret: 'secret', tenantId: 'tenant', session: { accessToken: 'token', username: 'alice' },
    adapter: async (config) => {
      requests.push({ method: config.method, url: config.url });
      return { config, status: 200, statusText: 'OK', headers: {}, data: { status: 'OK' } };
    },
  });
  const confirmations = createConfirmationService({ sealed: new SealedCode('test secret'), codes: new MemoryCodeStore() });
  const tools = buildApiTools({ ONEBILL_ENABLE_WRITES: 'true' }, confirmations);
  const tool = (name: string) => tools.find((item) => item.name === name)!;
  return { client, requests, tool };
}

const BLOCKED: Array<[string, Record<string, string>, Record<string, unknown>]> = [
  ['post_paymentservice_payment', {}, { paymentMethod: 'CASH', paymentAmount: 5, accountNumber: '123' }],
  ['post_orderservice_order', {}, { accountNumber: '123', orderState: 1002 }],
  ['post_subscriberservice_subscribers_by_accountnumber_bill', { accountNumber: '123' }, { billImmediately: true }],
  ['post_billingservice_transactionlevelbillnow', {}, { accountNumber: '123' }],
  ['put_invoiceservice_invoices_by_invoicenumber_modify', { invoiceNumber: 'INV-1' }, { modificationType: 'reprint' }],
  ['put_orderservice_orders_by_ordernumber', { orderNumber: 'Q-1' }, { accountNumber: '123', orderState: 1005 }],
  ['put_orderservice_orders_by_ordernumber', { orderNumber: 'Q-1' }, { accountNumber: '123' }],
];

describe('blocked billing changes', () => {
  it.each(BLOCKED)('refuses to preview or execute %s and sends nothing', async (operation_id, path_params, body) => {
    const h = harness();
    const args = { operation_id, path_params, body: body as never, reason: 'Billing correction' };
    await expect(h.tool('preview_onebill_change').handler(h.client, args)).rejects.toThrow(/is blocked/);
    await expect(h.tool('execute_onebill_change').handler(h.client, { ...args, confirm: true, confirmation_token: 'earlier-token' })).rejects.toThrow(/is blocked/);
    expect(h.requests).toHaveLength(0);
  });

  it('refuses the endpoint at the HTTP client, however the path is spelled', async () => {
    const h = harness();
    for (const path of ['/rest/PaymentService/v1/payment', 'rest/paymentservice/v1/payment/', '/rest//PaymentService/v1/payment;a=1',
      '/rest/PaymentService/v1/%70ayment', '/rest/OrderService/v2/order?x=1']) {
      await expect(h.client.request('POST', path, { body: {} }), path).rejects.toThrow(/is blocked/);
    }
    expect(h.requests).toHaveLength(0);
  });

  it('covers no other documented write', () => {
    const refused = OPERATIONS.filter((operation) => operation.access !== 'session').filter((operation) => {
      try {
        assertAllowed(operation.method, operation.path.replace(/\{[^}]+\}/g, '1'), undefined);
        return false;
      } catch {
        return true;
      }
    }).map((operation) => operation.id).sort();
    expect(refused).toEqual([...new Set(BLOCKED.map(([id]) => id))].sort());
  });

  it('still allows account close, quote updates and discards, re-rating and order validation', () => {
    expect(() => assertAllowed('DELETE', '/rest/SubscriberService/v1/subscribers/123', undefined)).not.toThrow();
    for (const orderState of [1002, '1009', 1022]) {
      expect(() => assertAllowed('PUT', '/rest/OrderService/v1/orders/Q-1', { orderState })).not.toThrow();
    }
    expect(() => assertAllowed('PUT', '/rest/OrderService/v1/orders/reRate', {})).not.toThrow();
    expect(() => assertAllowed('PUT', '/rest/OrderService/v1/orders/1/activate', {})).not.toThrow();
    expect(() => assertAllowed('POST', '/rest/OrderService/v1/order/validate', {})).not.toThrow();
  });
});
