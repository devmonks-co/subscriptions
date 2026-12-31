import type { Provider } from '@devmonks/subscriptions-core';

import type { revenueCatClient } from './client.js';

type Catalog = NonNullable<Provider['catalog']>;
type DescribeManagement = NonNullable<Provider['describeManagement']>;

/** RevenueCat's products: its `prod…` id and the store's identifier, which catalog sync matches (design D10). */
export const catalog = (client: ReturnType<typeof revenueCatClient>, projectId: string): Catalog => ({
  listProducts: async () => {
    const listed = await client.listProducts();
    // A catalog read in part would leave products unmatched, so catalog sync gets an error instead.
    // It names the HTTP status, so a key without products read access (a 403) is visible.
    if (listed.status !== 'ok') {
      const cause = listed.status === 'unavailable' ? listed.cause : 'HTTP 404';
      throw new Error(`subscriptions: RevenueCat products of project ${projectId} could not be read: ${cause}.`);
    }
    return listed.items.map((product) => ({ externalProductId: product.id, storeIdentifier: product.store_identifier }));
  },
});

/** The dashboard names a project by the API's project id without its `proj` prefix (checked on the staging dashboard). */
const dashboardProject = (projectId: string) => projectId.replace(/^proj/, '');

/** The stores own prices and products; RevenueCat's dashboard shows the product (design D8). */
export const describeManagement =
  (projectId: string): DescribeManagement =>
  ({ externalProductId }) => ({
    reason: 'Prices and products are managed in App Store Connect and Google Play',
    managedAt: `https://app.revenuecat.com/projects/${dashboardProject(projectId)}/product-catalog/products/${externalProductId}`,
  });
