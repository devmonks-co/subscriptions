import { expect, it, vi } from 'vitest';

import { reportEndedByTime } from '../src/access.js';
import { subscriptions, type OnAccessChange } from '../src/index.js';
import { createStore, type Store } from '../src/store.js';
import { writePurchases, type NeutralPurchase, type WriteInput } from '../src/writer.js';
import { startBilling } from './support/billing.js';
import { startCore } from './support/core.js';
import { describeEachDialect } from './support/dialects.js';
import { call, signUp } from './support/http.js';
import { noCatalog } from './support/providers.js';

const hour = 60 * 60 * 1000;
const day = 24 * hour;
const periodStart = new Date('2026-11-01T00:00:00.000Z');
const periodEnd = new Date('2027-11-01T00:00:00.000Z');
const later = (date: Date, days: number) => new Date(date.getTime() + days * day);

const yearly: NeutralPurchase = {
  externalId: 'sub_1',
  environment: 'production',
  channel: 'app_store',
  externalProductId: 'prod_yearly',
  kind: 'subscription',
  periodStart,
  periodEnd,
  trialEndsAt: null,
  accessEndsAt: periodEnd,
  willRenew: true,
  endedAt: null,
  endReason: null,
  billingIssue: false,
  providerData: { store: 'app_store' },
};

describeEachDialect((context) => {
  const write = (purchases: NeutralPurchase[], input: Partial<WriteInput> = {}, logger = { warn: vi.fn() }) =>
    writePurchases({ store: createStore(context().db), logger, access: { acceptSandbox: false, onAccessChange: undefined }, missingGap: hour, syncCatalog: noCatalog }, {
      provider: 'revenuecat',
      account: 'project_1',
      customerId: 'user_a',
      userId: 'user_a',
      purchases,
      cause: {},
      ...input,
    });
  const rows = () => context().tables.rows('purchase');
  const lines = async () =>
    (await context().tables.rows('purchaseEvent'))
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.seq - b.seq)
      .map((line) => line.type);

  it('Declared products written', async () => {
    const { db, tables, startAuth } = context();

    await startAuth([
      subscriptions({
        db,
        products: [
          { key: 'pro_yearly', kind: 'subscription', interval: 'year', entitlements: ['pro'] },
          { key: 'admin_pro', kind: 'grant', entitlements: ['pro'] },
        ],
      }),
    ]);

    const products = await tables.rows('product');
    const keyOf = new Map(products.map((product) => [product.id, product.key]));
    expect(products.map(({ key, active }) => ({ key, active }))).toEqual(
      expect.arrayContaining([
        { key: 'pro_yearly', active: true },
        { key: 'admin_pro', active: true },
      ]),
    );
    expect(products).toHaveLength(2);
    const entitlements = (await tables.rows('productEntitlement')).map((row) => [keyOf.get(row.productId), row.entitlement]);
    expect(entitlements).toEqual(
      expect.arrayContaining([
        ['pro_yearly', 'pro'],
        ['admin_pro', 'pro'],
      ]),
    );
    expect(entitlements).toHaveLength(2);
    expect((await tables.rows('providerProduct')).map(({ provider, account, externalProductId, productId }) => [provider, account, externalProductId, keyOf.get(productId)])).toEqual([
      ['admin', 'default', 'admin_pro', 'admin_pro'],
    ]);
  });

  it('Product no longer declared', async () => {
    const { db, tables, startAuth } = context();
    const proYearly = { key: 'pro_yearly', kind: 'subscription', interval: 'year', entitlements: ['pro'] } as const;
    const adminPro = { key: 'admin_pro', kind: 'grant', entitlements: ['pro'] } as const;
    await startAuth([subscriptions({ db, products: [proYearly, adminPro] })]);
    const stored = (await tables.rows('product')).find((product) => product.key === 'pro_yearly');
    if (stored === undefined) throw new Error('pro_yearly was not written');
    await tables.insert('providerProduct', {
      provider: 'revenuecat',
      account: 'project_1',
      externalProductId: 'prod_yearly',
      productId: stored.id,
    });
    await write([yearly]);

    await startAuth([subscriptions({ db, products: [adminPro] })]);

    const product = (await tables.rows('product')).find((row) => row.key === 'pro_yearly');
    expect(product).toMatchObject({ id: stored.id, active: false });
    expect((await tables.rows('providerProduct')).find((row) => row.externalProductId === 'prod_yearly')?.productId).toBe(stored.id);
    expect((await rows()).map((row) => row.externalProductId)).toEqual(['prod_yearly']);
  });

  it('Product no longer a grant', async () => {
    const { db, tables, startAuth } = context();
    await startAuth([subscriptions({ db, products: [{ key: 'admin_pro', kind: 'grant', entitlements: ['pro'] }] })]);

    await startAuth([subscriptions({ db, products: [{ key: 'admin_pro', kind: 'one_time', entitlements: ['pro'] }] })]);

    expect(await tables.rows('providerProduct')).toEqual([]);
  });

  it('Entitlement removed from a declared product', async () => {
    const { db, tables, startAuth } = context();
    const proYearly = { key: 'pro_yearly', kind: 'subscription', interval: 'year' } as const;
    await startAuth([subscriptions({ db, products: [{ ...proYearly, entitlements: ['pro', 'signals'] }] })]);

    await startAuth([subscriptions({ db, products: [{ ...proYearly, entitlements: ['pro'] }] })]);

    expect((await tables.rows('productEntitlement')).map((row) => row.entitlement)).toEqual(['pro']);
  });

  it('New purchase creates a row', async () => {
    await write([yearly]);

    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      userId: 'user_a',
      provider: 'revenuecat',
      account: 'project_1',
      environment: 'production',
      externalId: 'sub_1',
      channel: 'app_store',
      externalProductId: 'prod_yearly',
      kind: 'subscription',
      periodStart,
      periodEnd,
      trialEndsAt: null,
      accessEndsAt: periodEnd,
      willRenew: true,
      endedAt: null,
      endReason: null,
      providerData: { store: 'app_store' },
    });
    expect(await lines()).toEqual(['started']);
  });

  it('Same state twice writes nothing', async () => {
    await write([yearly]);
    const before = await rows();

    await write([yearly]);

    expect(await rows()).toEqual(before);
    expect(await lines()).toEqual(['started']);
  });

  it('Extra provider data that JSON drops writes nothing', async () => {
    const read = { ...yearly, providerData: { status: 'active', missing: undefined, seenAt: periodStart, score: Number.NaN } };
    await write([read]);
    const before = await rows();

    await write([read]);

    expect(await rows()).toEqual(before);
    expect(await lines()).toEqual(['started']);
    await write([{ ...read, willRenew: false }]);
    expect((await rows())[0]?.willRenew).toBe(false);
  });

  it('Renewal updates the same row', async () => {
    await write([yearly]);
    const nextEnd = later(periodEnd, 365);

    await write([{ ...yearly, periodStart: periodEnd, periodEnd: nextEnd, accessEndsAt: nextEnd }]);

    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ userId: 'user_a', periodStart: periodEnd, periodEnd: nextEnd });
    expect(await lines()).toEqual(['started', 'renewed']);
  });

  it('Auto-renew turned off', async () => {
    await write([yearly]);

    await write([{ ...yearly, willRenew: false }]);

    expect((await rows())[0]).toMatchObject({ willRenew: false, accessEndsAt: periodEnd });
    expect(await lines()).toEqual(['started', 'cancelled']);
  });

  it('Ended row keeps access no later than its end', async () => {
    const cancelled = { ...yearly, willRenew: false };
    await write([cancelled]);
    const endedAt = later(periodStart, 30);

    await write([{ ...cancelled, endedAt, endReason: 'expired', accessEndsAt: periodEnd }]);

    expect((await rows())[0]?.accessEndsAt).toEqual(endedAt);
    expect(await lines()).toEqual(['started', 'expired']);
  });

  it('Ended row read again writes nothing', async () => {
    const readAt = later(periodStart, 30);
    const refunded: NeutralPurchase = {
      ...yearly,
      externalId: 'purch_1',
      externalProductId: 'prod_lifetime',
      kind: 'one_time',
      periodEnd: null,
      willRenew: false,
      accessEndsAt: readAt,
      endedAt: readAt,
      endReason: 'refund',
    };
    await write([refunded]);
    const before = await rows();
    const nextRead = later(readAt, 1);

    await write([{ ...refunded, accessEndsAt: nextRead, endedAt: nextRead }]);

    expect(await rows()).toEqual(before);
    expect(await lines()).toEqual(['started']);
  });

  it('Subscription without access read again writes nothing', async () => {
    const { tables } = context();
    await tables.insert('product', { id: 'product_pro_yearly', key: 'pro_yearly', kind: 'subscription', active: true });
    await tables.insert('productEntitlement', { productId: 'product_pro_yearly', entitlement: 'pro' });
    await tables.insert('providerProduct', { provider: 'revenuecat', account: 'project_1', externalProductId: 'prod_yearly', productId: 'product_pro_yearly' });
    await write([yearly]);
    const onAccessChange = vi.fn<OnAccessChange>();
    const access = { acceptSandbox: false, onAccessChange };
    const store = createStore(context().db);
    const logger = { warn: vi.fn() };
    const withoutAccess = (at: Date) =>
      writePurchases(
        { store, logger, access, missingGap: hour, syncCatalog: noCatalog },
        { provider: 'revenuecat', account: 'project_1', customerId: 'user_a', userId: 'user_a', cause: {}, purchases: [{ ...yearly, endedAt: at, accessEndsAt: at }] },
      );
    // RevenueCat ends a subscription without access at the read's time, with no reason.
    await withoutAccess(new Date(Date.now() - 2000));
    const before = await rows();

    await withoutAccess(new Date(Date.now() - 1000));
    await reportEndedByTime(store, access, logger, new Date(Date.now() - 30 * day));

    expect(await rows()).toEqual(before);
    expect(await lines()).toEqual(['started', 'expired']);
    expect(onAccessChange).toHaveBeenCalledExactlyOnceWith('user_a', []);
  });

  it('Ended row keeps its end reason', async () => {
    const endedAt = later(periodStart, 30);
    await write([yearly]);
    await write([{ ...yearly, endedAt, endReason: 'refund', accessEndsAt: endedAt }]);
    const before = await rows();
    const nextRead = later(endedAt, 1);

    await write([{ ...yearly, endedAt: nextRead, endReason: 'expired', accessEndsAt: nextRead }]);

    expect(await rows()).toEqual(before);
    expect(before[0]?.endReason).toBe('refund');
    expect(await lines()).toEqual(['started', 'refunded']);
  });

  it('Plan change writes its line', async () => {
    await write([yearly]);

    await write([{ ...yearly, externalProductId: 'prod_monthly' }]);

    expect((await rows())[0]?.externalProductId).toBe('prod_monthly');
    expect(await lines()).toEqual(['started', 'plan_changed']);
  });

  it('Ended row given access again is restored', async () => {
    const endedAt = later(periodStart, 30);
    await write([yearly]);
    await write([{ ...yearly, endedAt, endReason: 'expired', accessEndsAt: endedAt }]);
    const nextEnd = later(periodEnd, 365);

    await write([{ ...yearly, periodEnd: nextEnd, accessEndsAt: nextEnd }]);

    expect((await rows())[0]).toMatchObject({ endedAt: null, endReason: null, accessEndsAt: nextEnd });
    expect(await lines()).toEqual(['started', 'expired', 'restored', 'renewed']);
  });

  it('Grace start writes its line', async () => {
    await write([yearly]);
    const graceEnd = later(periodEnd, 3);

    await write([{ ...yearly, billingIssue: true, accessEndsAt: graceEnd }]);

    expect((await rows())[0]).toMatchObject({ billingIssue: true, accessEndsAt: graceEnd });
    expect(await lines()).toEqual(['started', 'grace_started']);
  });

  it('Grace after a renewal margin', async () => {
    await write([{ ...yearly, accessEndsAt: later(periodEnd, 1) }]);

    await write([{ ...yearly, billingIssue: true, accessEndsAt: later(periodEnd, 14) }]);

    expect(await lines()).toEqual(['started', 'grace_started']);
  });

  /** `pro_yearly`, sold as `price_yearly` at the web provider and `prod_yearly` at the stores. */
  const sellPro = async () => {
    const { tables, startAuth, db } = context();
    await startAuth([subscriptions({ db, products: [{ key: 'pro_yearly', kind: 'subscription', interval: 'year', entitlements: ['pro'] }] })]);
    const [product] = await tables.rows('product');
    for (const [provider, externalProductId] of [['fake', 'price_yearly'], ['revenuecat', 'prod_yearly']] as const) {
      await tables.insert('providerProduct', { provider, account: 'project_1', externalProductId, productId: product?.id ?? '' });
    }
  };

  /** A renewing web row of `pro`, then an `app_store` subscription of `pro` in the given environment. */
  const payTwice = async (environment: NeutralPurchase['environment']) => {
    await sellPro();
    const logger = { warn: vi.fn() };
    await write([{ ...yearly, externalId: 'sub_web', channel: 'web', externalProductId: 'price_yearly' }], { provider: 'fake' }, logger);
    const second = { ...yearly, environment };
    await write([second], {}, logger);
    await write([{ ...second, providerData: { read: 2 } }], {}, logger);
    return logger;
  };

  it('Paid in two places', async () => {
    const logger = await payTwice('production');

    const stored = await rows();
    expect(stored.map((row) => row.externalId).toSorted()).toEqual(['sub_1', 'sub_web']);
    expect(await createStore(context().db).entitlementsOf('user_a', new Date(), false)).toEqual(['pro']);
    const idOf = (externalId: string) => stored.find((row) => row.externalId === externalId)?.id ?? '';
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(new RegExp(`user_a.*${idOf('sub_web')}.*${idOf('sub_1')}`)));
  });

  it('Replaced purchase listed after its successor', async () => {
    await sellPro();
    const logger = { warn: vi.fn() };
    await write([yearly], {}, logger);

    await write([{ ...yearly, externalId: 'sub_2' }, { ...yearly, willRenew: false }], {}, logger);

    expect(await rows()).toHaveLength(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('Sandbox purchase raises no warning', async () => {
    const logger = await payTwice('sandbox');

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('Earlier end from the provider is taken', async () => {
    const cancelled = { ...yearly, willRenew: false };
    const endedAt = later(periodStart, 30);
    await write([{ ...cancelled, endedAt, endReason: 'expired', accessEndsAt: endedAt }]);
    const earlierEnd = later(periodStart, 20);

    await write([{ ...cancelled, endedAt: earlierEnd, endReason: 'expired', accessEndsAt: earlierEnd }]);

    expect((await rows())[0]).toMatchObject({ endedAt: earlierEnd, accessEndsAt: earlierEnd });
  });

  it('Several changes in one write keep their order', async () => {
    await write([yearly]);
    const nextEnd = later(periodEnd, 365);

    await write([{ ...yearly, periodStart: periodEnd, periodEnd: nextEnd, accessEndsAt: nextEnd, willRenew: false }], {
      cause: { reason: 'renewal' },
    });

    const added = (await context().tables.rows('purchaseEvent'))
      .filter((line) => line.reason === 'renewal')
      .map(({ type, seq }) => ({ type, seq }))
      .toSorted((a, b) => a.seq - b.seq);
    expect(added).toEqual([
      { type: 'renewed', seq: 0 },
      { type: 'cancelled', seq: 1 },
    ]);
  });

  it('Two writes of one purchase at once', async () => {
    await write([yearly]);
    const store = createStore(context().db);
    let hasRead: (value: unknown) => void = () => undefined;
    let release: (value: unknown) => void = () => undefined;
    const read = new Promise((resolve) => (hasRead = resolve));
    const held = new Promise((resolve) => (release = resolve));
    let first = true;
    const holding: Store = {
      ...store,
      findPurchase: async (key) => {
        const row = await store.findPurchase(key);
        if (first) {
          first = false;
          hasRead(undefined);
          await held;
        }
        return row;
      },
    };
    const nextEnd = later(periodEnd, 365);
    const renewing = writePurchases({ store: holding, logger: { warn: vi.fn() }, access: { acceptSandbox: false, onAccessChange: undefined }, missingGap: hour, syncCatalog: noCatalog }, {
      provider: 'revenuecat',
      account: 'project_1',
      customerId: 'user_a',
      userId: 'user_a',
      purchases: [{ ...yearly, periodStart: periodEnd, periodEnd: nextEnd, accessEndsAt: nextEnd }],
      cause: { reason: 'renewal' },
    });
    await read;

    await write([{ ...yearly, willRenew: false }]);
    release(undefined);
    await renewing;

    const all = await context().tables.rows('purchaseEvent');
    expect(all.map((line) => line.type).toSorted()).toEqual(['cancelled', 'renewed', 'started', 'uncancelled']);
    expect(all.filter((line) => line.reason === 'renewal').toSorted((a, b) => a.seq - b.seq).map((line) => line.type)).toEqual([
      'renewed',
      'uncancelled',
    ]);
    expect((await rows())[0]).toMatchObject({ periodEnd: nextEnd, willRenew: true });
  });

  it('Unmapped product mapped later', async () => {
    const { tables } = context();
    const logger = { warn: vi.fn() };
    await write([yearly], {}, logger);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/revenuecat.*project_1.*prod_yearly/));
    const entitlements = () => createStore(context().db).entitlementsOf('user_a', new Date(), false);
    expect(await entitlements()).toEqual([]);
    await tables.insert('product', { id: 'product_pro_yearly', key: 'pro_yearly', kind: 'subscription', active: true });
    await tables.insert('productEntitlement', { productId: 'product_pro_yearly', entitlement: 'pro' });

    await tables.insert('providerProduct', {
      provider: 'revenuecat',
      account: 'project_1',
      externalProductId: 'prod_yearly',
      productId: 'product_pro_yearly',
    });

    expect(await entitlements()).toEqual(['pro']);
    await write([yearly]);
    expect(await lines()).toEqual(['started']);
  });

  it('Kind differs from the product', async () => {
    const { tables } = context();
    await tables.insert('product', { id: 'product_pro_lifetime', key: 'pro_lifetime', kind: 'one_time', active: true });
    await tables.insert('providerProduct', {
      provider: 'revenuecat',
      account: 'project_1',
      externalProductId: 'prod_yearly',
      productId: 'product_pro_lifetime',
    });
    const logger = { warn: vi.fn() };

    await write([yearly], {}, logger);

    expect((await rows())[0]?.kind).toBe('subscription');
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/sub_1.*revenuecat.*project_1.*subscription.*one_time/));
  });

  it('Transfer to another customer', async () => {
    await write([yearly], { customerId: 'user_a', userId: 'user_a' });

    await write([yearly], { customerId: 'user_b', userId: 'user_b' });

    const stored = await rows();
    expect(stored.map((row) => row.userId)).toEqual(['user_b']);
    expect(stored.filter((row) => row.userId === 'user_a')).toEqual([]);
    expect(await lines()).toEqual(['started', 'transferred']);
  });

  it("Deleted user's purchase data removed", async () => {
    const { tables, startAuth, db } = context();
    const auth = await startAuth([subscriptions({ db, products: [] })]);
    const { adapter, internalAdapter } = await auth.$context;
    for (const id of ['user_a', 'user_b']) {
      const at = new Date();
      await adapter.create({ model: 'user', data: { id, email: `${id}@example.com`, name: id, emailVerified: false, createdAt: at, updatedAt: at }, forceAllowId: true });
    }
    await write([yearly, { ...yearly, externalId: 'sub_moved' }]);
    await write([{ ...yearly, externalId: 'sub_moved' }], { customerId: 'user_b', userId: 'user_b' });
    await tables.insert('purchase', {
      id: 'grant_1',
      userId: 'user_a',
      provider: 'admin',
      account: 'default',
      environment: 'production',
      externalId: 'grant_1',
      channel: 'admin',
      externalProductId: 'admin_pro',
      kind: 'grant',
      willRenew: false,
      providerData: {},
    });
    await tables.insert('purchaseEvent', { purchaseId: 'grant_1', userId: 'user_a', type: 'granted', state: {}, occurredAt: new Date(), seq: 0 });

    await internalAdapter.deleteUser('user_a');

    expect((await rows()).map(({ externalId, userId }) => [externalId, userId])).toEqual([['sub_moved', 'user_b']]);
    expect((await tables.rows('billingCustomer')).map((link) => link.userId)).toEqual(['user_b']);
    expect((await tables.rows('purchaseEvent')).map(({ type, userId }) => [type, userId])).toEqual([['transferred', 'user_b']]);
  });

  it('Grace end kept by a later read', async () => {
    const graceEnd = later(periodEnd, 3);
    await write([{ ...yearly, billingIssue: true, accessEndsAt: graceEnd }]);

    await write([{ ...yearly, billingIssue: true, accessEndsAt: periodEnd }]);

    expect((await rows())[0]?.accessEndsAt).toEqual(graceEnd);
  });

  it('Grace end dropped when the billing issue is over', async () => {
    await write([{ ...yearly, billingIssue: true, accessEndsAt: later(periodEnd, 3) }]);

    await write([{ ...yearly, billingIssue: false, accessEndsAt: periodEnd }]);

    expect((await rows())[0]?.accessEndsAt).toEqual(periodEnd);
  });

  it('Customer linked before payment', async () => {
    const { member, start } = await startBilling(context());

    const response = await start();

    expect(response.status).toBe(200);
    expect(await context().tables.rows('billingCustomer')).toEqual([
      expect.objectContaining({ provider: 'fake', account: 'project_1', externalCustomerId: `cus_${member.id}`, userId: member.id }),
    ]);
    expect(await context().tables.rows('purchase')).toEqual([]);
  });

  it('Customer of another user refused', async () => {
    const { auth, member, start, checkout } = await startBilling(context());
    await start();
    const other = await signUp(auth, 'other@example.com');
    checkout.mockResolvedValue({ status: 'ok', customer: `cus_${member.id}`, environment: 'production', url: 'https://pay.example.com/2' });

    const response = await start(other.cookie);

    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ type: 'customer_of_another_user' });
    expect(body).not.toHaveProperty('url');
    expect((await context().tables.rows('billingCustomer')).map((link) => link.userId)).toEqual([member.id]);
  });
  it('Unchanged declarations write nothing', async () => {
    await startCore(context());
    const { db } = context();
    // D1 writes the product list as one batch, the others in a transaction.
    const written = vi.spyOn(db as unknown as Record<string, () => unknown>, 'batch' in db ? 'batch' : 'transaction');

    await startCore(context());

    expect(written).not.toHaveBeenCalled();
  });

  it('Missing product table leaves sign-in working', async () => {
    await context().run('drop table product');
    const auth = await startCore(context());
    const member = await signUp(auth, 'member@example.com');

    const signedIn = await call(auth, 'POST', '/sign-in/email', '', { email: 'member@example.com', password: 'a-password-for-tests' });
    const session = await call(auth, 'GET', '/get-session', member.cookie);

    expect(signedIn.status).toBe(200);
    expect(await session.json()).toMatchObject({ user: { id: member.id } });
    expect((await call(auth, 'POST', '/subscriptions/sync', member.cookie)).status).toBe(500);
    await expect(auth.api.sweep()).rejects.toThrow();
  });

  it('Failed product write tried again', async () => {
    await context().run('alter table product rename to product_away');
    const auth = await startCore(context());
    const member = await signUp(auth, 'member@example.com');
    await context().run('alter table product_away rename to product');
    expect(await context().tables.rows('product')).toEqual([]);

    const response = await call(auth, 'POST', '/subscriptions/sync', member.cookie);

    expect(response.status).toBe(200);
    expect(await context().tables.rows('product')).not.toEqual([]);
  });

  /** A member whose web subscription a sync reads as `listed` says. */
  const subscriber = async () => {
    const billing = await startBilling(context());
    const { auth, member, readState } = billing;
    const sync = async (listed: Partial<NeutralPurchase>) => {
      readState.mockResolvedValue({ status: 'ok', purchases: [{ ...yearly, channel: 'web', externalProductId: 'price_yearly', ...listed }] });
      await call(auth, 'POST', '/subscriptions/sync', member.cookie);
    };
    const purchases = async () => {
      const response = await call(auth, 'GET', '/subscriptions/purchases', member.cookie);
      return ((await response.json()) as { purchases: { price: unknown }[] }).purchases;
    };
    return { ...billing, sync, purchases };
  };

  it("Subscriber's price on the purchase row", async () => {
    const { sync, purchases } = await subscriber();

    await sync({ price: { amount: 900, currency: 'USD' } });

    expect(await purchases()).toEqual([expect.objectContaining({ price: { amount: 900, currency: 'USD' } })]);
  });

  it('Price kept when a read has none', async () => {
    const { sync, purchases } = await subscriber();
    await sync({ price: { amount: 900, currency: 'USD' } });

    await sync({ willRenew: false });

    expect(await purchases()).toEqual([expect.objectContaining({ willRenew: false, price: { amount: 900, currency: 'USD' } })]);
  });

  it('Price dropped when the product changes without one', async () => {
    const { sync, purchases } = await subscriber();
    await sync({ price: { amount: 900, currency: 'USD' } });

    await sync({ externalProductId: 'price_other' });

    expect(await purchases()).toEqual([expect.objectContaining({ price: null })]);
  });

  it('Sync count deleted with the user', async () => {
    const { auth, member, sync } = await subscriber();
    await sync({});
    expect(await context().tables.rows('syncLimit')).toEqual([expect.objectContaining({ userId: member.id })]);

    await auth.api.deleteUserData({ body: { userId: member.id } });

    expect(await context().tables.rows('syncLimit')).toEqual([]);
  });
});
