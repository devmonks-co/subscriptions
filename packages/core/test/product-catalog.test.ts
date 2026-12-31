import { expect, it, vi } from 'vitest';

import { catalogSync } from '../src/catalog.js';
import { subscriptions, type NeutralPurchase, type OnAccessChange, type Provider } from '../src/index.js';
import { createStore } from '../src/store.js';
import { adminEmail, productId, products, startCore } from './support/core.js';
import { describeEachDialect } from './support/dialects.js';
import { call, signUp } from './support/http.js';
import { driveProvider, mirrorProvider } from './support/providers.js';

const day = 24 * 60 * 60 * 1000;
const fromNow = (ms: number) => new Date(Date.now() + ms);

const yearly: NeutralPurchase = {
  externalId: 'sub_1',
  environment: 'production',
  channel: 'app_store',
  externalProductId: 'prod3624ad9bf9',
  kind: 'subscription',
  periodStart: fromNow(-day),
  periodEnd: fromNow(364 * day),
  trialEndsAt: null,
  accessEndsAt: fromNow(364 * day),
  willRenew: true,
  endedAt: null,
  endReason: null,
  billingIssue: false,
  providerData: {},
};

/** A mirror provider that lists these products. */
const listing = (...listed: { externalProductId: string; storeIdentifier: string }[]) => {
  const provider = mirrorProvider();
  provider.catalog.listProducts.mockResolvedValue(listed);
  return provider;
};

describeEachDialect((context) => {
  const mappings = () => context().tables.rows('providerProduct');
  const catalogOf = (providers: readonly Provider[], onAccessChange?: OnAccessChange) =>
    catalogSync({ store: createStore(context().db), providers, products, access: { acceptSandbox: false, onAccessChange } });

  it('Catalog sync maps prod ids', async () => {
    // The App Store product and the Test Store product share the store identifier.
    const provider = listing(
      { externalProductId: 'prod3624ad9bf9', storeIdentifier: 'pro_yearly' },
      { externalProductId: 'prodtest0001', storeIdentifier: 'pro_yearly' },
    );
    const auth = await startCore(context(), { providers: [provider] });

    await auth.api.sweep();

    const mapped = { provider: 'revenuecat', account: 'project_1', productId: await productId(context(), 'pro_yearly') };
    expect(await mappings()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ...mapped, externalProductId: 'prod3624ad9bf9' }),
        expect.objectContaining({ ...mapped, externalProductId: 'prodtest0001' }),
      ]),
    );
  });

  it('Listed product with no match skipped', async () => {
    const provider = listing({ externalProductId: 'prod_archived', storeIdentifier: 'old_plan' });
    await startCore(context(), { providers: [provider] });
    const before = await mappings();
    const logger = { warn: vi.fn() };
    const sync = catalogOf([provider]);

    await sync(logger);
    await sync(logger);

    expect(await mappings()).toEqual(before);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/prod_archived.*old_plan/));
  });

  it('Unknown product id runs catalog sync', async () => {
    const provider = {
      ...listing({ externalProductId: 'prod3624ad9bf9', storeIdentifier: 'pro_yearly' }),
      readState: () => Promise.resolve({ status: 'ok' as const, purchases: [yearly] }),
    };
    const auth = await startCore(context(), { providers: [provider] });
    const member = await signUp(auth, 'member@example.com');

    await call(auth, 'POST', '/subscriptions/sync', member.cookie);

    expect(provider.catalog.listProducts).toHaveBeenCalledOnce();
    expect(await mappings()).toContainEqual(expect.objectContaining({ externalProductId: 'prod3624ad9bf9' }));
    expect((await auth.api.hasAccess({ body: { userId: member.id, entitlement: 'pro' } })).access).toBe(true);
  });

  it('Unknown product id does not sync the catalog again within the interval', async () => {
    // The user owns a product no declaration matches, such as an archived one.
    const provider = {
      ...listing({ externalProductId: 'prod_archived', storeIdentifier: 'old_plan' }),
      readState: () => Promise.resolve({ status: 'ok' as const, purchases: [{ ...yearly, externalProductId: 'prod_archived' }] }),
    };
    const auth = await startCore(context(), { providers: [provider] });
    const member = await signUp(auth, 'member@example.com');

    await Promise.all([call(auth, 'POST', '/subscriptions/sync', member.cookie), call(auth, 'POST', '/subscriptions/sync', member.cookie)]);
    await call(auth, 'POST', '/subscriptions/sync', member.cookie);

    expect(provider.catalog.listProducts).toHaveBeenCalledOnce();
  });

  it('Provider without a catalog left alone', async () => {
    const { id, account, webhook, readState } = mirrorProvider();
    const auth = await startCore(context(), { providers: [{ id, account, webhook, readState }] });
    await context().tables.insert('providerProduct', {
      provider: 'revenuecat',
      account: 'project_1',
      externalProductId: 'prod_by_hand',
      productId: await productId(context(), 'pro_monthly'),
    });
    const before = await mappings();

    await auth.api.sweep();

    expect(await mappings()).toEqual(before);
  });

  it('Catalog sync calls the hook', async () => {
    const provider = listing({ externalProductId: 'prod3624ad9bf9', storeIdentifier: 'pro_yearly:annual' });
    const onAccessChange = vi.fn<OnAccessChange>();
    await startCore(context(), { providers: [provider] });
    // A row stored before its product id was mapped.
    await context().tables.insert('purchase', { ...yearly, userId: 'user_a', provider: 'revenuecat', account: 'project_1' });

    await catalogOf([provider], onAccessChange)({ warn: vi.fn() });

    expect(onAccessChange).toHaveBeenCalledExactlyOnceWith('user_a', ['pro']);
  });

  it('Unreadable catalog leaves mappings alone', async () => {
    const provider = mirrorProvider();
    provider.catalog.listProducts.mockRejectedValue(new Error('RevenueCat unavailable'));
    const auth = await startCore(context(), { providers: [provider] });
    const before = await mappings();

    const result = await auth.api.sweep();

    expect(result).toMatchObject({ failures: 1 });
    expect(await mappings()).toEqual(before);
  });

  it('Store identifier declared twice refused', () => {
    const twice = [
      { key: 'pro_yearly', kind: 'subscription', storeIdentifiers: ['pro_yearly'], entitlements: ['pro'] },
      { key: 'pro_yearly_2', kind: 'subscription', storeIdentifiers: ['pro_yearly'], entitlements: ['pro'] },
    ] as const;

    expect(() => subscriptions({ db: context().db, products: twice })).toThrow(/store identifier pro_yearly/);
  });

  it('Price set for a provider that owns prices', async () => {
    const drive = driveProvider();
    const auth = await startCore(context(), { providers: [drive] });
    const admin = await signUp(auth, adminEmail);
    await context().tables.insert('providerProduct', {
      provider: 'nmi',
      account: 'merchant_1',
      externalProductId: 'pro_yearly_web',
      productId: await productId(context(), 'pro_yearly'),
    });
    const nmiRow = async () => (await context().tables.rows('providerProduct')).find((stored) => stored.provider === 'nmi');
    const row = await nmiRow();

    const response = await call(auth, 'POST', '/subscriptions/admin/set-price', admin.cookie, {
      id: row?.id,
      amount: 4599,
      currency: 'USD',
    });

    expect(response.status).toBe(200);
    expect(drive.pricing.setPrice).toHaveBeenCalledExactlyOnceWith('pro_yearly_web', 4599, 'USD');
    expect(await nmiRow()).toEqual({ ...row, priceCents: 4599, currency: 'USD' });
  });
});
