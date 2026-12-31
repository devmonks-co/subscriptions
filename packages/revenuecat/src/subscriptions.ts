import type { NeutralPurchase } from '@devmonks/subscriptions-core';

import type { Subscription } from './api-types.js';
import { endReasonOf } from './end-reason.js';

/** The stores whose subscriptions are kept; Stripe, promotional and the others are left out. */
export const channelOfStore = { app_store: 'app_store', play_store: 'play_store', test_store: 'test_store' } as const;
const notRenewing = new Set<Subscription['auto_renewal_status']>(['will_not_renew', 'will_pause']);
const billingIssue = new Set<Subscription['status']>(['in_billing_retry', 'in_grace_period']);

export const isKeptStore = (store: string): store is keyof typeof channelOfStore => Object.hasOwn(channelOfStore, store);

const dateOf = (ms: number | null) => (ms === null ? null : new Date(ms));

/** The later of the two period ends; null when RevenueCat has neither (a pause with no end). */
const periodEndOf = ({ current_period_ends_at: current, ends_at: ends }: Subscription) =>
  dateOf(current === null || (ends !== null && ends > current) ? ends : current);

/**
 * One subscription as a neutral purchase. RevenueCat's access flag decides whether there is
 * access; its dates decide how long. Undefined when the item cannot be mapped safely: no
 * product, or access with no end, which would read as lifetime access.
 */
const toPurchase = (item: Subscription, store: keyof typeof channelOfStore, now: Date, event: unknown): NeutralPurchase | undefined => {
  const periodEnd = periodEndOf(item);
  if (item.product_id === null || (item.gives_access && periodEnd === null)) return undefined;
  const ended = item.gives_access ? null : periodEnd === null || now < periodEnd ? now : periodEnd;
  return {
    externalId: item.id,
    environment: item.environment,
    channel: channelOfStore[store],
    externalProductId: item.product_id,
    kind: 'subscription',
    periodStart: new Date(item.current_period_starts_at),
    periodEnd,
    trialEndsAt: item.status === 'trialing' ? periodEnd : null,
    accessEndsAt: ended ?? periodEnd,
    willRenew: !notRenewing.has(item.auto_renewal_status),
    endedAt: ended,
    endReason: ended === null ? null : endReasonOf(item, event),
    billingIssue: billingIssue.has(item.status),
    providerData: { status: item.status, store_subscription_identifier: item.store_subscription_identifier },
  };
};

/** The neutral purchases of the kept stores; undefined when one of them cannot be mapped. `event` caused the read, if any. */
export const toPurchases = (items: readonly Subscription[], now: Date, event: unknown): NeutralPurchase[] | undefined => {
  const purchases: NeutralPurchase[] = [];
  for (const item of items) {
    if (!isKeptStore(item.store)) continue;
    const purchase = toPurchase(item, item.store, now, event);
    if (purchase === undefined) return undefined;
    purchases.push(purchase);
  }
  return purchases;
};
