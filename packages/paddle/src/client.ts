import createClient from 'openapi-fetch';

import type { components, paths } from './openapi.js';

export type Subscription = components['schemas']['Subscription'];
export type Adjustment = components['schemas']['Adjustment'];
export type Transaction = components['schemas']['TransactionIncludes'];
export type SubscriptionPreview = components['schemas']['SubscriptionPreview'];
export type Price = components['schemas']['Price'];

const baseUrls = { sandbox: 'https://sandbox-api.paddle.com', live: 'https://api.paddle.com' };
/** What a key of each environment starts with. */
const keyPrefixes = { sandbox: 'pdl_sdbx_', live: 'pdl_live_' };
/** A request that takes longer is unavailable. */
const timeoutMs = 5000;
/** A plan change charges the card before Paddle answers, which it says may take longer than usual. */
const changeTimeoutMs = 30_000;
/** The largest page Paddle answers for each list. */
const pageSizes = { subscriptions: 200, adjustments: 50, transactions: 30, prices: 200, customers: 200 };
/** Pages read before a list is unavailable: far more than one customer or one catalog has. */
const maxPages = 50;

export interface ClientOptions {
  environment: keyof typeof baseUrls;
  apiKey: string;
  /** In place of Paddle's address, so that tests can point at a fake. */
  baseUrl?: string;
}

/** The key goes out with every call, so only this computer may be reached without TLS. */
const checkedBaseUrl = (baseUrl: string) => {
  const { protocol, hostname } = new URL(baseUrl);
  if (protocol === 'https:' || (protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname))) return baseUrl;
  throw new Error('subscriptions: the Paddle baseUrl must be https, or http on localhost.');
};

/** A whole list, never part of one: a list cut short would end purchases that are still there. */
type ListAnswer<T> = { status: 'ok'; items: T[] } | { status: 'unavailable'; cause: string };

/** `rejected` is Paddle saying no to this request; `unavailable` says nothing about the request. */
type Answer<T> = { status: 'ok'; data: T } | { status: 'rejected'; code: string | undefined } | { status: 'unavailable' };

interface One<T> {
  data?: { data: T };
  error?: components['schemas']['ErrorResponse'];
  response: Response;
}

interface Page<T> {
  data?: { data: T[]; meta: components['schemas']['PaginatedMeta'] };
  response: Response;
}

const logFailure = (what: string, cause: string) => {
  console.error(`subscriptions: Paddle ${what} failed: ${cause}`);
};

const causeOf = (error: unknown) => (error instanceof Error ? error.name : 'unknown error');

const unavailable = (path: string, cause: string) => {
  logFailure(`read of ${path}`, cause);
  return { status: 'unavailable', cause } as const;
};

const listAll = async <T>(path: string, get: (after: { after?: string }) => Promise<Page<T>>): Promise<ListAnswer<T>> => {
  const items: T[] = [];
  let after: string | undefined;
  try {
    for (let page = 0; page < maxPages; page++) {
      const { data, response } = await get(after === undefined ? {} : { after });
      if (data === undefined) return unavailable(path, `HTTP ${String(response.status)}`);
      items.push(...data.data);
      if (!data.meta.pagination.has_more) return { status: 'ok', items };
      after = new URL(data.meta.pagination.next).searchParams.get('after') ?? undefined;
      if (after === undefined) return unavailable(path, 'the next page has no cursor');
    }
    return unavailable(path, 'the page cap');
  } catch (error) {
    // A timeout, a network failure, or an answer without the body its status promises.
    return unavailable(path, causeOf(error));
  }
};

const send = async <T>(path: string, request: () => Promise<One<T>>): Promise<Answer<T>> => {
  try {
    const { data, error, response } = await request();
    if (data !== undefined) return { status: 'ok', data: data.data };
    const code = error?.error.code;
    logFailure(`request ${path}`, `HTTP ${String(response.status)} ${code ?? ''}`.trimEnd());
    const outage = [401, 403, 429].includes(response.status) || response.status >= 500;
    return outage ? { status: 'unavailable' } : { status: 'rejected', code };
  } catch (error) {
    logFailure(`request ${path}`, causeOf(error));
    return { status: 'unavailable' };
  }
};

/** Puts the price in place of the subscription's item and bills the difference now, or changes nothing. */
const changeBody = (priceId: string) => ({
  items: [{ price_id: priceId, quantity: 1 }],
  proration_billing_mode: 'prorated_immediately' as const,
  on_payment_failure: 'prevent_change' as const,
});

/** Paddle's Billing API, typed from its OpenAPI file. */
export const paddleClient = ({ environment, apiKey, baseUrl }: ClientOptions) => {
  const other = environment === 'live' ? 'sandbox' : 'live';
  if (apiKey.startsWith(keyPrefixes[other])) {
    throw new Error(`subscriptions: the Paddle environment is ${environment}, but the API key is a ${other} key.`);
  }
  const client = createClient<paths>({
    baseUrl: baseUrl === undefined ? baseUrls[environment] : checkedBaseUrl(baseUrl),
    headers: { Authorization: `Bearer ${apiKey}` },
    // Paddle takes a list as one comma-separated value.
    querySerializer: { array: { style: 'form', explode: false } },
  });

  const signal = () => AbortSignal.timeout(timeoutMs);

  return {
    /** Every subscription of the customer, in every status. */
    listSubscriptions: (customerId: string) =>
      listAll('/subscriptions', (after) =>
        client.GET('/subscriptions', {
          params: { query: { customer_id: [customerId], per_page: pageSizes.subscriptions, ...after } },
          signal: signal(),
        }),
      ),
    /** The customer's refunds and chargebacks, in every status. */
    listAdjustments: (customerId: string) =>
      listAll('/adjustments', (after) =>
        client.GET('/adjustments', {
          params: {
            query: { customer_id: [customerId], action: ['refund', 'chargeback', 'chargeback_warning'], per_page: pageSizes.adjustments, ...after },
          },
          signal: signal(),
        }),
      ),
    listTransactions: (ids: string[]) =>
      listAll('/transactions', (after) =>
        client.GET('/transactions', { params: { query: { id: ids, per_page: pageSizes.transactions, ...after } }, signal: signal() }),
      ),
    /** Every recurring price, the archived ones too: old subscribers keep their price. */
    listPrices: () =>
      listAll('/prices', (after) =>
        client.GET('/prices', {
          params: { query: { recurring: true, status: ['active', 'archived'], per_page: pageSizes.prices, ...after } },
          signal: signal(),
        }),
      ),
    /** The user id marks the customer as made for this user; unlike a transaction's custom data, a buyer cannot set it. */
    createCustomer: (email: string, userId: string) =>
      send('POST /customers', () => {
        // Paddle's file types custom data as an object without properties.
        const body = { email, custom_data: { user_id: userId } as object, locale: 'en' };
        // Paddle sets marketing_consent itself (read-only); the generated type still asks for it.
        return client.POST('/customers', { body: body as typeof body & { marketing_consent: boolean }, signal: signal() });
      }),
    /** The customers with this email, the archived ones too: Paddle lists only active ones by itself. */
    listCustomers: (email: string) =>
      listAll('/customers', (after) =>
        client.GET('/customers', {
          params: { query: { email: [email], status: ['active', 'archived'], per_page: pageSizes.customers, ...after } },
          signal: signal(),
        }),
      ),
    /** The customer's checkouts our API made that can still be paid. */
    listOpenTransactions: (customerId: string) =>
      listAll('/transactions', (after) =>
        client.GET('/transactions', {
          params: {
            query: { customer_id: [customerId], status: ['draft', 'ready'], origin: ['api'], per_page: pageSizes.transactions, ...after },
          },
          signal: signal(),
        }),
      ),
    /** One of the price for the customer, paid on the given checkout page; the user id is for a person in the dashboard. */
    createTransaction: ({ customerId, priceId, userId, checkoutUrl }: Record<'customerId' | 'priceId' | 'userId' | 'checkoutUrl', string>) =>
      send('POST /transactions', () =>
        client.POST('/transactions', {
          body: {
            customer_id: customerId,
            items: [{ price_id: priceId, quantity: 1 }],
            // Paddle's file types custom data as an object without properties.
            custom_data: { user_id: userId } as object,
            collection_mode: 'automatic',
            checkout: { url: checkoutUrl },
          },
          signal: signal(),
        }),
      ),
    cancelTransaction: (id: string) =>
      send('PATCH /transactions/{transaction_id}', () =>
        client.PATCH('/transactions/{transaction_id}', {
          params: { path: { transaction_id: id } },
          body: { status: 'canceled' },
          signal: signal(),
        }),
      ),
    getSubscription: (id: string, include?: 'recurring_transaction_details'[]) =>
      send('GET /subscriptions/{subscription_id}', () =>
        client.GET('/subscriptions/{subscription_id}', {
          params: { path: { subscription_id: id }, ...(include && { query: { include } }) },
          signal: signal(),
        }),
      ),
    changePrice: (id: string, priceId: string) =>
      send('PATCH /subscriptions/{subscription_id}', () =>
        client.PATCH('/subscriptions/{subscription_id}', {
          params: { path: { subscription_id: id } },
          body: changeBody(priceId),
          signal: AbortSignal.timeout(changeTimeoutMs),
        }),
      ),
    /** What `changePrice` would do, without doing it. */
    previewPrice: (id: string, priceId: string) =>
      send('PATCH /subscriptions/{subscription_id}/preview', () =>
        client.PATCH('/subscriptions/{subscription_id}/preview', {
          params: { path: { subscription_id: id } },
          body: changeBody(priceId),
          signal: signal(),
        }),
      ),
    cancelSubscription: (id: string, effectiveFrom: 'next_billing_period' | 'immediately') =>
      send('POST /subscriptions/{subscription_id}/cancel', () =>
        client.POST('/subscriptions/{subscription_id}/cancel', {
          params: { path: { subscription_id: id } },
          body: { effective_from: effectiveFrom },
          signal: signal(),
        }),
      ),
    createPortalSession: (customerId: string, subscriptionId: string) =>
      send('POST /customers/{customer_id}/portal-sessions', () =>
        client.POST('/customers/{customer_id}/portal-sessions', {
          params: { path: { customer_id: customerId } },
          body: { subscription_ids: [subscriptionId] },
          signal: signal(),
        }),
      ),
  };
};

export type PaddleClient = ReturnType<typeof paddleClient>;
