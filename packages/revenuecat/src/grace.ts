import type { NeutralPurchase } from '@devmonks/subscriptions-core';

import { eventOf } from './webhook.js';

/**
 * The store's grace end a `BILLING_ISSUE` event carries. RevenueCat's docs name the field
 * `grace_period_expiration_at_ms` (null when the store gives no grace); not yet seen on a real
 * event. `expiration_at_ms` is never read: other events carry it too, and it is no grace end.
 */
const graceEndOf = (event: unknown) => {
  const ms = eventOf(event)?.['grace_period_expiration_at_ms'];
  return typeof ms === 'number' ? new Date(ms) : undefined;
};

/**
 * Store grace (owner decision 6, design D5): the event's grace end becomes `access_ends_at` of
 * each subscription RevenueCat lists with access and a billing issue, when it is later than the
 * period end. The event names no RevenueCat subscription id, so the subscription's own state
 * decides. Without the event's grace end there is no access during the store's grace.
 */
export const withGrace = (purchases: NeutralPurchase[], event: unknown): NeutralPurchase[] => {
  const graceEnd = graceEndOf(event);
  if (graceEnd === undefined) return purchases;
  return purchases.map((purchase) =>
    purchase.kind === 'subscription' &&
    purchase.billingIssue &&
    purchase.endedAt === null &&
    purchase.periodEnd !== null &&
    graceEnd > purchase.periodEnd
      ? { ...purchase, accessEndsAt: graceEnd }
      : purchase,
  );
};
