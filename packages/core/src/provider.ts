import { grantSource } from './products.js';
import type { NeutralPurchase } from './writer.js';

/** What `readState` answers for one customer (design D3). */
type ReadResult =
  | { status: 'ok'; purchases: readonly NeutralPurchase[] }
  | { status: 'unknown_customer' }
  | { status: 'unavailable' };

interface ProviderWebhook {
  /** Checks that the request comes from the provider. */
  verify: (request: Request) => boolean | Promise<boolean>;
  /** The provider's id of the parsed event body, or undefined when the body is not an event. */
  eventId: (event: unknown) => string | undefined;
  /** The provider's customers the event is about. */
  customersIn: (event: unknown) => readonly string[];
  /** Whether the event changes the provider's products or prices. */
  catalogChanged?: (event: unknown) => boolean;
}

/** A payment provider: the required groups every provider implements, and the optional ones it can (design D3). */
export interface Provider extends OptionalGroups {
  id: string;
  /** From the adapter's options; with `id` it names one provider account. */
  account: string;
  webhook: ProviderWebhook;
  /** What is true now for the customer; `event` is the webhook that caused the read, if any. */
  readState: (customer: string, event?: unknown) => Promise<ReadResult>;
}

/** What a billing call answers: done, refused by the provider or the adapter, or not reachable now. */
export type BillingAnswer<T> =
  | ({ status: 'ok' } & T)
  | { status: 'refused'; reason: 'email_not_verified' | 'customer_unavailable' | 'checkout_in_progress' | 'payment_failed' | 'not_possible_now' }
  | { status: 'unavailable' };

interface PurchaseRef {
  customer: string;
  externalId: string;
}

/** What a plan change costs, in the provider's own numbers, in the currency's smallest unit. */
export interface ChangePreview {
  currency: string;
  /** Charged at once, after the credit the user already has; 0 for a change that costs nothing now. */
  payNow: number;
  /** The tax inside `payNow`. */
  tax: number;
  /** Credit from an earlier change that pays a part of this one. */
  creditUsed: number;
  /** Credit this change gives, taken off the next payments. */
  newCredit: number;
  renewsAt: Date;
  /** What each renewal costs after the change, before any credit. */
  renewal: number;
}

/** Our API starts and stops payments; `cancel` and `changeProduct` answer no state, the core reads the customer again. */
interface Billing {
  checkout: (input: {
    user: { id: string; email: string; emailVerified: boolean };
    /** The user's linked customer, if any. */
    customer: string | undefined;
    externalProductId: string;
  }) => Promise<BillingAnswer<{ customer: string; environment: 'sandbox' | 'production'; url: string }>>;
  /** At the period end. */
  cancel: (purchase: PurchaseRef) => Promise<BillingAnswer<object>>;
  changeProduct: (purchase: PurchaseRef & { externalProductId: string }) => Promise<BillingAnswer<object>>;
  /** What `changeProduct` would cost now; it changes nothing. For a provider that can say it. */
  previewChange?: (purchase: PurchaseRef & { externalProductId: string }) => Promise<BillingAnswer<{ preview: ChangePreview }>>;
}

/**
 * An action whose arguments come with its first caller (the NMI change, design D8). Until then
 * any implementation fits.
 */
type ProviderAction = (...args: never[]) => Promise<unknown>;

/** A product the provider lists, in its own ids. */
interface CatalogProduct {
  externalProductId: string;
  storeIdentifier: string;
  /** For a provider that knows its prices; `amount` is in the currency's smallest unit. */
  price?: {
    amount: number;
    currency: string;
    interval: { unit: 'day' | 'week' | 'month' | 'year'; count: number } | null;
    status: 'active' | 'archived';
  };
}

/** What `describeManagement` is told about a product row. */
interface ManagedProduct {
  externalProductId: string;
  productKey: string;
}

/** Why the product cannot be changed here, and where it is managed (design D8). */
interface Management {
  reason: string | null;
  managedAt: string | null;
}

/** The groups a provider may implement; it implements only what it can really do (design D3). */
interface OptionalGroups {
  catalog?: { listProducts: () => Promise<readonly CatalogProduct[]> };
  catalogAdmin?: { createProduct: ProviderAction; updateProduct: ProviderAction; archiveProduct: ProviderAction };
  /** We own the price. `productId` is the provider's own product id. */
  pricing?: { setPrice: (productId: string, amount: number, currency: string) => Promise<void> };
  billing?: Billing;
  /** A new link to the page where the user manages the purchase or updates the payment; not a group. */
  managementLink?: (purchase: PurchaseRef & { fixPayment: boolean }) => Promise<BillingAnswer<{ url: string }>>;
  describeManagement?: (product: ManagedProduct) => Management;
}

const actionsOfGroup = {
  catalog: ['listProducts'],
  catalogAdmin: ['createProduct', 'updateProduct', 'archiveProduct'],
  pricing: ['setPrice'],
  billing: ['checkout', 'cancel', 'changeProduct'],
} as const;

export type Capability = (typeof actionsOfGroup)[keyof typeof actionsOfGroup][number];

interface Capabilities {
  actions: readonly Capability[];
  /** A drive provider starts and stops payments (`billing`); a mirror provider copies them. */
  kind: 'mirror' | 'drive';
}

/** Derived from the groups the provider implements, and from nothing else. */
export const capabilitiesOf = (provider: OptionalGroups): Capabilities => ({
  actions: (Object.keys(actionsOfGroup) as (keyof typeof actionsOfGroup)[]).flatMap((group) =>
    provider[group] === undefined ? [] : actionsOfGroup[group],
  ),
  kind: provider.billing === undefined ? 'mirror' : 'drive',
});

/** The registered provider of a row, by its id and account. */
export const findProvider = (providers: readonly Provider[], id: string, account: string) =>
  providers.find((provider) => provider.id === id && provider.account === account);

/** The registered provider with this id; the webhook route and `provider_event` name a provider by its id alone. */
export const providerById = (providers: readonly Provider[], id: string) => providers.find((provider) => provider.id === id);

const requiredGroups = ['webhook', 'readState'] as const;

/**
 * Refuses a provider with the id grants use, a provider that lacks a required group, and two
 * providers with one id: the webhook route and `provider_event` name a provider by its id alone.
 */
export const checkProviders = (providers: readonly Provider[]) => {
  const seen = new Set<string>();
  for (const provider of providers) {
    if (provider.id === grantSource.provider) {
      throw new Error(`subscriptions: provider id ${provider.id} is reserved for grants.`);
    }
    for (const group of requiredGroups) {
      if ((provider as Partial<Provider>)[group] === undefined) {
        throw new Error(`subscriptions: provider ${provider.id} has no ${group}.`);
      }
    }
    if (seen.has(provider.id)) {
      throw new Error(`subscriptions: two providers with id ${provider.id}; give each account its own id.`);
    }
    seen.add(provider.id);
  }
};
