import type { Provider } from '@devmonks/subscriptions-core';

import { catalog, describeManagement } from './catalog.js';
import { revenueCatClient, type ClientOptions } from './client.js';
import { withGrace } from './grace.js';
import { toOneTimePurchases } from './purchases.js';
import { toPurchases } from './subscriptions.js';
import { webhook } from './webhook.js';

interface RevenueCatOptions extends ClientOptions {
  /** Names the RevenueCat project in the core's rows. */
  account: string;
  /** The `Authorization` value set on the webhook in RevenueCat's dashboard. */
  webhookAuth: string;
}

/**
 * The RevenueCat adapter (design D9): it copies what RevenueCat says is true now. A mirror
 * provider: it reads the catalog, and has no `catalogAdmin`, `pricing` or `billing`.
 */
export const revenueCat = (options: RevenueCatOptions): Provider => {
  const client = revenueCatClient(options);
  return {
    id: 'revenuecat',
    account: options.account,
    webhook: webhook(options.webhookAuth),
    readState: async (customer, event) => {
      const now = new Date();
      const listed = await client.listSubscriptions(customer);
      if (listed.status !== 'ok') return { status: listed.status };
      const purchases = toPurchases(listed.items, now, event);
      if (purchases === undefined) return { status: 'unavailable' };
      const oneTime = await client.listPurchases(customer);
      if (oneTime.status !== 'ok') return { status: oneTime.status };
      return { status: 'ok', purchases: [...withGrace(purchases, event), ...toOneTimePurchases(oneTime.items, now)] };
    },
    catalog: catalog(client, options.projectId),
    describeManagement: describeManagement(options.projectId),
  };
};
