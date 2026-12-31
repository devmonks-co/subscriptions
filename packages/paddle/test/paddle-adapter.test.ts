import { readFileSync } from 'node:fs';

import { Miniflare } from 'miniflare';
import ts from 'typescript';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { capabilitiesOf } from '../../core/src/provider.js';
import type { Adjustment, Price, Subscription } from '../src/client.js';
import { paddle } from '../src/index.js';
import {
  adjustment,
  customer,
  fakePaddle,
  previewOf,
  price,
  secondsNow,
  signatureOf,
  subscription,
  transaction,
  type FakeCheckout,
  type FakeCustomer,
  updatedEvent,
  webhookRequest,
  webhookSecret,
} from './support/paddle.js';

const day = 24 * 60 * 60 * 1000;
const checkoutUrl = 'https://app.example.com/pay';
const now = new Date('2026-12-10T12:00:00.000Z');
const at = (offset: number) => new Date(now.getTime() + offset);
const iso = (offset: number) => at(offset).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const adapter = (page = checkoutUrl, baseUrl?: string) =>
  paddle({
    account: 'paddle_sandbox',
    environment: 'sandbox',
    apiKey: 'pdl_sdbx_not-a-real-key',
    webhookSecret,
    checkoutUrl: page,
    ...(baseUrl !== undefined && { baseUrl }),
  });

const readOne = async (changes: Partial<Subscription> = {}, trialDates: { starts_at: string; ends_at: string } | null = null) => {
  fakePaddle({ subscriptions: [subscription(changes, trialDates)] });
  const result = await adapter().readState(customer);
  if (result.status !== 'ok') throw new Error(`readState answered ${result.status}`);
  const [purchase] = result.purchases;
  return purchase;
};

const body = JSON.stringify(updatedEvent);
const verify = (header: string, sent = body) => adapter().webhook.verify(webhookRequest(sent, header));
const signed = async (ts = secondsNow()) => `ts=${String(ts)};h1=${await signatureOf(ts, body)}`;

it('Signature checked inside workerd', async () => {
  vi.useRealTimers();
  const source = readFileSync(new URL('../src/webhook.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } });
  const worker = new Miniflare({
    modules: [
      {
        type: 'ESModule',
        path: 'worker.js',
        contents: `import { webhook } from './webhook.js';
          export default { fetch: async (request) => Response.json(await webhook(${JSON.stringify(webhookSecret)}).verify(request)) };`,
      },
      { type: 'ESModule', path: 'webhook.js', contents: outputText },
    ],
    compatibilityDate: '2026-07-01',
  });
  try {
    const response = await worker.dispatchFetch('https://app.example.com/webhook', {
      method: 'POST',
      body,
      headers: { 'Paddle-Signature': await signed() },
    });

    await expect(response.json()).resolves.toBe(true);
  } finally {
    await worker.dispose();
  }
});

it('Changed body refused', async () => {
  const header = await signed();

  await expect(verify(header, body.replace('updated', 'updatee'))).resolves.toBe(false);
});

it('Old signature refused', async () => {
  await expect(verify(await signed(secondsNow() - 6 * 60))).resolves.toBe(false);
});

it('Two signatures during a secret rotation', async () => {
  const ts = secondsNow();
  const old = await signatureOf(ts, body, 'pdl_ntfset_the_old_secret');

  await expect(verify(`ts=${String(ts)};h1=${old};h1=${await signatureOf(ts, body)}`)).resolves.toBe(true);
});

it('Subscription event names its customer', () => {
  const { webhook } = adapter();

  expect(webhook.eventId(updatedEvent)).toBe('evt_01hv8x2axz5hkcqfbr1ddtc3ch');
  expect(webhook.customersIn(updatedEvent)).toEqual([customer]);
});

it('Active Paddle subscription', async () => {
  const period = { starts_at: iso(-10 * day), ends_at: iso(20 * day) };

  await expect(readOne({ current_billing_period: period })).resolves.toEqual({
    externalId: 'sub_01hv959anj4zrw503h2acawb3p',
    environment: 'sandbox',
    channel: 'web',
    externalProductId: 'pri_01gsz8x8sawmvhz1pv30nge1ke',
    kind: 'subscription',
    periodStart: at(-10 * day),
    periodEnd: at(20 * day),
    trialEndsAt: null,
    accessEndsAt: at(21 * day),
    willRenew: true,
    endedAt: null,
    endReason: null,
    billingIssue: false,
    providerData: { status: 'active' },
  });
});

it('Paddle trial', async () => {
  const trial = { starts_at: iso(-7 * day), ends_at: iso(7 * day) };

  await expect(readOne({ status: 'trialing', current_billing_period: trial }, trial)).resolves.toMatchObject({
    trialEndsAt: at(7 * day),
    accessEndsAt: at(8 * day),
    willRenew: true,
  });
});

it('Paddle subscription with a scheduled cancel', async () => {
  await expect(
    readOne({
      current_billing_period: { starts_at: iso(-10 * day), ends_at: iso(20 * day) },
      scheduled_change: { action: 'cancel', effective_at: iso(20 * day), resume_at: null },
    }),
  ).resolves.toMatchObject({ willRenew: false, endedAt: null, accessEndsAt: at(20 * day) });
});

it('Past-due Paddle subscription', async () => {
  await expect(
    readOne({ status: 'past_due', current_billing_period: { starts_at: iso(-3 * day), ends_at: iso(27 * day) } }),
  ).resolves.toMatchObject({ billingIssue: true, periodEnd: at(-3 * day), accessEndsAt: at(11 * day), willRenew: true, endedAt: null });
});

it('Paused Paddle subscription', async () => {
  await expect(readOne({ status: 'paused', paused_at: iso(-day), current_billing_period: null })).resolves.toMatchObject({
    endedAt: null,
    willRenew: false,
    accessEndsAt: at(-day),
  });
});

it('Canceled Paddle subscription', async () => {
  await expect(readOne({ status: 'canceled', canceled_at: iso(-day), current_billing_period: null })).resolves.toMatchObject({
    endedAt: at(-day),
    accessEndsAt: at(-day),
    endReason: 'expired',
    willRenew: false,
  });
});

it('Two pages of Paddle subscriptions', async () => {
  const second = subscription({ id: 'sub_01hvsecondsecondsecondseco' });
  const fetch = fakePaddle({ subscriptions: [subscription(), second], pageSize: 1 });

  const result = await adapter().readState(customer);

  expect(result).toMatchObject({ purchases: [{ externalId: 'sub_01hv959anj4zrw503h2acawb3p' }, { externalId: second.id }] });
  expect(fetch.mock.calls.filter(([request]) => new URL(request.url).pathname === '/subscriptions')).toHaveLength(2);
});

it('Id that is not a Paddle customer', async () => {
  const fetch = fakePaddle();

  await expect(adapter().readState('01a1d62e-35c3-7535-bd5e-e3efcd0fc872')).resolves.toEqual({ status: 'unknown_customer' });
  expect(fetch).not.toHaveBeenCalled();
});

it('Sandbox key with the live environment refused', () => {
  const create = () => paddle({ account: 'paddle_live', environment: 'live', apiKey: 'pdl_sdbx_not-a-real-key', webhookSecret, checkoutUrl });

  expect(create).toThrow(/live/);
  expect(create).not.toThrow(/not-a-real-key/);
});

it('Every call at a given base address', async () => {
  const address = 'http://localhost:4010';
  const fetch = fakePaddle({ url: address, subscriptions: [subscription()] });
  const local = adapter(checkoutUrl, address);

  await local.readState(customer);
  await local.catalog?.listProducts();
  await local.billing?.checkout({ user, customer: undefined, externalProductId: monthly });
  await local.billing?.changeProduct({ ...purchase, externalProductId: yearly });
  await local.billing?.cancel(purchase);
  await local.managementLink?.({ ...purchase, fixPayment: false });

  const called = new Set(fetch.mock.calls.map(([request]) => `${request.method} ${new URL(request.url).pathname.replace(/_\w+/, '')}`));
  expect([...called].sort()).toEqual([
    'GET /adjustments',
    'GET /prices',
    'GET /subscriptions',
    'GET /subscriptions/sub',
    'GET /transactions',
    'PATCH /subscriptions/sub',
    'POST /customers',
    'POST /customers/ctm/portal-sessions',
    'POST /subscriptions/sub/cancel',
    'POST /transactions',
  ]);
});

it("Paddle's own addresses by default", async () => {
  const fetch = vi.fn<(request: Request) => Promise<Response>>(() =>
    Promise.resolve(Response.json({ data: [], meta: { pagination: { has_more: false } } })),
  );
  vi.stubGlobal('fetch', fetch);

  await adapter().catalog?.listProducts();
  await paddle({ account: 'paddle_live', environment: 'live', apiKey: 'pdl_live_not-a-real-key', webhookSecret, checkoutUrl }).catalog?.listProducts();

  expect(fetch.mock.calls.map(([request]) => new URL(request.url).origin)).toEqual(['https://sandbox-api.paddle.com', 'https://api.paddle.com']);
});

it('Clear-text base address refused', () => {
  const create = (baseUrl: string) => () => adapter(checkoutUrl, baseUrl);

  for (const refused of ['http://paddle.example.com', 'http://localhost.example.com', 'ftp://localhost', 'localhost:4010', '']) {
    expect(create(refused)).toThrow();
  }
  for (const accepted of ['https://paddle.example.com', 'http://localhost:4010', 'http://127.0.0.1:4010', 'http://[::1]:4010']) {
    expect(create(accepted)).not.toThrow();
  }
});

it('Paddle rate limit', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  fakePaddle({ failWith: 429 });

  await expect(adapter().readState(customer)).resolves.toEqual({ status: 'unavailable' });
  expect(log).toHaveBeenCalledExactlyOnceWith('subscriptions: Paddle read of /subscriptions failed: HTTP 429');
});

const period = { starts_at: iso(-10 * day), ends_at: iso(20 * day) };

const readAdjusted = async (changes: Parameters<typeof adjustment>[0], subscriptionChanges: Partial<Subscription> = {}) => {
  fakePaddle({
    subscriptions: [subscription({ current_billing_period: period, ...subscriptionChanges })],
    adjustments: [adjustment({ updated_at: iso(-day), ...changes })],
    transactions: [transaction(period)],
  });
  const result = await adapter().readState(customer);
  if (result.status !== 'ok') throw new Error(`readState answered ${result.status}`);
  const [purchase] = result.purchases;
  return purchase;
};

it('Full refund of an active Paddle subscription', async () => {
  await expect(readAdjusted({})).resolves.toMatchObject({ accessEndsAt: at(-day), endedAt: null, willRenew: true });
});

it('Refund waiting for approval', async () => {
  await expect(readAdjusted({ status: 'pending_approval' })).resolves.toMatchObject({ accessEndsAt: at(21 * day) });
});

it('Partial refund', async () => {
  await expect(readAdjusted({ type: 'partial', totals: { total: '300' } as Adjustment['totals'] })).resolves.toMatchObject({ accessEndsAt: at(21 * day) });
});

it('Chargeback on a canceled Paddle subscription', async () => {
  await expect(
    readAdjusted({ action: 'chargeback' }, { status: 'canceled', canceled_at: iso(-day), current_billing_period: null }),
  ).resolves.toMatchObject({ endedAt: at(-day), accessEndsAt: at(-day), endReason: 'refund' });
});

it('Chargeback reversed', async () => {
  await expect(readAdjusted({ action: 'chargeback', status: 'reversed' })).resolves.toMatchObject({ accessEndsAt: at(21 * day) });
});

it('Paddle prices listed', async () => {
  const yearly = { store_identifier: 'pro_yearly' } as object as Price['custom_data'];
  fakePaddle({
    prices: [
      { ...price, id: 'pri_active', custom_data: yearly },
      { ...price, id: 'pri_archived', status: 'archived', custom_data: yearly },
      { ...price, id: 'pri_unnamed' },
    ],
    pageSize: 2,
  });

  await expect(adapter().catalog?.listProducts()).resolves.toEqual([
    expect.objectContaining({ externalProductId: 'pri_active', storeIdentifier: 'pro_yearly' }),
    expect.objectContaining({ externalProductId: 'pri_archived', storeIdentifier: 'pro_yearly' }),
    expect.objectContaining({ externalProductId: 'pri_unnamed', storeIdentifier: 'pri_unnamed' }),
  ]);
});

it('Paddle price details listed', async () => {
  fakePaddle({ prices: [price, { ...price, id: 'pri_archived', status: 'archived' }] });

  const listed = await adapter().catalog?.listProducts();

  const monthlyUsd = { amount: 900, currency: 'USD', interval: { unit: 'month', count: 1 } };
  expect(listed?.map((product) => product.price)).toEqual([
    { ...monthlyUsd, status: 'active' },
    { ...monthlyUsd, status: 'archived' },
  ]);
});

it('Paddle price and product changes', () => {
  const { catalogChanged } = adapter().webhook;
  const types = ['price.created', 'price.updated', 'product.updated', 'subscription.updated'];

  expect(types.map((type) => catalogChanged?.({ ...updatedEvent, event_type: type }))).toEqual([true, true, true, false]);
});

it("Paddle subscriber's own price", async () => {
  fakePaddle({ subscriptions: [subscription()], recurringTotals: { total: '1080', currency_code: 'EUR' } });

  const result = await adapter().readState(customer);

  expect(result).toMatchObject({ status: 'ok', purchases: [{ price: { amount: 1080, currency: 'EUR' } }] });
});

it('Paddle charge that cannot be read', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  fakePaddle({ subscriptions: [subscription()], failRenewalPreview: true });

  const result = await adapter().readState(customer);

  expect(result).toMatchObject({ status: 'ok', purchases: [{ externalId: subscription().id }] });
  expect(result).not.toHaveProperty('purchases.0.price');
});

it("Paddle's capabilities", () => {
  expect(capabilitiesOf(adapter())).toEqual({ actions: ['listProducts', 'checkout', 'cancel', 'changeProduct'], kind: 'drive' });
});

const monthly = price.id;
const yearly = 'pri_01h1vjfevh5etwq3rb416a23h2';
const user = { id: '01a1d62e-35c3-7535-bd5e-e3efcd0fc872', email: 'ada@example.com', emailVerified: true };
const purchase = { customer, externalId: subscription().id };

const checkout = (changes: Partial<typeof user> = {}, linked?: string) =>
  adapter().billing?.checkout({ user: { ...user, ...changes }, customer: linked, externalProductId: monthly });

const paddleWith = (existing: FakeCustomer['status'] | 'none') => {
  const customers: FakeCustomer[] = existing === 'none' ? [] : [{ id: customer, email: user.email, status: existing }];
  const checkouts: FakeCheckout[] = [];
  fakePaddle({ customers, checkouts });
  return { customers, checkouts };
};

const silenceLog = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

it('First Paddle checkout', async () => {
  const { customers, checkouts } = paddleWith('none');

  const answer = await checkout();

  expect(customers).toMatchObject([{ email: user.email }]);
  expect(checkouts).toMatchObject([
    { customer_id: customers[0]?.id, items: [{ price_id: monthly, quantity: 1 }], custom_data: { user_id: user.id } },
  ]);
  expect(answer).toEqual({ status: 'ok', customer: customers[0]?.id, environment: 'sandbox', url: checkouts[0]?.checkout.url });
});

it('Existing Paddle customer with a verified email', async () => {
  silenceLog();
  const { customers, checkouts } = paddleWith('active');

  await expect(checkout()).resolves.toMatchObject({ status: 'ok', customer });
  expect(customers).toHaveLength(1);
  expect(checkouts).toMatchObject([{ customer_id: customer }]);
});

it('Existing Paddle customer with an unverified email', async () => {
  silenceLog();
  const { customers, checkouts } = paddleWith('active');
  Object.assign(customers[0] ?? {}, { custom_data: { user_id: 'another-user' } });

  await expect(checkout({ emailVerified: false })).resolves.toEqual({ status: 'refused', reason: 'email_not_verified' });
  expect(checkouts).toEqual([]);
});

it('Retry after a failed checkout with an unverified email', async () => {
  silenceLog();
  const customers: FakeCustomer[] = [];
  const checkouts: FakeCheckout[] = [];
  fakePaddle({ customers, checkouts, failTransaction: true });
  await expect(checkout({ emailVerified: false })).resolves.toEqual({ status: 'unavailable' });

  await expect(checkout({ emailVerified: false })).resolves.toMatchObject({ status: 'ok', customer: customers[0]?.id });
  expect(customers).toHaveLength(1);
  expect(checkouts).toMatchObject([{ customer_id: customers[0]?.id }]);
});

it('Second checkout replaces the first', async () => {
  const { checkouts } = paddleWith('none');
  await checkout();

  await checkout({}, checkouts[0]?.customer_id);

  expect(checkouts.map(({ status }) => status)).toEqual(['canceled', 'ready']);
});

it('Checkout page of a local run', async () => {
  const { checkouts } = paddleWith('none');
  const local = adapter('http://localhost:5173');

  const answer = await local.billing?.checkout({ user, customer: undefined, externalProductId: monthly });

  expect(answer).toMatchObject({ url: `http://localhost:5173?_ptxn=${checkouts[0]?.id ?? ''}` });
});

it('Paddle cancel at the period end', async () => {
  const end = iso(20 * day);
  fakePaddle({ subscriptions: [subscription({ current_billing_period: { starts_at: iso(-10 * day), ends_at: end } })] });

  await expect(adapter().billing?.cancel(purchase)).resolves.toEqual({ status: 'ok' });
  await expect(adapter().readState(customer)).resolves.toMatchObject({
    purchases: [{ willRenew: false, endedAt: null, accessEndsAt: new Date(end), providerData: { status: 'active' } }],
  });
});

it('Paddle cancel of an unpaid or paused subscription', async () => {
  const unpaid = subscription({ status: 'past_due', current_billing_period: { starts_at: iso(-3 * day), ends_at: iso(27 * day) } });
  const paused = subscription({ id: 'sub_paused', status: 'paused', paused_at: iso(-day), current_billing_period: null });
  fakePaddle({ subscriptions: [unpaid, paused] });

  await expect(adapter().billing?.cancel(purchase)).resolves.toEqual({ status: 'ok' });
  await expect(adapter().billing?.cancel({ ...purchase, externalId: paused.id })).resolves.toEqual({ status: 'ok' });

  expect([unpaid, paused]).toMatchObject([
    { status: 'canceled', scheduled_change: null },
    { status: 'canceled', scheduled_change: null },
  ]);
});

const change = () => adapter().billing?.changeProduct({ ...purchase, externalProductId: yearly });

it('Paddle plan change', async () => {
  const current = subscription();
  const fetch = fakePaddle({ subscriptions: [current] });

  await expect(change()).resolves.toEqual({ status: 'ok' });
  const [sent] = fetch.mock.calls.find(([request]) => request.method === 'PATCH') ?? [];
  await expect(sent?.json()).resolves.toEqual({
    items: [{ price_id: yearly, quantity: 1 }],
    proration_billing_mode: 'prorated_immediately',
    on_payment_failure: 'prevent_change',
  });
  expect(current.items[0]?.price.id).toBe(yearly);
});

it('Paddle plan change with a declined card', async () => {
  silenceLog();
  const current = subscription();
  fakePaddle({ subscriptions: [current], changeError: 'subscription_payment_declined' });

  await expect(change()).resolves.toEqual({ status: 'refused', reason: 'payment_failed' });
  expect(current.items[0]?.price.id).toBe(monthly);
});

it('Paddle plan change close to the renewal', async () => {
  silenceLog();
  fakePaddle({ subscriptions: [subscription()], changeError: 'subscription_locked_renewal' });

  await expect(change()).resolves.toEqual({ status: 'refused', reason: 'not_possible_now' });
});

const preview = () => adapter().billing?.previewChange?.({ ...purchase, externalProductId: yearly });

// The amounts below were measured in Paddle's sandbox with a German buyer (19% tax included).
it('Paddle preview of a change', async () => {
  const current = subscription();
  const totals = { total: '7200', tax: '1149', credit: '300', credit_to_balance: '0', grand_total: '6900', grand_total_tax: '1101' };
  const fetch = fakePaddle({ subscriptions: [current], preview: previewOf(totals, '7900', iso(365 * day)) });

  await expect(preview()).resolves.toEqual({
    status: 'ok',
    preview: { currency: 'USD', payNow: 6900, tax: 1101, creditUsed: 300, newCredit: 0, renewsAt: at(365 * day), renewal: 7900 },
  });
  const [asked] = fetch.mock.calls.find(([request]) => request.url.endsWith('/preview')) ?? [];
  await change();
  const [sent] = fetch.mock.calls.findLast(([request]) => request.method === 'PATCH') ?? [];
  expect(await asked?.json()).toEqual(await sent?.json());
});

it('Paddle preview of a smaller plan', async () => {
  const totals = { total: '-300', tax: '-48', credit: '0', credit_to_balance: '300', grand_total: '0', grand_total_tax: '0' };
  fakePaddle({ subscriptions: [subscription()], preview: previewOf(totals, '700', iso(20 * day)) });

  await expect(preview()).resolves.toMatchObject({ preview: { payNow: 0, tax: 0, creditUsed: 0, newCredit: 300, renewal: 700 } });
});

it('Paddle preview without a cost', async () => {
  const totals = { total: '300', tax: '48', credit: '0', credit_to_balance: '0', grand_total: '-300', grand_total_tax: '48' };
  const whole = previewOf({ ...totals, grand_total: '300' }, '700', iso(20 * day));
  const { immediate_transaction: now, recurring_transaction_details: recurring } = whole;
  const answers = [
    previewOf(totals, '700', iso(20 * day)),
    { ...whole, next_billed_at: 'soon' },
    { immediate_transaction: now, recurring_transaction_details: recurring },
    { immediate_transaction: now, next_billed_at: whole.next_billed_at },
    { ...whole, recurring_transaction_details: { totals: { total: '700' } } },
    { ...whole, recurring_transaction_details: { totals: { total: '700', currency_code: null } } },
    { ...whole, recurring_transaction_details: { totals: { total: '700', currency_code: '' } } },
    { ...whole, immediate_transaction: {} },
    null,
  ];
  for (const answer of answers) {
    fakePaddle({ subscriptions: [subscription()], preview: answer });
    await expect(preview()).resolves.toEqual({ status: 'unavailable' });
  }
  fakePaddle({ subscriptions: [subscription()], preview: whole });
  await expect(preview()).resolves.toMatchObject({ status: 'ok' });
});

it('Paddle preview in a trial', async () => {
  const fetch = fakePaddle({ subscriptions: [subscription({ status: 'trialing' })] });

  await expect(preview()).resolves.toEqual({ status: 'refused', reason: 'not_possible_now' });
  expect(fetch.mock.calls.filter(([request]) => request.method === 'PATCH')).toEqual([]);
});

it('Paddle payment-method link', async () => {
  const fetch = fakePaddle();

  const answer = await adapter().managementLink?.({ ...purchase, fixPayment: true });

  expect(answer).toEqual({
    status: 'ok',
    url: `https://sandbox-customer-portal.paddle.com/cpl_1?action=update_subscription_payment_method&subscription_id=${purchase.externalId}`,
  });
  expect(fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([`/customers/${customer}/portal-sessions`]);
});
