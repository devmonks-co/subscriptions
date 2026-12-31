import type { NeutralPurchase } from '@devmonks/subscriptions-core';

import type { Purchase } from './api-types.js';
import { channelOfStore, isKeptStore } from './subscriptions.js';

/** One one-time purchase: owned is lifetime access, refunded ends now. */
const toPurchase = (item: Purchase, store: keyof typeof channelOfStore, now: Date): NeutralPurchase => {
  const ended = item.status === 'refunded' ? now : null;
  return {
    externalId: item.id,
    environment: item.environment,
    channel: channelOfStore[store],
    externalProductId: item.product_id,
    kind: 'one_time',
    periodStart: new Date(item.purchased_at),
    periodEnd: null,
    trialEndsAt: null,
    accessEndsAt: ended,
    willRenew: false,
    endedAt: ended,
    endReason: ended === null ? null : 'refund',
    billingIssue: false,
    providerData: { status: item.status, store_purchase_identifier: item.store_purchase_identifier },
  };
};

/** The neutral purchases of the kept stores; the other stores are left out, as for subscriptions. */
export const toOneTimePurchases = (items: readonly Purchase[], now: Date): NeutralPurchase[] =>
  items.flatMap((item) => (isKeptStore(item.store) ? [toPurchase(item, item.store, now)] : []));
