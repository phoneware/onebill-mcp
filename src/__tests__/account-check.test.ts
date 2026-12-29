import { describe, expect, it, vi } from 'vitest';
import type { OneBillClient } from '../onebill-client.js';
import { accountCheck } from '../api/account-check.js';

function client(accountNumber: string, status = 'Active') {
  return {
    getSubscriber: vi.fn().mockResolvedValue({ status: 'OK', accountNumber, accountStatus: status, accountBalance: { totalAmount: 0 } }),
    getSubscriptions: vi.fn().mockResolvedValue({ status: 'Bad Request', resultSize: 0, validationResponse: { validationErrorInfo: [{ code: '10WS0001' }] } }),
    request: vi.fn().mockResolvedValue({ status: 'Bad Request' }),
  } as unknown as OneBillClient;
}

describe('subscriber closure preflight', () => {
  const path = '/rest/SubscriberService/v1/subscribers/123';
  it('does not accept a prefix match or a closed account', async () => {
    const prefix = client('1234');
    await expect(accountCheck(prefix, 'DELETE', path)).rejects.toThrow(/exact/);
    expect(prefix.getSubscriptions).not.toHaveBeenCalled();
    await expect(accountCheck(client('123', 'Closed'), 'DELETE', path)).rejects.toThrow(/Active/);
  });
  it('can close an exact lead only after verifying its identity', async () => {
    const instance = client('1234');
    vi.mocked(instance.request).mockResolvedValue({ status: 'OK', accountNumber: '123', accountStatus: 'Lead' });
    await expect(accountCheck(instance, 'DELETE', path)).resolves.toMatchObject({ account: '123', kind: 'lead' });
    expect(instance.getSubscriptions).not.toHaveBeenCalled();
  });
  it('records the ambiguous empty-subscription response after the exact account check', async () => {
    const result = await accountCheck(client('123'), 'DELETE', path);
    expect(result).toMatchObject({ account: '123', accountStatus: 'Active', openSubscriptions: null, possibleRecurring: null });
  });
  it('refuses a different subscription error instead of treating it as empty', async () => {
    const instance = client('123');
    vi.mocked(instance.getSubscriptions).mockResolvedValue({ status: 'Bad Request', resultSize: 0, validationResponse: { validationErrorInfo: [{ code: 'different' }] } });
    await expect(accountCheck(instance, 'DELETE', path)).rejects.toThrow(/Subscription state/);
  });
});
