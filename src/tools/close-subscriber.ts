import type { OneBillClient } from '../onebill-client.js';
import type { JsonValue } from '../types.js';
import { logger } from '../utils/logger.js';
import type { ToolDefinition } from './catalog.js';

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Close is the only permitted mutation. The allowlist is tied to the authenticated OneBill session. */
export function closeSubscriberTool(allowedUsers: string[]): ToolDefinition {
  return {
    name: 'close_subscriber',
    title: 'Close a billing account',
    description: 'Close one exact active subscriber. OneBill cancels every subscription on the account. Reopening the account is documented, but restoration of subscriptions is not. Requires the user’s explicit confirmation.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        account_number: { type: 'string', description: 'Exact OneBill account number.' },
        confirm: { type: 'boolean', description: 'True only after the user authorizes this account closure and subscription cancellation.' },
        confirm_billing_risk: { type: 'boolean', description: 'True only after the user explicitly authorizes closure despite a balance due or recurring charges.' },
        reason: { type: 'string', description: 'Reason for closure, recorded in the audit log.' },
      },
      required: ['account_number', 'confirm', 'reason'],
    },
    readOnly: false,
    handler: async (client: OneBillClient, args: Record<string, JsonValue>) => {
      const actor = client.currentSession?.username;
      if (!actor || !allowedUsers.includes(actor)) throw new Error('The signed-in OneBill user is not authorized to close accounts.');
      if (typeof args.account_number !== 'string' || !/^[A-Za-z0-9_-]+$/.test(args.account_number)) throw new Error('An exact account_number is required.');
      const account = args.account_number;
      if (args.confirm !== true) throw new Error('Explicit confirmation is required to close this account and cancel its subscriptions.');
      if (typeof args.reason !== 'string' || args.reason.trim().length < 10) throw new Error('A reason of at least 10 characters is required.');
      const subscriber = await client.getSubscriber(account);
      if (!object(subscriber) || subscriber.status !== 'OK' || subscriber.accountNumber !== account || subscriber.accountStatus !== 'Active') {
        throw new Error('OneBill did not return the exact account in Active status; closure refused.');
      }
      const balance = subscriber.accountBalance;
      if (!object(balance) || typeof balance.totalAmount !== 'number' || !Number.isFinite(balance.totalAmount)) throw new Error('Account balance is unavailable; closure refused.');
      const subscriptions = await client.getSubscriptions(account);
      if (!object(subscriptions)) throw new Error('Subscription data is unavailable; closure refused.');
      const validation = subscriptions.validationResponse;
      const errors = object(validation) && Array.isArray(validation.validationErrorInfo) ? validation.validationErrorInfo : [];
      const noSubscriptions = subscriptions.status === 'Bad Request' && subscriptions.resultSize === 0 &&
        errors.length === 1 && object(errors[0]) && errors[0].code === '10WS0001';
      if (!noSubscriptions && (subscriptions.status !== 'OK' || !Array.isArray(subscriptions.subscriptions))) throw new Error('Subscription data is unavailable; closure refused.');
      let possibleRecurring = false;
      for (const subscription of noSubscriptions ? [] : subscriptions.subscriptions as unknown[]) {
        if (!object(subscription) || typeof subscription.state !== 'string') throw new Error('Unrecognized subscription data; closure refused.');
        if (subscription.state === 'CLOSED') continue;
        const offers = Array.isArray(subscription.subscriptionOffer) ? subscription.subscriptionOffer : subscription.subscriptionOffer ? [subscription.subscriptionOffer] : [];
        if (!offers.length) throw new Error('Subscription charges are unavailable; closure refused.');
        for (const offer of offers) {
          if (!object(offer) || !Array.isArray(offer.subscriptionCharge) || !offer.subscriptionCharge.length) throw new Error('Subscription charges are unavailable; closure refused.');
          for (const charge of offer.subscriptionCharge) {
            if (!object(charge) || typeof charge.type !== 'string') throw new Error('Subscription charge type is unavailable; closure refused.');
            if (charge.type !== 'USAGE') possibleRecurring = true;
          }
        }
      }
      if ((balance.totalAmount > 0 || possibleRecurring) && args.confirm_billing_risk !== true) throw new Error('Balance due or possible recurring charges require separate explicit confirmation.');
      logger.info('OneBill account closure requested', { user: actor, accountNumber: account, reason: args.reason.trim(), confirmBillingRisk: args.confirm_billing_risk === true });
      const result = await client.closeSubscriber(account);
      if (!object(result) || result.status !== 'OK') throw new Error('OneBill did not confirm the closure; read the account before retrying.');
      return result;
    },
  };
}
