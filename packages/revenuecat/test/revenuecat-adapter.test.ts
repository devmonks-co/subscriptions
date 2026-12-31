import { readFileSync } from 'node:fs';

import { afterEach, expect, it, vi } from 'vitest';

import type { Page, Purchase, Subscription } from '../src/api-types.js';
import { revenueCat } from '../src/index.js';

type SubscriptionList = Page<Subscription>;
type PurchaseList = Page<Purchase>;

/** A saved RevenueCat answer from `test/fixtures`; a `.from-docs` file is built from RevenueCat's docs, not captured. */
const saved = (name: string): unknown => JSON.parse(readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8'));
const savedList = (name: string) => saved(name) as SubscriptionList;

/** The one subscription of the saved first purchase; changed copies stand in for stores the spike did not reach. */
const firstPurchase = () => {
  const [item] = savedList('subscriptions.json').items;
  if (item === undefined) throw new Error('fixture subscriptions.json has no item');
  return item;
};
const listOf = (...items: SubscriptionList['items']): SubscriptionList => ({ ...savedList('subscriptions.json'), items });

/** The one purchase of the saved one-time answer, built from RevenueCat's docs: the spike bought none. */
const savedPurchases = () => saved('purchases.json') as PurchaseList;
const firstOneTime = () => {
  const [item] = savedPurchases().items;
  if (item === undefined) throw new Error('fixture purchases.json has no item');
  return item;
};

const customer = '01a1d62e-35c3-7535-bd5e-e3efcd0fc872';
const periodEnd = new Date(1794818096885);

const json = (body: unknown, status = 200) => Response.json(body, { status });
const noPurchases = () => json({ ...savedPurchases(), items: [] });

/**
 * RevenueCat answers each purchases request with the next of `purchases`, or an empty list when
 * none is left, and every other request (subscriptions or products) with the next of `subscriptions`.
 */
const fakeRevenueCat = (subscriptions: Response[], purchases: Response[] = []) => {
  const fetch = vi.fn((request: Request) => {
    const isPurchases = new URL(request.url).pathname.endsWith('/purchases');
    const answer = isPurchases ? (purchases.shift() ?? noPurchases()) : subscriptions.shift();
    return answer === undefined ? Promise.reject(new Error('no saved answer left')) : Promise.resolve(answer);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
};
const revenueCatAnswers = (...subscriptions: Response[]) => fakeRevenueCat(subscriptions);

const webhookAuth = 'Bearer not-a-real-webhook-secret';
const adapter = () =>
  revenueCat({ account: 'proj2a4e231d', projectId: 'proj2a4e231d', apiKey: 'not-a-real-key', webhookAuth });

const readPurchases = async (event?: unknown) => {
  const result = await adapter().readState(customer, event);
  if (result.status !== 'ok') throw new Error(`readState answered ${result.status}`);
  return result.purchases;
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('Two pages of subscriptions', async () => {
  const afterRenewal = savedList('subscriptions-after-renewal.json');
  const fetch = revenueCatAnswers(
    json(saved('subscriptions-page-1-of-2.json')),
    json({ ...afterRenewal, items: afterRenewal.items.slice(0, 1) }),
  );

  const purchases = await readPurchases();

  expect(purchases.map((purchase) => purchase.externalId)).toEqual([
    'subTstfb490fe62d0cc734b4d109dbad17d57d',
    'subTstdd00b7de7b5530f572265c41d4b8cee4',
  ]);
  const secondRequest = fetch.mock.calls[1]?.[0];
  expect(new URL(secondRequest?.url ?? '').searchParams.get('starting_after')).toBe('subTstfb490fe62d0cc734b4d109dbad17d57d');
});

it('RevenueCat unavailable', async () => {
  revenueCatAnswers(
    json({ object: 'error', type: 'rate_limit_error', message: 'Rate limit exceeded', retryable: true, backoff_ms: 1000 }, 429),
  );

  await expect(adapter().readState(customer)).resolves.toEqual({ status: 'unavailable' });
});

it('Customer unknown to RevenueCat', async () => {
  revenueCatAnswers(json(saved('unknown-customer.json'), 404));

  await expect(adapter().readState(customer)).resolves.toEqual({ status: 'unknown_customer' });
});

it('Purchase gives a store subscription', async () => {
  revenueCatAnswers(json(listOf({ ...firstPurchase(), store: 'app_store' })));

  await expect(readPurchases()).resolves.toEqual([
    {
      externalId: 'subTstfb490fe62d0cc734b4d109dbad17d57d',
      environment: 'sandbox',
      channel: 'app_store',
      externalProductId: 'prod2c935a7fa7',
      kind: 'subscription',
      periodStart: new Date(1794817796885),
      periodEnd,
      trialEndsAt: null,
      accessEndsAt: periodEnd,
      willRenew: true,
      endedAt: null,
      endReason: null,
      billingIssue: false,
      providerData: {
        status: 'active',
        store_subscription_identifier: 'test_1794817796407_e76f9f38-e128-48fe-a3fb-74eb229b3d46',
      },
    },
  ]);
});

it('Renewal keeps the subscription id', async () => {
  revenueCatAnswers(json(saved('subscriptions.json')), json(saved('subscriptions-after-renewal.json')));
  const subscriptionId = 'subTstfb490fe62d0cc734b4d109dbad17d57d';

  const [before] = await readPurchases();
  const after = (await readPurchases()).find((purchase) => purchase.externalId === subscriptionId);

  expect(before?.externalId).toBe(subscriptionId);
  expect(before?.periodEnd).toEqual(periodEnd);
  expect(after?.periodEnd).toEqual(new Date(1794818996885));
});

it('Subscription without access ends', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(periodEnd.getTime() + 60_000));
  revenueCatAnswers(json(saved('subscriptions-expired.json')));

  const [purchase] = await readPurchases();

  // The saved expired subscription was set not to renew.
  expect(purchase).toMatchObject({ endedAt: periodEnd, accessEndsAt: periodEnd, endReason: 'cancelled' });
});

/** The saved expired subscription, changed; read a minute after its period end. */
const readEnded = async (changes: Partial<SubscriptionList['items'][number]>, event?: unknown) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(periodEnd.getTime() + 60_000));
  const [expired] = savedList('subscriptions-expired.json').items;
  if (expired === undefined) throw new Error('fixture subscriptions-expired.json has no item');
  revenueCatAnswers(json(listOf({ ...expired, ...changes })));
  const [purchase] = await readPurchases(event);
  return purchase;
};

it('Ended with no known reason', async () => {
  expect(await readEnded({ auto_renewal_status: 'will_renew' })).toMatchObject({ endReason: 'expired' });
});

it('Ended in billing retry', async () => {
  expect(await readEnded({ status: 'in_billing_retry', auto_renewal_status: 'will_renew' })).toMatchObject({ endReason: 'billing_error' });
});

it('Ended for a product change', async () => {
  expect(await readEnded({ auto_renewal_status: 'will_change_product' })).toMatchObject({ endReason: 'plan_changed' });
});

it('End reason from the expiration event', async () => {
  const expiration = saved('webhook-expiration.from-docs.json');

  expect(await readEnded({ auto_renewal_status: 'will_renew' }, expiration)).toMatchObject({ endReason: 'billing_error' });
});

it('Refund named by the cancellation event', async () => {
  const cancellation = saved('webhook-cancellation.from-docs.json');

  expect(await readEnded({ auto_renewal_status: 'will_renew' }, cancellation)).toMatchObject({ endReason: 'refund' });
});

it('Event of another subscription leaves the reason alone', async () => {
  const cancellation = saved('webhook-cancellation.from-docs.json');

  expect(await readEnded({ store_subscription_identifier: 'test_another_transaction' }, cancellation)).toMatchObject({ endReason: 'cancelled' });
});

it('Other stores left out', async () => {
  revenueCatAnswers(
    json(listOf({ ...firstPurchase(), id: 'sub_stripe', store: 'stripe' }, { ...firstPurchase(), id: 'sub_play', store: 'play_store' })),
  );

  const purchases = await readPurchases();

  expect(purchases.map(({ externalId, channel }) => ({ externalId, channel }))).toEqual([
    { externalId: 'sub_play', channel: 'play_store' },
  ]);
});

it('Trial on a yearly plan', async () => {
  const startsAt = 1794817796885;
  const trialEnd = startsAt + 7 * 24 * 60 * 60 * 1000;
  // A yearly product in its 7-day trial: the current period is the trial, and the plan renews into a year.
  const yearlyTrial: SubscriptionList['items'][number] = {
    ...firstPurchase(),
    id: 'sub_yearly',
    product_id: 'prod3624ad9bf9',
    status: 'trialing',
    current_period_starts_at: startsAt,
    current_period_ends_at: trialEnd,
    ends_at: trialEnd,
  };
  revenueCatAnswers(json(listOf(yearlyTrial)));

  const [purchase] = await readPurchases();

  expect(purchase).toMatchObject({ externalProductId: 'prod3624ad9bf9', trialEndsAt: new Date(trialEnd), periodEnd: new Date(trialEnd) });
});

it('Next page that repeats its cursor', async () => {
  const pageOne = () => json(saved('subscriptions-page-1-of-2.json'));
  const fetch = revenueCatAnswers(pageOne(), pageOne(), pageOne(), json(saved('subscriptions-after-renewal.json')));

  await expect(adapter().readState(customer)).resolves.toEqual({ status: 'unavailable' });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('Lifetime purchase', async () => {
  fakeRevenueCat([json(listOf())], [json(saved('purchases.json'))]);

  await expect(readPurchases()).resolves.toEqual([
    {
      externalId: 'purch1a2b3c4d5e',
      environment: 'production',
      channel: 'app_store',
      externalProductId: 'prod1a2b3c4d5e',
      kind: 'one_time',
      periodStart: new Date(1794817796885),
      periodEnd: null,
      trialEndsAt: null,
      accessEndsAt: null,
      willRenew: false,
      endedAt: null,
      endReason: null,
      billingIssue: false,
      providerData: { status: 'owned', store_purchase_identifier: '12345678' },
    },
  ]);
});

it('Refunded one-time purchase', async () => {
  const readAt = new Date(1794900000000);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(readAt);
  fakeRevenueCat([json(listOf())], [json({ ...savedPurchases(), items: [{ ...firstOneTime(), status: 'refunded' }] })]);

  const [purchase] = await readPurchases();

  expect(purchase).toMatchObject({ kind: 'one_time', endedAt: readAt, accessEndsAt: readAt, endReason: 'refund' });
});

/** A webhook request to the core's route, with this `Authorization` header or none. */
const webhookRequest = (authorization?: string) =>
  new Request('http://localhost:3000/api/auth/subscriptions/webhook/revenuecat', {
    method: 'POST',
    headers: authorization === undefined ? {} : { Authorization: authorization },
    body: JSON.stringify(saved('webhook-billing-issue.from-docs.json')),
  });

it('Right secret accepted', async () => {
  await expect(adapter().webhook.verify(webhookRequest(webhookAuth))).resolves.toBe(true);
});

it('Wrong secret rejected', async () => {
  const { verify } = adapter().webhook;

  await expect(verify(webhookRequest('Bearer another-secret'))).resolves.toBe(false);
  await expect(verify(webhookRequest())).resolves.toBe(false);
  // An empty header is none too, even when the configured value is empty by mistake.
  const unset = revenueCat({ account: 'proj2a4e231d', projectId: 'proj2a4e231d', apiKey: 'not-a-real-key', webhookAuth: '' });
  await expect(unset.webhook.verify(webhookRequest(''))).resolves.toBe(false);
});

it('Transfer names both customers', () => {
  const transfer = { api_version: '1.0', event: { id: 'evt_transfer', type: 'TRANSFER', transferred_from: ['a'], transferred_to: ['b'] } };

  expect(adapter().webhook.customersIn(transfer)).toEqual(['b', 'a']);
});

it('Aliases named once', () => {
  const event = { api_version: '1.0', event: { id: 'evt_renewal', type: 'RENEWAL', app_user_id: 'a', aliases: ['a', 'c'] } };

  expect(adapter().webhook.customersIn(event)).toEqual(['a', 'c']);
});

/** The saved first purchase, now in billing retry; RevenueCat still lists it with access. */
const inBillingRetry = () => listOf({ ...firstPurchase(), status: 'in_billing_retry' });

it("Grace from the webhook's expiry", async () => {
  const billingIssue = saved('webhook-billing-issue.from-docs.json');
  const graceEnd = new Date(periodEnd.getTime() + 3 * 24 * 60 * 60 * 1000);
  revenueCatAnswers(json(inBillingRetry()));

  const [purchase] = await readPurchases(billingIssue);

  expect(purchase).toMatchObject({ billingIssue: true, periodEnd, accessEndsAt: graceEnd });
});

it("No grace without the webhook's expiry", async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(periodEnd.getTime() + 60_000));
  revenueCatAnswers(json(inBillingRetry()));

  const [purchase] = await readPurchases();

  expect(purchase).toMatchObject({ billingIssue: true, endedAt: null, accessEndsAt: periodEnd });
});

it('Read stopped after 100 pages', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const page = savedList('subscriptions-page-1-of-2.json');
  const pages = Array.from({ length: 101 }, (_, read) =>
    json({ ...page, next_page: `/v2/projects/proj2a4e231d/customers/${customer}/subscriptions?limit=1&starting_after=sub${String(read)}` }),
  );
  const fetch = revenueCatAnswers(...pages);

  await expect(adapter().readState(customer)).resolves.toEqual({ status: 'unavailable' });
  expect(fetch).toHaveBeenCalledTimes(100);
  expect(error).toHaveBeenCalledExactlyOnceWith(
    `subscriptions: RevenueCat read of /projects/{project_id}/customers/{customer_id}/subscriptions for customer ${customer} stopped after 100 pages: the page cap`,
  );
});

it('Products listed with store identifiers', async () => {
  const fetch = revenueCatAnswers(json(saved('products-page-1-of-2.from-docs.json')), json(saved('products-page-2-of-2.from-docs.json')));

  await expect(adapter().catalog?.listProducts()).resolves.toEqual([
    { externalProductId: 'prod2c935a7fa7', storeIdentifier: 'pro_monthly' },
    { externalProductId: 'prod3624ad9bf9', storeIdentifier: 'pro_yearly' },
  ]);
  const [first, second] = fetch.mock.calls.map(([request]) => new URL(request.url));
  expect(first?.pathname).toBe('/v2/projects/proj2a4e231d/products');
  expect(second?.searchParams.get('starting_after')).toBe('prod2c935a7fa7');
});

it('Catalog unavailable', async () => {
  revenueCatAnswers(json({ object: 'error', type: 'rate_limit_error', message: 'Rate limit exceeded', retryable: true, backoff_ms: 1000 }, 429));

  await expect(adapter().catalog?.listProducts()).rejects.toThrow('subscriptions: RevenueCat products of project proj2a4e231d could not be read: HTTP 429');
});

it('RevenueCat is a mirror provider', () => {
  const { catalog, catalogAdmin, pricing, billing, describeManagement } = adapter();

  expect(Object.keys(catalog ?? {})).toEqual(['listProducts']);
  expect([catalogAdmin, pricing, billing]).toEqual([undefined, undefined, undefined]);
  expect(describeManagement?.({ externalProductId: 'prod3624ad9bf9', productKey: 'pro_yearly' })).toEqual({
    reason: 'Prices and products are managed in App Store Connect and Google Play',
    managedAt: 'https://app.revenuecat.com/projects/2a4e231d/product-catalog/products/prod3624ad9bf9',
  });
});
