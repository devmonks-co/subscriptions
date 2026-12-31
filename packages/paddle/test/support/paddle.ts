import { vi } from 'vitest';

import type { Adjustment, Price, Subscription, SubscriptionPreview, Transaction } from '../../src/client.js';

export const webhookSecret = 'pdl_ntfset_made_up_for_tests';
export const customer = 'ctm_01hv6y1jedq4p1n0yqn5ba3ky4';

const sandboxUrl = 'https://sandbox-api.paddle.com';
const day = 24 * 60 * 60 * 1000;
const at = (offset: number) => new Date(Date.now() + offset).toISOString();

export const price: Price = {
  id: 'pri_01gsz8x8sawmvhz1pv30nge1ke',
  product_id: 'pro_01gsz4t5hdjse780zja8vvr7jg',
  description: 'Monthly',
  type: 'standard',
  name: 'Monthly',
  billing_cycle: { frequency: 1, interval: 'month' },
  trial_period: null,
  tax_mode: 'account_setting',
  unit_price: { amount: '900', currency_code: 'USD' },
  unit_price_overrides: [],
  quantity: { minimum: 1, maximum: 1 },
  status: 'active',
  custom_data: null,
  import_meta: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

/** An active monthly subscription in Paddle's shape, 10 days into its period. */
export const subscription = (changes: Partial<Subscription> = {}, trialDates: { starts_at: string; ends_at: string } | null = null): Subscription => ({
  id: 'sub_01hv959anj4zrw503h2acawb3p',
  status: 'active',
  customer_id: customer,
  address_id: 'add_01hv958rbhm5n0r6h3tmna4gtv',
  business_id: null,
  currency_code: 'USD',
  created_at: at(-10 * day),
  updated_at: at(-10 * day),
  started_at: at(-10 * day),
  first_billed_at: at(-10 * day),
  next_billed_at: at(20 * day),
  paused_at: null,
  canceled_at: null,
  discount: null,
  collection_mode: 'automatic',
  billing_details: null,
  current_billing_period: { starts_at: at(-10 * day), ends_at: at(20 * day) },
  billing_cycle: { frequency: 1, interval: 'month' },
  scheduled_change: null,
  management_urls: {
    update_payment_method: null,
    cancel: 'https://sandbox-buyer-portal.paddle.com/cancel',
    view_subscription: 'https://sandbox-buyer-portal.paddle.com/view',
  },
  items: [
    {
      status: 'active',
      quantity: 1,
      recurring: true,
      created_at: at(-10 * day),
      updated_at: at(-10 * day),
      previously_billed_at: at(-10 * day),
      next_billed_at: at(20 * day),
      trial_dates: trialDates,
      price,
      product: {
        id: 'pro_01gsz4t5hdjse780zja8vvr7jg',
        name: 'Pro',
        description: null,
        type: 'standard',
        tax_category: 'standard',
        image_url: null,
        custom_data: null,
        status: 'active',
        import_meta: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    },
  ],
  custom_data: null,
  import_meta: null,
  consent_requirements: [],
  ...changes,
});

/** An approved full refund of `transaction()`, in the fields the adapter reads. */
export const adjustment = (changes: Partial<Adjustment> = {}) => ({
  id: 'adj_01hvgf2s84dr6reszzg29zbvcm',
  action: 'refund',
  type: 'full',
  status: 'approved',
  transaction_id: 'txn_01hv8wptq8987qeep44cyrewp9',
  subscription_id: 'sub_01hv959anj4zrw503h2acawb3p',
  customer_id: customer,
  totals: { total: '900' } as Adjustment['totals'],
  updated_at: at(-day),
  ...changes,
});

/** The completed payment of one billing period of `subscription()`. */
export const transaction = (period: NonNullable<Transaction['billing_period']>) => ({
  id: 'txn_01hv8wptq8987qeep44cyrewp9',
  subscription_id: 'sub_01hv959anj4zrw503h2acawb3p',
  billing_period: period,
  details: { totals: { grand_total: '900' } },
});

export interface FakeCustomer {
  id: string;
  email: string;
  status: 'active' | 'archived';
  custom_data?: Record<string, string>;
}

/** A checkout made through the API; `status` says whether it can still be paid. */
export interface FakeCheckout {
  id: string;
  customer_id: string;
  status: 'draft' | 'ready' | 'canceled';
  origin: 'api';
  items: { price_id: string; quantity: number }[];
  custom_data: Record<string, string>;
  checkout: { url: string };
}

/** The amounts of a preview, as text in cents; `total` and `tax` are there to be read by mistake. */
type PreviewTotals = Record<'total' | 'tax' | 'credit' | 'credit_to_balance' | 'grand_total' | 'grand_total_tax', string>;

/** Paddle's answer to a preview, in the fields the adapter reads. */
export const previewOf = (totals: PreviewTotals, renewal: string, next_billed_at: SubscriptionPreview['next_billed_at']) => ({
  immediate_transaction: { details: { totals } },
  next_billed_at,
  recurring_transaction_details: { totals: { total: renewal, currency_code: 'USD' } },
});

interface Options {
  subscriptions?: Subscription[];
  adjustments?: ReturnType<typeof adjustment>[];
  transactions?: ReturnType<typeof transaction>[];
  customers?: FakeCustomer[];
  checkouts?: FakeCheckout[];
  /** The error code Paddle refuses a plan change with. */
  changeError?: string;
  /** What Paddle answers to a preview of a change. */
  preview?: object | null;
  /** The first new transaction is answered with an outage. */
  failTransaction?: boolean;
  prices?: Price[];
  /** What Paddle says each subscription is charged per renewal, when a read asks for it. */
  recurringTotals?: { total: string; currency_code: string };
  /** Reading one subscription is answered with an outage. */
  failRenewalPreview?: boolean;
  pageSize?: number;
  /** Every call is answered with this status and Paddle's error body. */
  failWith?: number;
  /** The address the fake answers on; Paddle's sandbox when left out. */
  url?: string;
}

const id = (prefix: string, number: number) => `${prefix}_${String(number).padStart(26, '0')}`;

const one = (data: unknown, status = 200) => Response.json({ data, meta: { request_id: 'req_1' } }, { status });

const refusal = (status: number, code: string) => Response.json({ error: { type: 'request_error', code }, meta: { request_id: 'req_1' } }, { status });

/** Every call but the lists: changes, and reads of one thing; they change the given arrays as Paddle would. */
const routesOf = ({ subscriptions = [], customers = [], checkouts = [], changeError, preview, failTransaction = false, recurringTotals, failRenewalPreview = false }: Options) => {
  let outage = failTransaction;
  const found = (subscriptionId: string | undefined) => subscriptions.find((item) => item.id === subscriptionId);
  const routes: [method: string, path: RegExp, answer: (body: unknown, key: string) => Response][] = [
    [
      'POST',
      /^\/customers$/,
      (body) => {
        const { email, custom_data } = body as Pick<FakeCustomer, 'email' | 'custom_data'>;
        if (customers.some((item) => item.email === email)) return refusal(409, 'customer_already_exists');
        const made: FakeCustomer = { id: id('ctm', customers.length + 1), email, status: 'active', ...(custom_data && { custom_data }) };
        customers.push(made);
        return one(made, 201);
      },
    ],
    [
      'POST',
      /^\/transactions$/,
      (body) => {
        if (outage) {
          outage = false;
          return refusal(500, 'internal_error');
        }
        const sent = body as Pick<FakeCheckout, 'customer_id' | 'items' | 'custom_data' | 'checkout'>;
        const transactionId = id('txn', checkouts.length + 1);
        const made: FakeCheckout = {
          ...sent,
          id: transactionId,
          status: 'ready',
          origin: 'api',
          checkout: { url: `${sent.checkout.url}?_ptxn=${transactionId}` },
        };
        checkouts.push(made);
        return one(made, 201);
      },
    ],
    [
      'PATCH',
      /^\/transactions\/(\w+)$/,
      (body, key) => {
        const open = checkouts.find((item) => item.id === key);
        if (open === undefined) return refusal(404, 'entity_not_found');
        Object.assign(open, body);
        return one(open);
      },
    ],
    [
      'GET',
      /^\/subscriptions\/(\w+)$/,
      (_, key) => {
        if (failRenewalPreview) return refusal(500, 'internal_error');
        const item = found(key);
        if (item === undefined) return refusal(404, 'entity_not_found');
        return one(recurringTotals === undefined ? item : { ...item, recurring_transaction_details: { totals: recurringTotals } });
      },
    ],
    [
      'PATCH',
      /^\/subscriptions\/(\w+)$/,
      (body, key) => {
        const item = found(key);
        if (item === undefined) return refusal(404, 'entity_not_found');
        if (changeError !== undefined) return refusal(400, changeError);
        const [sent] = (body as { items: { price_id: string }[] }).items;
        const [first] = item.items;
        if (sent !== undefined && first !== undefined) Object.assign(first, { price: { ...first.price, id: sent.price_id } });
        return one(item);
      },
    ],
    [
      'PATCH',
      /^\/subscriptions\/(\w+)\/preview$/,
      (_, key) => {
        if (found(key) === undefined) return refusal(404, 'entity_not_found');
        if (changeError !== undefined) return refusal(400, changeError);
        return one(preview);
      },
    ],
    [
      'POST',
      /^\/subscriptions\/(\w+)\/cancel$/,
      (body, key) => {
        const item = found(key);
        if (item === undefined) return refusal(404, 'entity_not_found');
        // Paddle waits for the period end unless it is told to cancel at once.
        if ((body as { effective_from?: string }).effective_from === 'immediately') {
          Object.assign(item, { status: 'canceled', canceled_at: at(0), current_billing_period: null });
        } else {
          if (item.current_billing_period === null) return refusal(400, 'subscription_update_when_paused');
          item.scheduled_change = { action: 'cancel', effective_at: item.current_billing_period.ends_at, resume_at: null };
        }
        return one(item);
      },
    ],
    [
      'POST',
      /^\/customers\/(\w+)\/portal-sessions$/,
      (body, key) => {
        const link = (action: string, subscriptionId: string) =>
          `https://sandbox-customer-portal.paddle.com/cpl_1?action=${action}&subscription_id=${subscriptionId}`;
        const { subscription_ids: ids } = body as { subscription_ids: string[] };
        return one(
          {
            id: 'cpls_1',
            customer_id: key,
            urls: {
              general: { overview: 'https://sandbox-customer-portal.paddle.com/cpl_1' },
              subscriptions: ids.map((subscriptionId) => ({
                id: subscriptionId,
                view_subscription: link('view_subscription', subscriptionId),
                update_subscription_payment_method: link('update_subscription_payment_method', subscriptionId),
                cancel_subscription: link('cancel_subscription', subscriptionId),
              })),
            },
            created_at: at(0),
          },
          201,
        );
      },
    ],
  ];
  return async (request: Request) => {
    const { pathname } = new URL(request.url);
    for (const [method, path, answer] of routes) {
      const match = path.exec(pathname);
      if (match !== null && method === request.method) return answer(request.method === 'GET' ? undefined : await request.clone().json(), match[1] ?? '');
    }
    throw new Error(`unexpected call: ${request.method} ${request.url}`);
  };
};

/** A fake of Paddle's API in place of `fetch`; a call to anything else fails the test. */
export const fakePaddle = (options: Options = {}) => {
  const { subscriptions = [], adjustments = [], transactions = [], customers = [], checkouts = [], prices = [], pageSize = 200, failWith, url: address = sandboxUrl } = options;
  const route = routesOf(options);
  const lists: Record<string, (query: (name: string) => string[] | undefined) => { id: string }[]> = {
    '/subscriptions': (query) => subscriptions.filter((item) => query('customer_id')?.includes(item.customer_id)),
    '/adjustments': (query) =>
      adjustments.filter((item) => query('customer_id')?.includes(item.customer_id) && (query('action')?.includes(item.action) ?? true)),
    '/transactions': (query) => {
      if (query('id') !== undefined) return transactions.filter((item) => query('id')?.includes(item.id));
      return checkouts.filter(
        (item) => query('customer_id')?.includes(item.customer_id) && query('status')?.includes(item.status) && query('origin')?.includes(item.origin),
      );
    },
    // Paddle lists only active customers unless the status is asked for.
    '/customers': (query) =>
      customers.filter((item) => query('email')?.includes(item.email) && (query('status') ?? ['active']).includes(item.status)),
    // Paddle lists only active prices unless the status is asked for.
    '/prices': (query) => prices.filter((item) => (query('status') ?? ['active']).includes(item.status)),
  };
  const fetch = vi.fn((request: Request) => {
    const url = new URL(request.url);
    const list = lists[url.pathname];
    if (url.origin !== address) return Promise.reject(new Error(`unexpected call: ${request.method} ${request.url}`));
    if (failWith !== undefined) return Promise.resolve(refusal(failWith, 'too_many_requests'));
    if (request.method !== 'GET' || list === undefined) return route(request);
    const found = list((name) => url.searchParams.get(name)?.split(','));
    const after = url.searchParams.get('after');
    const start = after === null ? 0 : found.findIndex((item) => item.id === after) + 1;
    const data = found.slice(start, start + pageSize);
    const next = new URL(url);
    next.searchParams.set('after', data.at(-1)?.id ?? '');
    return Promise.resolve(
      Response.json({
        data,
        meta: {
          request_id: 'req_1',
          pagination: { per_page: pageSize, next: next.href, has_more: start + pageSize < found.length, estimated_total: found.length },
        },
      }),
    );
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString('hex');

/** Paddle's `h1`: HMAC-SHA256 of `ts`, a colon and the raw body. */
export const signatureOf = async (ts: number, body: string, secret = webhookSecret) => {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`${String(ts)}:${body}`)));
};

export const secondsNow = () => Math.floor(Date.now() / 1000);

export const webhookRequest = (body: string, header: string) =>
  new Request('https://app.example.com/webhook', { method: 'POST', body, headers: { 'Paddle-Signature': header } });

export const updatedEvent = {
  event_id: 'evt_01hv8x2axz5hkcqfbr1ddtc3ch',
  event_type: 'subscription.updated',
  occurred_at: '2026-12-01T10:00:00Z',
  notification_id: 'ntf_01hv8x2b4q8t4h5b9y0n3g6w2d',
  data: { id: 'sub_01hv959anj4zrw503h2acawb3p', customer_id: customer },
};
