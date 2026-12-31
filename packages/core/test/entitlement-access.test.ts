import { expect, it, vi } from 'vitest';

import { subscriptions, type OnAccessChange, type Provider } from '../src/index.js';
import { createStore, type Store } from '../src/store.js';
import { writePurchases, type NeutralPurchase } from '../src/writer.js';
import { adminEmail, productId, startCore } from './support/core.js';
import { describeEachDialect } from './support/dialects.js';
import { call, signUp } from './support/http.js';
import { driveProvider, mirrorProvider, noCatalog } from './support/providers.js';

const day = 24 * 60 * 60 * 1000;
const fromNow = (ms: number) => new Date(Date.now() + ms);

const yearly: NeutralPurchase = {
  externalId: 'sub_1',
  environment: 'production',
  channel: 'app_store',
  externalProductId: 'prod_yearly',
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

describeEachDialect((context) => {
  type Auth = Awaited<ReturnType<typeof startCore>>;

  const hasAccess = async (auth: Auth, userId: string) =>
    (await auth.api.hasAccess({ body: { userId, entitlement: 'pro' } })).access;

  /** A stored purchase row whose provider's product id is the product's key, mapped to that product. */
  const insertPurchase = async (row: { userId: string; product: Parameters<typeof productId>[1]; externalId: string; accessEndsAt: Date | null } & Partial<{ kind: 'subscription' | 'one_time'; provider: string; account: string; channel: NeutralPurchase['channel']; willRenew: boolean; billingIssue: boolean }>) => {
    const { product, ...rest } = row;
    const mapping = { provider: rest.provider ?? 'revenuecat', account: rest.account ?? 'project_1', externalProductId: product };
    const mapped = (await context().tables.rows('providerProduct')).some(
      (stored) => stored.provider === mapping.provider && stored.account === mapping.account && stored.externalProductId === product,
    );
    if (!mapped) await context().tables.insert('providerProduct', { ...mapping, productId: await productId(context(), product) });
    await context().tables.insert('purchase', {
      provider: 'revenuecat',
      account: 'project_1',
      environment: 'production',
      channel: 'app_store',
      externalProductId: product,
      kind: 'subscription',
      willRenew: true,
      providerData: {},
      ...rest,
    });
  };

  const mapYearly = async () => {
    await context().tables.insert('providerProduct', {
      provider: 'revenuecat',
      account: 'project_1',
      externalProductId: 'prod_yearly',
      productId: await productId(context(), 'pro_yearly'),
    });
  };

  const write = (purchases: NeutralPurchase[], options: { onAccessChange?: OnAccessChange; warn?: (message: string) => void; store?: Store } = {}) =>
    writePurchases(
      {
        store: options.store ?? createStore(context().db),
        logger: { warn: options.warn ?? vi.fn() },
        access: { acceptSandbox: false, onAccessChange: options.onAccessChange },
        missingGap: day / 24,
        syncCatalog: noCatalog,
      },
      { provider: 'revenuecat', account: 'project_1', customerId: 'user_a', userId: 'user_a', purchases, cause: {} },
    );

  const providerProductRow = async (provider: string, account: string, externalProductId: string) => {
    await context().tables.insert('providerProduct', {
      provider,
      account,
      externalProductId,
      productId: await productId(context(), 'pro_yearly'),
    });
    const row = (await context().tables.rows('providerProduct')).find((stored) => stored.externalProductId === externalProductId);
    if (row === undefined) throw new Error('no provider_product row');
    return row;
  };

  it('Purchase gives access', async () => {
    const auth = await startCore(context());
    await insertPurchase({ userId: 'user_a', product: 'pro_yearly', externalId: 'sub_1', accessEndsAt: fromNow(day) });

    expect(await hasAccess(auth, 'user_a')).toBe(true);
    expect(await auth.api.listEntitlements({ body: { userId: 'user_a' } })).toEqual({ entitlements: ['pro'] });
  });

  it('Expiry ends access', async () => {
    const auth = await startCore(context());
    await insertPurchase({ userId: 'user_a', product: 'pro_yearly', externalId: 'sub_1', accessEndsAt: fromNow(-1000) });

    expect(await hasAccess(auth, 'user_a')).toBe(false);
  });

  it('Refund ends access', async () => {
    const auth = await startCore(context());
    await mapYearly();
    await write([yearly]);

    await write([{ ...yearly, endedAt: new Date(), endReason: 'refund' }]);

    expect(await hasAccess(auth, 'user_a')).toBe(false);
  });

  it('One-time lifetime purchase', async () => {
    const auth = await startCore(context());
    await insertPurchase({ userId: 'user_a', product: 'pro_lifetime', kind: 'one_time', externalId: 'lifetime_1', accessEndsAt: null });

    expect(await hasAccess(auth, 'user_a')).toBe(true);
  });

  it('Unmapped product gives no access and logs', async () => {
    const auth = await startCore(context());
    const warn = vi.fn();

    await write([yearly], { warn });

    expect((await context().tables.rows('purchase')).map((row) => row.externalProductId)).toEqual(['prod_yearly']);
    expect((await context().tables.rows('providerProduct')).map((row) => row.externalProductId)).not.toContain('prod_yearly');
    expect(await hasAccess(auth, 'user_a')).toBe(false);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/revenuecat.*project_1.*prod_yearly/));
  });

  it('Entitlement from one of several products', async () => {
    const auth = await startCore(context());
    await insertPurchase({ userId: 'user_a', product: 'pro_yearly', externalId: 'sub_old', accessEndsAt: fromNow(-day) });
    await insertPurchase({ userId: 'user_a', product: 'pro_monthly', externalId: 'sub_new', accessEndsAt: fromNow(day) });

    expect(await hasAccess(auth, 'user_a')).toBe(true);
  });

  it('Admin grant', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);
    const member = await signUp(auth, 'member@example.com');

    const response = await call(auth, 'POST', '/subscriptions/admin/grant', admin.cookie, {
      userId: member.id,
      product: 'admin_pro',
      reason: 'Partner',
    });

    expect(response.status).toBe(200);
    const [row] = await context().tables.rows('purchase');
    expect(row).toMatchObject({
      userId: member.id,
      kind: 'grant',
      provider: 'admin',
      channel: 'admin',
      externalProductId: 'admin_pro',
      account: 'default',
      environment: 'production',
      accessEndsAt: null,
      endedAt: null,
    });
    expect(row?.externalId).toBe(row?.id);
    expect((await context().tables.rows('purchaseEvent')).map(({ type, actorId, reason }) => ({ type, actorId, reason }))).toEqual([
      { type: 'granted', actorId: admin.id, reason: 'Partner' },
    ]);
    expect(await hasAccess(auth, member.id)).toBe(true);
  });

  it('Admin removes a grant', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);
    const member = await signUp(auth, 'member@example.com');
    await call(auth, 'POST', '/subscriptions/admin/grant', admin.cookie, { userId: member.id, product: 'admin_pro', reason: 'Partner' });
    const [granted] = await context().tables.rows('purchase');
    const before = Date.now();

    const response = await call(auth, 'POST', '/subscriptions/admin/remove-grant', admin.cookie, { purchaseId: granted?.id, reason: 'Left the program' });

    expect(response.status).toBe(200);
    const [row] = await context().tables.rows('purchase');
    expect(row?.accessEndsAt?.getTime()).toBeGreaterThanOrEqual(before);
    expect(row?.accessEndsAt?.getTime()).toBeLessThanOrEqual(Date.now());
    expect(row?.endedAt).toEqual(row?.accessEndsAt);
    expect(row?.endReason).toBe('admin');
    const lines = (await context().tables.rows('purchaseEvent')).filter((line) => line.type === 'revoked');
    expect(lines.map(({ actorId, reason }) => ({ actorId, reason }))).toEqual([{ actorId: admin.id, reason: 'Left the program' }]);
    expect(await hasAccess(auth, member.id)).toBe(false);
  });

  it('Removal racing an extension changes nothing', async () => {
    // The removal's write runs in the next transaction (D1: the next batch); an extension lands just before it.
    let extend: (() => Promise<unknown>) | undefined;
    const db = context().db;
    const racing = new Proxy(db, {
      get: (target, key, receiver) => {
        const run = extend;
        if ((key !== 'transaction' && key !== 'batch') || run === undefined) return Reflect.get(target, key, receiver) as unknown;
        extend = undefined;
        const transaction = Reflect.get(target, key) as (...args: unknown[]) => unknown;
        return (...args: unknown[]) => run().then(() => Reflect.apply(transaction, target, args));
      },
    });
    const auth = await context().startAuth([
      subscriptions({
        db: racing,
        products: [{ key: 'admin_pro', kind: 'grant', entitlements: ['pro'] }],
        canManage: (user) => user.email === adminEmail,
      }),
    ]);
    const admin = await signUp(auth, adminEmail);
    const member = await signUp(auth, 'member@example.com');
    const grant = (body: object = {}) => call(auth, 'POST', '/subscriptions/admin/grant', admin.cookie, { userId: member.id, product: 'admin_pro', reason: 'Partner', ...body });
    await grant();
    const [granted] = await context().tables.rows('purchase');
    const endsAt = fromNow(30 * day);
    endsAt.setMilliseconds(0);
    extend = () => grant({ endsAt: endsAt.toISOString() });

    const response = await call(auth, 'POST', '/subscriptions/admin/remove-grant', admin.cookie, { purchaseId: granted?.id, reason: 'Ended' });

    expect(response.status).toBe(409);
    expect(((await response.json()) as { message: string }).message).toBe('The grant changed, read it again.');
    expect(await context().tables.rows('purchase')).toEqual([expect.objectContaining({ endedAt: null, accessEndsAt: endsAt })]);
    expect((await context().tables.rows('purchaseEvent')).map((line) => line.type)).toEqual(['granted', 'granted']);
  });

  it('Expired grant removed before the sweep is reported', async () => {
    const onAccessChange = vi.fn<OnAccessChange>();
    const auth = await startCore(context(), { hooks: { onAccessChange } });
    const admin = await signUp(auth, adminEmail);
    const member = await signUp(auth, 'member@example.com');
    const expiredAt = fromNow(-day / 24);
    await context().tables.insert('purchase', {
      id: 'grant_1',
      userId: member.id,
      provider: 'admin',
      account: 'default',
      environment: 'production',
      externalId: 'grant_1',
      channel: 'admin',
      externalProductId: 'admin_pro',
      kind: 'grant',
      accessEndsAt: expiredAt,
      willRenew: false,
      providerData: {},
    });

    const response = await call(auth, 'POST', '/subscriptions/admin/remove-grant', admin.cookie, { purchaseId: 'grant_1', reason: 'Ended' });
    await auth.api.sweep();

    expect(response.status).toBe(200);
    expect((await context().tables.rows('purchase'))[0]?.accessEndsAt).toEqual(expiredAt);
    expect(onAccessChange).toHaveBeenCalledExactlyOnceWith(member.id, []);
  });

  it('Grant again extends the live grant', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);
    const member = await signUp(auth, 'member@example.com');
    const endsAt = fromNow(30 * day);
    endsAt.setMilliseconds(0);
    const grant = (body: object) => call(auth, 'POST', '/subscriptions/admin/grant', admin.cookie, { userId: member.id, product: 'admin_pro', reason: 'Partner', ...body });
    const first = await grant({ reason: 'Partner' });

    const second = await grant({ endsAt: endsAt.toISOString(), reason: 'Extended' });

    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(await first.json());
    const stored = await context().tables.rows('purchase');
    expect(stored).toHaveLength(1);
    expect(stored[0]?.accessEndsAt).toEqual(endsAt);
    expect((await context().tables.rows('purchaseEvent')).map(({ type, actorId, reason }) => ({ type, actorId, reason })).toSorted((a, b) => (a.reason ?? '').localeCompare(b.reason ?? ''))).toEqual([
      { type: 'granted', actorId: admin.id, reason: 'Extended' },
      { type: 'granted', actorId: admin.id, reason: 'Partner' },
    ]);
  });

  it('Grant with an end that has passed refused', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);
    const member = await signUp(auth, 'member@example.com');

    const response = await call(auth, 'POST', '/subscriptions/admin/grant', admin.cookie, {
      userId: member.id,
      product: 'admin_pro',
      endsAt: fromNow(-day).toISOString(),
      reason: 'Partner',
    });

    expect(response.status).toBe(400);
    expect(await context().tables.rows('purchase')).toEqual([]);
    expect(await context().tables.rows('purchaseEvent')).toEqual([]);
  });

  it('Grant refused while the user pays', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);
    const member = await signUp(auth, 'member@example.com');
    await insertPurchase({ userId: member.id, product: 'pro_yearly', externalId: 'sub_1', accessEndsAt: fromNow(day) });

    const response = await call(auth, 'POST', '/subscriptions/admin/grant', admin.cookie, { userId: member.id, product: 'admin_pro', reason: 'Partner' });

    expect(response.status).toBe(409);
    expect(((await response.json()) as { message: string }).message).toContain('App Store');
    expect(await context().tables.rows('purchase')).toHaveLength(1);
    expect(await context().tables.rows('purchaseEvent')).toEqual([]);
  });

  it('Grant for an unknown user refused', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);

    const response = await call(auth, 'POST', '/subscriptions/admin/grant', admin.cookie, { userId: 'nobody', product: 'admin_pro', reason: 'Partner' });

    expect(response.status).toBe(404);
    expect(await context().tables.rows('purchase')).toEqual([]);
    expect(await context().tables.rows('purchaseEvent')).toEqual([]);
  });

  it('Grant refused for a non-admin', async () => {
    const auth = await startCore(context());
    const member = await signUp(auth, 'member@example.com');

    const response = await call(auth, 'POST', '/subscriptions/admin/grant', member.cookie, {
      userId: member.id,
      product: 'admin_pro',
      reason: 'Partner',
    });

    expect(response.status).toBe(403);
    expect(await context().tables.rows('purchase')).toEqual([]);
    expect(await context().tables.rows('purchaseEvent')).toEqual([]);
  });

  it('Grant without a reason refused', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);
    const member = await signUp(auth, 'member@example.com');

    const answers = [
      await call(auth, 'POST', '/subscriptions/admin/grant', admin.cookie, { userId: member.id, product: 'admin_pro' }),
      await call(auth, 'POST', '/subscriptions/admin/grant', admin.cookie, { userId: member.id, product: 'admin_pro', reason: ' ' }),
    ];

    expect(answers.map((answer) => answer.status)).toEqual([400, 400]);
    expect(await context().tables.rows('purchase')).toEqual([]);
    expect(await context().tables.rows('purchaseEvent')).toEqual([]);
  });

  it('Removal without a reason refused', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);
    const member = await signUp(auth, 'member@example.com');
    await call(auth, 'POST', '/subscriptions/admin/grant', admin.cookie, { userId: member.id, product: 'admin_pro', reason: 'Partner' });
    const [granted] = await context().tables.rows('purchase');

    const response = await call(auth, 'POST', '/subscriptions/admin/remove-grant', admin.cookie, { purchaseId: granted?.id });

    expect(response.status).toBe(400);
    expect((await context().tables.rows('purchase'))[0]?.endedAt).toBeNull();
    expect((await context().tables.rows('purchaseEvent')).map((line) => line.type)).toEqual(['granted']);
  });

  it('Grant from the server', async () => {
    const auth = await startCore(context());
    const member = await signUp(auth, 'member@example.com');

    const answer = await auth.api.grantFromServer({
      body: { userId: member.id, product: 'admin_pro', reason: 'Command line', actorId: 'cli-operator' },
    });

    expect((await context().tables.rows('purchase')).map(({ id, kind }) => ({ id, kind }))).toEqual([{ id: answer.id, kind: 'grant' }]);
    expect((await context().tables.rows('purchaseEvent')).map(({ type, actorId, reason }) => ({ type, actorId, reason }))).toEqual([
      { type: 'granted', actorId: 'cli-operator', reason: 'Command line' },
    ]);
    expect(await hasAccess(auth, member.id)).toBe(true);
  });

  it('Grant removed from the server', async () => {
    const auth = await startCore(context());
    const member = await signUp(auth, 'member@example.com');
    const { id } = await auth.api.grantFromServer({
      body: { userId: member.id, product: 'admin_pro', reason: 'Command line', actorId: 'cli-operator' },
    });

    await auth.api.removeGrantFromServer({ body: { purchaseId: id, reason: 'Command line', actorId: 'cli-operator' } });

    expect((await context().tables.rows('purchase'))[0]?.endReason).toBe('admin');
    const revoked = (await context().tables.rows('purchaseEvent')).filter((line) => line.type === 'revoked');
    expect(revoked.map(({ actorId, reason }) => ({ actorId, reason }))).toEqual([{ actorId: 'cli-operator', reason: 'Command line' }]);
    expect(await hasAccess(auth, member.id)).toBe(false);
  });

  const readerEmail = 'reader@example.com';
  const startWithReader = () => startCore(context(), { canRead: (user) => user.email === readerEmail });
  /** An admin purchase row; `history` only on one user's rows. */
  interface AdminRow {
    id: string;
    userId: string;
    kind: string;
    can: { removeGrant: boolean };
    history?: { type: string }[];
  }
  interface PurchasesAnswer {
    purchases: AdminRow[];
    total: number;
  }
  interface LinesAnswer {
    lines: { type: string; userId: string; purchase: { id: string; provider: string } }[];
    total: number;
  }
  interface UserPurchasesAnswer {
    entitlements: string[];
  }
  /** A GET as the given user; the body is read as the route's answer. */
  const getJson = async (auth: Auth, path: string, cookie: string) => {
    const response = await call(auth, 'GET', path, cookie);
    return { status: response.status, body: (await response.json()) as PurchasesAnswer & LinesAnswer & UserPurchasesAnswer };
  };
  const grantRow = (id: string, userId: string, createdAt?: Date) =>
    context().tables.insert('purchase', {
      id,
      userId,
      provider: 'admin',
      account: 'default',
      environment: 'production',
      externalId: id,
      channel: 'admin',
      externalProductId: 'admin_pro',
      kind: 'grant',
      willRenew: false,
      providerData: {},
      ...(createdAt === undefined ? {} : { createdAt }),
    });

  it('Admin lists purchases with filters', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);
    await insertPurchase({ userId: 'user_a', product: 'pro_yearly', externalId: 'sub_live', accessEndsAt: fromNow(day) });
    await context().tables.insert('purchase', {
      userId: 'user_b',
      provider: 'revenuecat',
      account: 'project_1',
      environment: 'production',
      externalId: 'sub_ended',
      channel: 'app_store',
      externalProductId: 'pro_yearly',
      kind: 'subscription',
      willRenew: false,
      accessEndsAt: fromNow(-day),
      endedAt: fromNow(-day),
      endReason: 'cancelled',
      providerData: {},
    });
    await grantRow('grant_1', 'user_a');

    const { status, body } = await getJson(auth, '/subscriptions/admin/purchases?channel=app_store&live=true', admin.cookie);

    expect(status).toBe(200);
    expect(body.purchases.map(({ userId, can }) => ({ userId, can }))).toEqual([{ userId: 'user_a', can: { removeGrant: false } }]);
    expect(body.total).toBe(1);
  });

  it('Admin pages through purchases', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);
    for (const [index, id] of ['grant_old', 'grant_middle', 'grant_new'].entries()) await grantRow(id, `user_${String(index)}`, fromNow(index * 1000));

    const first = await getJson(auth, '/subscriptions/admin/purchases?limit=2', admin.cookie);
    const second = await getJson(auth, '/subscriptions/admin/purchases?limit=2&offset=2', admin.cookie);

    expect(first.body.purchases.map((row) => row.id)).toEqual(['grant_new', 'grant_middle']);
    expect(second.body.purchases.map((row) => row.id)).toEqual(['grant_old']);
    expect([first.body.total, second.body.total]).toEqual([3, 3]);
  });

  it("Admin reads a user's purchases with their history", async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);
    const member = await signUp(auth, 'member@example.com');
    await mapYearly();
    const writeForMember = (purchase: NeutralPurchase) =>
      writePurchases(
        { store: createStore(context().db), logger: { warn: vi.fn() }, access: { acceptSandbox: false, onAccessChange: undefined }, missingGap: day, syncCatalog: noCatalog },
        { provider: 'revenuecat', account: 'project_1', customerId: member.id, userId: member.id, purchases: [purchase], cause: {} },
      );
    await writeForMember(yearly);
    // Lines one write apart, so their times differ.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await writeForMember({ ...yearly, willRenew: false });
    await grantRow('grant_1', member.id, fromNow(1000));
    await context().tables.insert('purchaseEvent', { purchaseId: 'grant_1', userId: member.id, type: 'granted', state: {}, occurredAt: new Date(), seq: 0 });

    const { status, body } = await getJson(auth, `/subscriptions/admin/user-purchases?userId=${member.id}`, admin.cookie);

    expect(status).toBe(200);
    expect(body.entitlements).toEqual(['pro']);
    expect(body.purchases.map(({ kind, can, history }) => ({ kind, can, history: (history ?? []).map((line) => line.type) }))).toEqual([
      { kind: 'grant', can: { removeGrant: true }, history: ['granted'] },
      { kind: 'subscription', can: { removeGrant: false }, history: ['cancelled', 'started'] },
    ]);
  });

  it('Purchases of an unknown user refused', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);

    const response = await call(auth, 'GET', '/subscriptions/admin/user-purchases?userId=nobody', admin.cookie);

    expect(response.status).toBe(404);
    expect(((await response.json()) as { message: string }).message).toBe('No user with this id.');
  });

  it('Admin reads the history log', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);
    await insertPurchase({ userId: 'user_a', product: 'pro_yearly', externalId: 'sub_1', accessEndsAt: fromNow(day) });
    const [subscription] = await context().tables.rows('purchase');
    await grantRow('grant_1', 'user_b');
    const line = (purchaseId: string, userId: string, type: 'started' | 'granted' | 'cancelled', occurredAt: Date) =>
      context().tables.insert('purchaseEvent', { purchaseId, userId, type, state: {}, occurredAt, seq: 0 });
    const t1 = fromNow(-3 * day);
    await line(subscription?.id ?? '', 'user_a', 'started', t1);
    await line('grant_1', 'user_b', 'granted', fromNow(-2 * day));
    await line(subscription?.id ?? '', 'user_a', 'cancelled', fromNow(-day));
    const read = (query: string) => getJson(auth, `/subscriptions/admin/history${query}`, admin.cookie);

    const all = await read('');
    const granted = await read('?type=granted');
    const around = await read(`?from=${new Date(t1.getTime() - 1000).toISOString()}&to=${new Date(t1.getTime() + 1000).toISOString()}`);

    expect(all.body.lines.map(({ type, userId, purchase }) => [type, userId, purchase.provider])).toEqual([
      ['cancelled', 'user_a', 'revenuecat'],
      ['granted', 'user_b', 'admin'],
      ['started', 'user_a', 'revenuecat'],
    ]);
    expect(granted.body.lines.map(({ type }) => type)).toEqual(['granted']);
    expect(around.body.lines.map(({ type }) => type)).toEqual(['started']);
    expect([all.body.total, granted.body.total, around.body.total]).toEqual([3, 1, 1]);
  });

  it('Reader reads and changes nothing', async () => {
    const auth = await startWithReader();
    const reader = await signUp(auth, readerEmail);
    const member = await signUp(auth, 'member@example.com');
    const { id } = await auth.api.grantFromServer({ body: { userId: member.id, product: 'admin_pro', reason: 'Partner', actorId: 'cli-operator' } });

    const list = await getJson(auth, '/subscriptions/admin/purchases', reader.cookie);
    const reads = [
      list,
      await getJson(auth, `/subscriptions/admin/user-purchases?userId=${member.id}`, reader.cookie),
      await getJson(auth, '/subscriptions/admin/history', reader.cookie),
    ];
    const changes = [
      await call(auth, 'POST', '/subscriptions/admin/grant', reader.cookie, { userId: member.id, product: 'admin_pro', reason: 'Partner' }),
      await call(auth, 'POST', '/subscriptions/admin/remove-grant', reader.cookie, { purchaseId: id, reason: 'Ended' }),
    ];

    expect(reads.map((answer) => answer.status)).toEqual([200, 200, 200]);
    expect(list.body.purchases.map((row) => row.can)).toEqual([{ removeGrant: false }]);
    expect(changes.map((answer) => answer.status)).toEqual([403, 403]);
    expect((await context().tables.rows('purchase')).map(({ endedAt }) => endedAt)).toEqual([null]);
    expect((await context().tables.rows('purchaseEvent')).map((line) => line.type)).toEqual(['granted']);
  });

  it('Admin reads refused without permission', async () => {
    const auth = await startWithReader();
    const member = await signUp(auth, 'member@example.com');

    const answers = [
      await call(auth, 'GET', '/subscriptions/admin/purchases', member.cookie),
      await call(auth, 'GET', `/subscriptions/admin/user-purchases?userId=${member.id}`, member.cookie),
      await call(auth, 'GET', '/subscriptions/admin/history', member.cookie),
    ];

    expect(answers.map((answer) => answer.status)).toEqual([403, 403, 403]);
  });

  it('Access change calls the hook', async () => {
    await startCore(context());
    await mapYearly();
    const onAccessChange = vi.fn<OnAccessChange>();

    await write([yearly], { onAccessChange });

    expect(onAccessChange).toHaveBeenCalledExactlyOnceWith('user_a', ['pro']);
  });

  it('Renewal does not call the hook', async () => {
    await startCore(context());
    await mapYearly();
    await write([yearly]);
    const onAccessChange = vi.fn<OnAccessChange>();
    const nextEnd = fromNow(729 * day);

    await write([{ ...yearly, periodStart: yearly.periodEnd, periodEnd: nextEnd, accessEndsAt: nextEnd }], { onAccessChange });

    expect((await context().tables.rows('purchase'))[0]?.periodEnd).toEqual(nextEnd);
    expect(onAccessChange).not.toHaveBeenCalled();
  });

  it('Catalog change calls the hook', async () => {
    await startCore(context());
    await insertPurchase({ userId: 'user_a', product: 'pro_yearly', externalId: 'sub_1', accessEndsAt: fromNow(day) });
    const onAccessChange = vi.fn<OnAccessChange>();

    await context().startAuth([
      subscriptions({
        db: context().db,
        products: [{ key: 'pro_yearly', kind: 'subscription', interval: 'year', entitlements: ['pro', 'signals'] }],
        hooks: { onAccessChange },
      }),
    ]);

    expect(onAccessChange).toHaveBeenCalledExactlyOnceWith('user_a', ['pro', 'signals']);
  });

  it('Two writes at once leave the hook with the stored access', async () => {
    await context().startAuth([
      subscriptions({
        db: context().db,
        products: [
          { key: 'pro_yearly', kind: 'subscription', interval: 'year', entitlements: ['pro'] },
          { key: 'signals_monthly', kind: 'subscription', interval: 'month', entitlements: ['signals'] },
        ],
      }),
    ]);
    const product = async (key: string) => (await context().tables.rows('product')).find((row) => row.key === key)?.id ?? '';
    for (const [externalProductId, key] of [['prod_yearly', 'pro_yearly'], ['prod_signals', 'signals_monthly']] as const) {
      await context().tables.insert('providerProduct', { provider: 'revenuecat', account: 'project_1', externalProductId, productId: await product(key) });
    }
    const store = createStore(context().db);
    const seen: (readonly string[])[] = [];
    let otherHookRan: (value: unknown) => void = () => undefined;
    const otherHook = new Promise((resolve) => (otherHookRan = resolve));
    let startOther: () => Promise<void> = () => Promise.resolve();
    // The first write reads its `after` before the second write is saved, and its hook runs after the second's.
    let reads = 0;
    const holding: Store = {
      ...store,
      entitlementsOf: async (...args) => {
        const value = await store.entitlementsOf(...args);
        if (++reads === 2) {
          void startOther();
          await otherHook;
        }
        return value;
      },
    };
    const onAccessChange: OnAccessChange = (_userId, after) => {
      seen.push(after);
    };
    const writeWith = (deps: { store: Store; onAccessChange: OnAccessChange }, purchase: NeutralPurchase) =>
      writePurchases(
        { store: deps.store, logger: { warn: vi.fn() }, access: { acceptSandbox: false, onAccessChange: deps.onAccessChange }, missingGap: day / 24, syncCatalog: noCatalog },
        { provider: 'revenuecat', account: 'project_1', customerId: 'user_a', userId: 'user_a', purchases: [purchase], cause: {} },
      );
    let second: Promise<void> = Promise.resolve();
    startOther = () => {
      second = writeWith(
        {
          store,
          onAccessChange: (_userId, after) => {
            seen.push(after);
            otherHookRan(undefined);
          },
        },
        { ...yearly, externalId: 'sub_2', externalProductId: 'prod_signals' },
      );
      return second;
    };

    await writeWith({ store: holding, onAccessChange }, yearly);
    await second;

    expect(seen.at(-1)).toEqual(await store.entitlementsOf('user_a', new Date(), false));
    expect(seen.at(-1)).toEqual(['pro', 'signals']);
  });

  it('Hook error does not fail the write', async () => {
    await startCore(context());
    await mapYearly();
    const warn = vi.fn();
    const onAccessChange = vi.fn<OnAccessChange>(() => {
      throw new Error('chat service down');
    });

    await write([yearly], { onAccessChange, warn });

    expect(await context().tables.rows('purchase')).toHaveLength(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/user_a.*chat service down/));
  });

  it('Hook called for saves made before a failure', async () => {
    await startCore(context());
    await mapYearly();
    const onAccessChange = vi.fn<OnAccessChange>();
    const store = createStore(context().db);
    let saves = 0;
    const failingSecond: Store = {
      ...store,
      savePurchase: (...args) => {
        saves++;
        return saves === 2 ? Promise.reject(new Error('connection terminated')) : store.savePurchase(...args);
      },
    };
    const lifetime: NeutralPurchase = { ...yearly, externalId: 'one_1', kind: 'one_time', periodEnd: null, accessEndsAt: null, willRenew: false };

    await expect(write([yearly, lifetime], { onAccessChange, store: failingSecond })).rejects.toThrow('connection terminated');

    expect(await context().tables.rows('purchase')).toHaveLength(1);
    expect(onAccessChange).toHaveBeenCalledExactlyOnceWith('user_a', ['pro']);
  });

  it('Product row of a mirror provider', async () => {
    const auth = await startCore(context(), { providers: [mirrorProvider()] });
    const admin = await signUp(auth, adminEmail);
    await providerProductRow('revenuecat', 'project_1', 'prod3624ad9bf9');

    const response = await call(auth, 'GET', '/subscriptions/admin/products', admin.cookie);

    expect(response.status).toBe(200);
    const { products } = (await response.json()) as { products: { provider: string; can: unknown; reason: unknown }[] };
    const row = products.find((product) => product.provider === 'revenuecat');
    expect(row?.can).toEqual({ edit: false, setPrice: false, archive: false });
    expect(row?.reason).toEqual(expect.any(String));
  });

  it('Product row of a drive provider', async () => {
    const auth = await startCore(context(), { providers: [driveProvider()] });
    const admin = await signUp(auth, adminEmail);
    await providerProductRow('nmi', 'merchant_1', 'pro_yearly_web');

    const response = await call(auth, 'GET', '/subscriptions/admin/products', admin.cookie);

    expect(response.status).toBe(200);
    const { products } = (await response.json()) as { products: { provider: string; can: unknown; reason: unknown }[] };
    const row = products.find((product) => product.provider === 'nmi');
    expect(row?.can).toEqual({ edit: true, setPrice: true, archive: true });
    expect(row?.reason).toBeNull();
  });

  it('Product row of a grant', async () => {
    const auth = await startCore(context());
    const admin = await signUp(auth, adminEmail);

    const response = await call(auth, 'GET', '/subscriptions/admin/products', admin.cookie);

    expect(response.status).toBe(200);
    const { products } = (await response.json()) as { products: { provider: string; productKey: string; can: unknown; reason: unknown }[] };
    const row = products.find((product) => product.provider === 'admin');
    expect(row).toMatchObject({ productKey: 'admin_pro', can: { edit: false, setPrice: false, archive: false } });
    expect(row?.reason).toEqual(expect.stringMatching(/admin grant/i));
  });

  it('Store subscription row for its user', async () => {
    const auth = await startCore(context(), { providers: [mirrorProvider()] });
    const member = await signUp(auth, 'member@example.com');
    await insertPurchase({ userId: member.id, product: 'pro_yearly', externalId: 'sub_1', accessEndsAt: fromNow(day) });

    const response = await call(auth, 'GET', '/subscriptions/purchases', member.cookie);

    expect(response.status).toBe(200);
    const { purchases } = (await response.json()) as { purchases: { can: unknown }[] };
    expect(purchases.map((purchase) => purchase.can)).toEqual([{ cancel: false, changePlan: false, manageInStore: true, manageOnWeb: false, fixPayment: false }]);
  });

  it('Web subscription row for its user', async () => {
    const auth = await startCore(context(), { providers: [driveProvider()] });
    const member = await signUp(auth, 'member@example.com');
    await insertPurchase({
      userId: member.id,
      product: 'pro_yearly',
      externalId: 'sub_web_1',
      accessEndsAt: fromNow(day),
      provider: 'nmi',
      account: 'merchant_1',
      channel: 'web',
      willRenew: true,
    });

    const response = await call(auth, 'GET', '/subscriptions/purchases', member.cookie);

    expect(response.status).toBe(200);
    const { purchases } = (await response.json()) as { purchases: { can: unknown }[] };
    expect(purchases.map((purchase) => purchase.can)).toEqual([{ cancel: true, changePlan: true, manageInStore: false, manageOnWeb: true, fixPayment: false }]);
  });

  /** A member's live web subscription at the drive provider, as they read it. */
  const readWebRow = async (values: Partial<{ willRenew: boolean; billingIssue: boolean }>) => {
    const auth = await startCore(context(), { providers: [driveProvider()] });
    const member = await signUp(auth, 'member@example.com');
    await insertPurchase({
      userId: member.id,
      product: 'pro_yearly',
      externalId: 'sub_web_1',
      accessEndsAt: fromNow(day),
      provider: 'nmi',
      account: 'merchant_1',
      channel: 'web',
      willRenew: true,
      ...values,
    });
    const response = await call(auth, 'GET', '/subscriptions/purchases', member.cookie);
    const { purchases } = (await response.json()) as { purchases: { can: object; reason: string | null; managedAt: string | null }[] };
    return purchases[0];
  };

  it('Cancelled web subscription row for its user', async () => {
    const row = await readWebRow({ willRenew: false });

    expect(row?.can).toMatchObject({ cancel: false, changePlan: false, manageOnWeb: true });
  });

  it('Billing issue on a web row', async () => {
    const row = await readWebRow({ billingIssue: true });

    expect(row?.can).toMatchObject({ changePlan: false, fixPayment: true });
    expect(row?.reason).toBe('Your renewal payment failed. Update your payment.');
    expect(row?.managedAt).toBeNull();
  });

  /** Starts the core with a mirror provider whose reads answer these purchases in turn, and syncs one member once per answer. */
  const syncReads = async (...reads: NeutralPurchase[][]) => {
    const readState = vi.fn<Provider['readState']>();
    const auth = await startCore(context(), { providers: [{ ...mirrorProvider(), readState }] });
    await mapYearly();
    const member = await signUp(auth, 'member@example.com');
    for (const purchases of reads) {
      readState.mockResolvedValueOnce({ status: 'ok', purchases });
      await call(auth, 'POST', '/subscriptions/sync', member.cookie);
    }
    const response = await call(auth, 'GET', '/subscriptions/purchases', member.cookie);
    return ((await response.json()) as { purchases: unknown[] }).purchases;
  };

  it('Billing issue shown on the purchase row', async () => {
    const purchases = await syncReads([{ ...yearly, billingIssue: true }]);

    expect(purchases).toEqual([
      expect.objectContaining({
        billingIssue: true,
        can: { cancel: false, changePlan: false, manageInStore: true, manageOnWeb: false, fixPayment: true },
        reason: 'Your renewal payment failed. Update your payment in the App Store.',
        managedAt: 'https://apps.apple.com/account/subscriptions',
      }),
    ]);
  });

  it('Billing issue cleared by a later read', async () => {
    const play = { ...yearly, channel: 'play_store' as const };

    const purchases = await syncReads([{ ...play, billingIssue: true }], [play]);

    expect(purchases).toEqual([
      expect.objectContaining({
        billingIssue: false,
        can: { cancel: false, changePlan: false, manageInStore: true, manageOnWeb: false, fixPayment: false },
        reason: null,
        managedAt: 'https://play.google.com/store/account/subscriptions',
      }),
    ]);
  });

  it('Unsupported action refused with 422', async () => {
    const auth = await startCore(context(), { providers: [mirrorProvider()] });
    const admin = await signUp(auth, adminEmail);
    const row = await providerProductRow('revenuecat', 'project_1', 'prod3624ad9bf9');

    const response = await call(auth, 'POST', '/subscriptions/admin/set-price', admin.cookie, { id: row.id, amount: 4599, currency: 'USD' });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ type: 'provider_action_not_supported' });
    expect((await context().tables.rows('providerProduct')).find((stored) => stored.id === row.id)).toEqual(row);
  });

  it('Cancel refused for a store row', async () => {
    const auth = await startCore(context(), { providers: [mirrorProvider()] });
    const member = await signUp(auth, 'member@example.com');
    await insertPurchase({ userId: member.id, product: 'pro_yearly', externalId: 'sub_1', accessEndsAt: fromNow(day) });
    const [row] = await context().tables.rows('purchase');

    const response = await call(auth, 'POST', '/subscriptions/cancel', member.cookie, { purchaseId: row?.id });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ type: 'provider_action_not_supported' });
    expect(await context().tables.rows('purchase')).toEqual([row]);
  });

  it('Second cancel refused', async () => {
    const drive = driveProvider();
    const auth = await startCore(context(), { providers: [drive] });
    const member = await signUp(auth, 'member@example.com');
    await insertPurchase({
      userId: member.id,
      product: 'pro_yearly',
      externalId: 'sub_web_1',
      accessEndsAt: fromNow(day),
      provider: 'nmi',
      account: 'merchant_1',
      channel: 'web',
      willRenew: false,
    });
    const [row] = await context().tables.rows('purchase');

    const response = await call(auth, 'POST', '/subscriptions/cancel', member.cookie, { purchaseId: row?.id });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ type: 'not_possible_now' });
    expect(drive.billing.cancel).not.toHaveBeenCalled();
  });
});
