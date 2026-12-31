import { grantSource } from './products.js';
import { capabilitiesOf, type Capability, type Provider } from './provider.js';
import type { ProviderProductRow, PurchaseWithProduct, StoredPurchase } from './store.js';

/** The provider of a row, or undefined when no registered provider owns it (a grant's `admin`). */
type RowProvider = Provider | undefined;

const can = (provider: RowProvider, action: Capability) =>
  provider !== undefined && capabilitiesOf(provider).actions.includes(action);

/** What an admin may do with a product row (design D8). The routes run the same check. */
export const productCan = (provider: RowProvider, row: Pick<ProviderProductRow, 'active'>) => ({
  edit: provider?.catalogAdmin !== undefined,
  setPrice: can(provider, 'setPrice'),
  archive: can(provider, 'archiveProduct') && row.active,
});

/** Where a store's user manages their subscriptions and their payment. */
const stores = {
  app_store: { name: 'the App Store', managedAt: 'https://apps.apple.com/account/subscriptions' },
  play_store: { name: 'Google Play', managedAt: 'https://play.google.com/store/account/subscriptions' },
} as const;

const storeOf = ({ channel }: Pick<StoredPurchase, 'channel'>) =>
  channel === 'app_store' || channel === 'play_store' ? stores[channel] : undefined;

/** What a user may do with their own purchase row (design D8). The routes run the same check. */
export const purchaseCan = (provider: RowProvider, row: PurchaseWithProduct) => {
  const live = row.endedAt === null;
  const inStore = storeOf(row) !== undefined && live;
  const onWeb = provider?.managementLink !== undefined && live;
  return {
    cancel: can(provider, 'cancel') && row.willRenew && live,
    changePlan: can(provider, 'changeProduct') && row.willRenew && live && !row.billingIssue,
    manageInStore: inStore,
    manageOnWeb: onWeb,
    fixPayment: (inStore || onWeb) && row.billingIssue,
  };
};

/** A grant product's mapping row: nothing to edit, the grant itself is given to a user. */
const grantManagement = { reason: 'Admin grant: given to and removed from a user by an admin, not sold.', managedAt: null };

/** A product row as the admin API answers it. */
export const productView = (provider: RowProvider, row: ProviderProductRow) => {
  const { externalProductId, productKey, priceCents, currency } = row;
  return {
    id: row.id,
    provider: row.provider,
    account: row.account,
    externalProductId,
    productKey,
    price: priceCents === null || currency === null ? null : { cents: priceCents, currency },
    can: productCan(provider, row),
    ...(row.provider === grantSource.provider
      ? grantManagement
      : (provider?.describeManagement?.({ externalProductId, productKey }) ?? { reason: null, managedAt: null })),
  };
};

/** A purchase row as its user reads it: without the provider's raw data, the customer link and the core's bookkeeping. */
export const purchaseView = (provider: RowProvider, row: PurchaseWithProduct) => {
  const store = storeOf(row);
  const rowCan = purchaseCan(provider, row);
  return {
    id: row.id,
    provider: row.provider,
    environment: row.environment,
    channel: row.channel,
    kind: row.kind,
    productKey: row.productKey,
    externalProductId: row.externalProductId,
    periodStart: row.periodStart,
    periodEnd: row.periodEnd,
    trialEndsAt: row.trialEndsAt,
    accessEndsAt: row.accessEndsAt,
    willRenew: row.willRenew,
    scheduledExternalProductId: row.scheduledExternalProductId,
    scheduledAt: row.scheduledAt,
    endedAt: row.endedAt,
    endReason: row.endReason,
    billingIssue: row.billingIssue,
    price: row.priceAmount === null || row.priceCurrency === null ? null : { amount: row.priceAmount, currency: row.priceCurrency },
    can: rowCan,
    /** Why the row needs its user, and where they act on it: the store's page for a store row; a web row's link is asked for. */
    reason: rowCan.fixPayment ? `Your renewal payment failed. Update your payment${store === undefined ? '' : ` in ${store.name}`}.` : null,
    managedAt: store?.managedAt ?? null,
  };
};

/**
 * A purchase row as an admin reads it: the row its user reads, plus its user and when it was
 * stored, with `can` saying what the caller may do (design D8).
 */
export const adminPurchaseView = (provider: RowProvider, row: PurchaseWithProduct, mayManage: boolean) => ({
  ...purchaseView(provider, row),
  userId: row.userId,
  createdAt: row.createdAt,
  can: { removeGrant: mayManage && row.kind === 'grant' && row.endedAt === null },
});
