import { describe, expect, it, vi } from 'vitest';
import type { OneBillClient } from '../onebill-client.js';
import { closeSubscriberTool } from '../tools/close-subscriber.js';
import { getToolCatalog } from '../tools/catalog.js';

function setup(overrides: Record<string, unknown> = {}) {
  return {
    currentSession: { username: 'authorized' },
    getSubscriber: vi.fn().mockResolvedValue({ status: 'OK', accountNumber: '123', accountStatus: 'Active', accountBalance: { totalAmount: 0 } }),
    getSubscriptions: vi.fn().mockResolvedValue({ status: 'Bad Request', resultSize: 0, validationResponse: { validationErrorInfo: [{ code: '10WS0001' }] } }),
    closeSubscriber: vi.fn().mockResolvedValue({ status: 'OK' }),
    ...overrides,
  } as unknown as OneBillClient;
}
const args = { account_number: '123', confirm: true, reason: 'Account closed at provider' };

describe('close subscriber', () => {
  it('is only registered when a closure allowlist is configured', () => {
    expect(getToolCatalog({}).some((tool) => tool.name === 'close_subscriber')).toBe(false);
    expect(getToolCatalog({ ONEBILL_CLOSE_ALLOWED_USERS: 'authorized' }).some((tool) => tool.name === 'close_subscriber')).toBe(true);
  });
  it('closes an exact active subscription-free account after confirmation', async () => {
    const client = setup();
    await closeSubscriberTool(['authorized']).handler(client, args);
    expect(client.closeSubscriber).toHaveBeenCalledWith('123');
  });
  it('refuses an unlisted actor, a prefix match, and missing confirmation', async () => {
    for (const [client, supplied] of [
      [setup({ currentSession: { username: 'other' } }), args],
      [setup({ getSubscriber: vi.fn().mockResolvedValue({ status: 'OK', accountNumber: '1234', accountStatus: 'Active' }) }), args],
      [setup(), { ...args, confirm: false }],
    ] as const) {
      await expect(closeSubscriberTool(['authorized']).handler(client, supplied)).rejects.toThrow();
      expect(client.closeSubscriber).not.toHaveBeenCalled();
    }
  });
  it('refuses positive balances and recurring charges without separate authorization', async () => {
    const balance = setup({ getSubscriber: vi.fn().mockResolvedValue({ status: 'OK', accountNumber: '123', accountStatus: 'Active', accountBalance: { totalAmount: 1 } }) });
    await expect(closeSubscriberTool(['authorized']).handler(balance, args)).rejects.toThrow(/confirmation/);
    expect(balance.closeSubscriber).not.toHaveBeenCalled();
    const recurring = setup({ getSubscriptions: vi.fn().mockResolvedValue({ status: 'OK', subscriptions: [{ state: 'ACTIVE', subscriptionOffer: [{ subscriptionCharge: [{ type: 'RECURRING' }] }] }] }) });
    await expect(closeSubscriberTool(['authorized']).handler(recurring, args)).rejects.toThrow(/confirmation/);
    expect(recurring.closeSubscriber).not.toHaveBeenCalled();
    await closeSubscriberTool(['authorized']).handler(recurring, { ...args, confirm_billing_risk: true });
    expect(recurring.closeSubscriber).toHaveBeenCalledWith('123');
  });
  it('refuses unknown subscription errors and permits usage-only subscriptions', async () => {
    const unknown = setup({ getSubscriptions: vi.fn().mockResolvedValue({ status: 'Bad Request', resultSize: 0, validationResponse: { validationErrorInfo: [{ code: 'other' }] } }) });
    await expect(closeSubscriberTool(['authorized']).handler(unknown, args)).rejects.toThrow(/unavailable/);
    expect(unknown.closeSubscriber).not.toHaveBeenCalled();
    const usage = setup({ getSubscriptions: vi.fn().mockResolvedValue({ status: 'OK', subscriptions: [{ state: 'ACTIVE', subscriptionOffer: [{ subscriptionCharge: [{ type: 'USAGE' }] }] }] }) });
    await closeSubscriberTool(['authorized']).handler(usage, args);
    expect(usage.closeSubscriber).toHaveBeenCalledWith('123');
  });
});
