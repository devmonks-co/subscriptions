/**
 * The parts of RevenueCat's REST API version 2 this adapter reads, written by hand: three lists,
 * and only the fields used here. The full reference is at https://www.revenuecat.com/docs/api-v2.
 */

type Environment = 'production' | 'sandbox';

/** Times are in milliseconds since 1970. */
export interface Subscription {
  id: string;
  product_id: string | null;
  current_period_starts_at: number;
  current_period_ends_at: number | null;
  ends_at: number | null;
  gives_access: boolean;
  auto_renewal_status:
    | 'will_renew'
    | 'will_not_renew'
    | 'will_change_product'
    | 'will_pause'
    | 'requires_price_increase_consent'
    | 'has_already_renewed';
  status: 'trialing' | 'active' | 'expired' | 'in_grace_period' | 'in_billing_retry' | 'paused' | 'unknown' | 'incomplete';
  environment: Environment;
  store: string;
  store_subscription_identifier: string;
}

export interface Purchase {
  id: string;
  product_id: string;
  purchased_at: number;
  status: 'owned' | 'refunded';
  environment: Environment;
  store: string;
  store_purchase_identifier: string;
}

interface Product {
  id: string;
  store_identifier: string;
}

export interface Page<Item> {
  items: Item[];
  /** The address of the next page; null on the last one. */
  next_page: string | null;
}

/** A `GET` that answers one page, in the shape `openapi-fetch` reads its types from. */
interface ListOf<Item, PathIds> {
  get: {
    parameters: { path: PathIds; query?: { limit?: number; starting_after?: string } };
    responses: {
      200: { content: { 'application/json': Page<Item> } };
      default: { content: { 'application/json': { type: string } } };
    };
  };
}

interface ProjectId {
  project_id: string;
}
interface CustomerId extends ProjectId {
  customer_id: string;
}

export interface Paths {
  '/projects/{project_id}/customers/{customer_id}/subscriptions': ListOf<Subscription, CustomerId>;
  '/projects/{project_id}/customers/{customer_id}/purchases': ListOf<Purchase, CustomerId>;
  '/projects/{project_id}/products': ListOf<Product, ProjectId>;
}
