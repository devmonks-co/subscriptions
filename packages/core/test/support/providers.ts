import { vi } from 'vitest';

import type { Provider } from '../../src/index.js';

const notCalled = () => vi.fn(() => Promise.reject(new Error('not called in these tests')));

/** The required groups; the tests that use these fakes never send a webhook or read a customer. */
type ListProducts = NonNullable<Provider['catalog']>['listProducts'];

const required = {
  webhook: { verify: () => false, eventId: () => undefined, customersIn: () => [] },
  readState: () => Promise.resolve({ status: 'unknown_customer' as const }),
};

/** A mirror provider: it copies what the stores sell, and only lists its products. */
export const mirrorProvider = () =>
  ({
    id: 'revenuecat',
    account: 'project_1',
    ...required,
    catalog: { listProducts: vi.fn<ListProducts>(() => Promise.resolve([])) },
    describeManagement: (product) => ({
      reason: 'Prices and products are managed in App Store Connect and Google Play',
      managedAt: `https://app.revenuecat.com/products/${product.externalProductId}`,
    }),
  }) satisfies Provider;

/** A drive provider: it implements every group, so our API owns its products, prices and payments. */
export const driveProvider = () =>
  ({
    id: 'nmi',
    account: 'merchant_1',
    ...required,
    catalog: { listProducts: vi.fn<ListProducts>(() => Promise.resolve([])) },
    catalogAdmin: { createProduct: notCalled(), updateProduct: notCalled(), archiveProduct: notCalled() },
    pricing: { setPrice: vi.fn(() => Promise.resolve()) },
    billing: { checkout: notCalled(), cancel: notCalled(), changeProduct: notCalled() },
    managementLink: notCalled(),
  }) satisfies Provider;

type Billing = NonNullable<Provider['billing']>;

/** A drive provider for the billing routes: its checkout answers `cus_<user id>` until a test says otherwise. */
export const billingProvider = () => {
  const checkout = vi.fn<Billing['checkout']>(({ user }) =>
    Promise.resolve({ status: 'ok', customer: `cus_${user.id}`, environment: 'production', url: 'https://pay.example.com/1' }),
  );
  const readState = vi.fn<Provider['readState']>(() => Promise.resolve({ status: 'ok', purchases: [] }));
  const managementLink = vi.fn<NonNullable<Provider['managementLink']>>(() => Promise.resolve({ status: 'ok', url: 'https://pay.example.com/manage' }));
  const cancel = vi.fn<Billing['cancel']>(() => Promise.resolve({ status: 'ok' }));
  const changeProduct = vi.fn<Billing['changeProduct']>(() => Promise.resolve({ status: 'ok' }));
  const previewChange = vi.fn<NonNullable<Billing['previewChange']>>(() => Promise.resolve({ status: 'unavailable' }));
  const provider = {
    id: 'fake',
    account: 'project_1',
    ...required,
    readState,
    billing: { checkout, cancel, changeProduct, previewChange },
    managementLink,
  } satisfies Provider;
  return { provider, checkout, cancel, changeProduct, previewChange, readState, managementLink };
};

/** Catalog sync for tests that call the writer or the queue directly: no catalog to read. */
export const noCatalog = () => Promise.resolve(0);
