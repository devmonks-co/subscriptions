import type { Provider } from '@devmonks/subscriptions-core';

import type { PaddleClient } from './client.js';

type Catalog = NonNullable<Provider['catalog']>;

/** Paddle's recurring prices; the price's custom data names the declared product (design D1). */
export const catalog = (client: PaddleClient): Catalog => ({
  listProducts: async () => {
    const listed = await client.listPrices();
    // A catalog read in part would leave prices unmatched, so catalog sync gets an error instead.
    if (listed.status !== 'ok') throw new Error(`subscriptions: Paddle prices could not be read: ${listed.cause}.`);
    return listed.items.map((price) => {
      const identifier = (price.custom_data as Record<string, unknown> | null)?.['store_identifier'];
      const cycle = price.billing_cycle;
      return {
        externalProductId: price.id,
        storeIdentifier: typeof identifier === 'string' && identifier !== '' ? identifier : price.id,
        price: {
          amount: Number(price.unit_price.amount),
          currency: price.unit_price.currency_code,
          interval: cycle === null ? null : { unit: cycle.interval, count: cycle.frequency },
          status: price.status,
        },
      };
    });
  },
});
