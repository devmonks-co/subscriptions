import type { Provider } from '@devmonks/subscriptions-core';

import { billing, managementLink } from './billing.js';
import { catalog } from './catalog.js';
import { paddleClient, type ClientOptions } from './client.js';
import { readRefunds } from './refunds.js';
import { readPrices, toPurchases } from './subscriptions.js';
import { webhook } from './webhook.js';

interface PaddleOptions extends ClientOptions {
  /** Names the Paddle account in the core's rows; sandbox and live need different names. */
  account: string;
  /** The secret of the notification destination set in Paddle's dashboard. */
  webhookSecret: string;
  /** The page that opens Paddle's checkout; its domain must be approved in a live account. */
  checkoutUrl: string;
}

const customerId = /^ctm_[a-z\d]{26}$/;

/** The Paddle adapter: web subscriptions, copied from what Paddle says is true now. */
export const paddle = (options: PaddleOptions): Provider => {
  const client = paddleClient(options);
  const environment = options.environment === 'live' ? 'production' : 'sandbox';
  return {
    id: 'paddle',
    account: options.account,
    webhook: webhook(options.webhookSecret),
    readState: async (customer) => {
      // Sync tries the user's own id when the user has no link: not a Paddle id, so no call.
      if (!customerId.test(customer)) return { status: 'unknown_customer' };
      const listed = await client.listSubscriptions(customer);
      if (listed.status !== 'ok') return { status: listed.status };
      const [read, prices] = await Promise.all([readRefunds(client, customer), readPrices(client, listed.items)]);
      if (read.status !== 'ok') return { status: read.status };
      const purchases = toPurchases(listed.items, read.refunds, prices, environment);
      return purchases === undefined ? { status: 'unavailable' } : { status: 'ok', purchases };
    },
    catalog: catalog(client),
    billing: billing(client, environment, options.checkoutUrl),
    managementLink: managementLink(client),
  };
};
