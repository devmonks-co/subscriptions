import type { NeutralPurchase } from '@devmonks/subscriptions-core';

import type { Subscription } from './api-types.js';
import { eventOf } from './webhook.js';

type EndReason = NonNullable<NeutralPurchase['endReason']>;

/** The field of each event type that says why (RevenueCat's webhook docs); no other event carries one. */
const reasonFieldOf: Record<string, string> = { EXPIRATION: 'expiration_reason', CANCELLATION: 'cancel_reason' };

/**
 * The values of that field that name one of the core's reasons; `CUSTOMER_SUPPORT` is RevenueCat's
 * reason for a refund. `DEVELOPER_INITIATED`, `PRICE_INCREASE`, `UNKNOWN` and `SUBSCRIPTION_PAUSED`
 * name none, so the subscription's own state decides.
 */
const reasonOfValue: Record<string, EndReason> = { UNSUBSCRIBE: 'cancelled', BILLING_ERROR: 'billing_error', CUSTOMER_SUPPORT: 'refund' };

const cancelling = new Set<Subscription['auto_renewal_status']>(['will_not_renew', 'requires_price_increase_consent']);

/**
 * The reason of the event that caused the read, when it names this subscription by its store
 * transaction (assumed to be the subscription's `store_subscription_identifier`, design D9).
 */
const reasonFromEvent = (item: Subscription, event: unknown): EndReason | undefined => {
  const fields = eventOf(event);
  const field = fields === undefined ? undefined : reasonFieldOf[String(fields['type'])];
  if (fields === undefined || field === undefined) return undefined;
  const names = [fields['transaction_id'], fields['original_transaction_id']];
  if (!names.includes(item.store_subscription_identifier)) return undefined;
  const value = fields[field];
  return typeof value === 'string' ? reasonOfValue[value] : undefined;
};

/** Why a subscription without access ended (spec `revenuecat-adapter`): the event's reason, else its own state. */
export const endReasonOf = (item: Subscription, event: unknown): EndReason => {
  const fromEvent = reasonFromEvent(item, event);
  if (fromEvent !== undefined) return fromEvent;
  if (item.status === 'in_billing_retry') return 'billing_error';
  if (item.auto_renewal_status === 'will_change_product') return 'plan_changed';
  return cancelling.has(item.auto_renewal_status) ? 'cancelled' : 'expired';
};
