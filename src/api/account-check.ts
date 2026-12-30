import type { OneBillClient } from '../onebill-client.js';
import { RefusalError } from '../types.js';

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Read exact subscriber state before preview and again before a write is claimed. */
export async function accountCheck(client: OneBillClient, method: string, path: string): Promise<Record<string, unknown> | null> {
  const match = path.match(/^\/rest\/SubscriberService\/v1\/subscribers\/(?:reopen\/)?([^/]+)(?:\/.*)?$/i);
  if (!match) return null;
  const account = decodeURIComponent(match[1]);
  const closing = method === 'DELETE' && /^\/rest\/SubscriberService\/v1\/subscribers\/[^/]+$/i.test(path);
  let subscriber: unknown;
  try {
    subscriber = await client.getSubscriber(account);
  } catch (error) {
    if (!closing) throw error;
  }
  if (closing && (!isObject(subscriber) || subscriber.status !== 'OK' || subscriber.accountNumber !== account || subscriber.accountStatus === 'Lead')) {
    const lead = await client.request('GET', `/rest/SubscriberService/v1/leads/${encodeURIComponent(account)}`);
    if (isObject(lead) && lead.status === 'OK' && lead.accountNumber === account && lead.accountStatus === 'Lead') {
      return { account, accountStatus: 'Lead', kind: 'lead', verified: true };
    }
    throw new RefusalError('account_check_refused', 'The exact subscriber or lead could not be read; closure refused.');
  }
  if (!isObject(subscriber) || subscriber.status !== 'OK' || subscriber.accountNumber !== account) {
    return { account, warning: 'The exact subscriber could not be read.' };
  }
  if (closing && subscriber.accountStatus !== 'Active') throw new RefusalError('account_check_refused', 'Only an exact Active subscriber or Lead can be closed.');
  const balance = subscriber.accountBalance;
  if (closing && (!isObject(balance) || typeof balance.totalAmount !== 'number' || !Number.isFinite(balance.totalAmount))) {
    throw new RefusalError('account_check_refused', 'The account balance could not be established; closure refused.');
  }
  const facts: Record<string, unknown> = { account, accountStatus: subscriber.accountStatus, balance, verified: true };
  if (!closing) return facts;
  const result = await client.getSubscriptions(account);
  if (!isObject(result)) throw new RefusalError('account_check_refused', 'Subscription state could not be established; closure refused.');
  const validation = result.validationResponse;
  const errors = isObject(validation) && Array.isArray(validation.validationErrorInfo) ? validation.validationErrorInfo : [];
  const noMatches = result.status === 'Bad Request' && result.resultSize === 0 && errors.length === 1 && isObject(errors[0]) && errors[0].code === '10WS0001';
  if (!noMatches && (result.status !== 'OK' || !Array.isArray(result.subscriptions))) throw new RefusalError('account_check_refused', 'Subscription state could not be established; closure refused.');
  let openSubscriptions = 0;
  let possibleRecurring = false;
  for (const subscription of noMatches ? [] : result.subscriptions as unknown[]) {
    if (!isObject(subscription) || typeof subscription.state !== 'string') throw new RefusalError('account_check_refused', 'Unrecognized subscription state; closure refused.');
    if (subscription.state === 'CLOSED') continue;
    openSubscriptions++;
    const offers = Array.isArray(subscription.subscriptionOffer) ? subscription.subscriptionOffer : subscription.subscriptionOffer ? [subscription.subscriptionOffer] : [];
    if (!offers.length) throw new RefusalError('account_check_refused', 'Subscription charges are unavailable; closure refused.');
    for (const offer of offers) {
      if (!isObject(offer) || !Array.isArray(offer.subscriptionCharge) || !offer.subscriptionCharge.length) throw new RefusalError('account_check_refused', 'Subscription charges are unavailable; closure refused.');
      for (const charge of offer.subscriptionCharge) {
        if (!isObject(charge) || typeof charge.type !== 'string') throw new RefusalError('account_check_refused', 'Subscription charge type is unavailable; closure refused.');
        if (charge.type !== 'USAGE') possibleRecurring = true;
      }
    }
  }
  return { ...facts, openSubscriptions: noMatches ? null : openSubscriptions,
    possibleRecurring: noMatches ? null : possibleRecurring,
    subscriptionRead: noMatches ? 'Unverified: No Matching Object Found or Invalid input parameter' : 'OK',
    subscriptions: result.subscriptions ?? [] };
}
