import { and, eq, is } from 'drizzle-orm';
import { PgDatabase } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';

import { postgres, subscriptions, type NeutralPurchase, type Provider } from '../src/index.js';
import * as d1 from '../src/d1.js';
import type { SqliteQueryDatabase } from '../src/store.js';
import { productId, startCore } from './support/core.js';
import { describeEachDialect } from './support/dialects.js';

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
  /**
   * The users with `pro` now, as a host selects them in its own query: Postgres through the
   * package's exports, SQLite and D1 through the `d1` entry.
   */
  const hostSelectsPro = async (now: Date) => {
    const { db } = context();
    const rows = is(db, PgDatabase)
      ? await db
          .selectDistinct({ userId: postgres.purchase.userId })
          .from(postgres.purchase)
          .innerJoin(postgres.providerProduct, postgres.mapsPurchase)
          .innerJoin(postgres.productEntitlement, eq(postgres.productEntitlement.productId, postgres.providerProduct.productId))
          .where(and(eq(postgres.productEntitlement.entitlement, 'pro'), postgres.purchaseGivesAccess({ acceptSandbox: false, now })))
      : await (db as SqliteQueryDatabase)
          .selectDistinct({ userId: d1.purchase.userId })
          .from(d1.purchase)
          .innerJoin(d1.providerProduct, d1.mapsPurchase)
          .innerJoin(d1.productEntitlement, eq(d1.productEntitlement.productId, d1.providerProduct.productId))
          .where(and(eq(d1.productEntitlement.entitlement, 'pro'), d1.purchaseGivesAccess({ acceptSandbox: false, now })));
    return rows.map((row) => row.userId).toSorted();
  };

  it('Host query and hasAccess agree', async () => {
    const auth = await startCore(context());
    const { tables } = context();
    const { adapter } = await auth.$context;
    const users = ['user_live', 'user_grant', 'user_grace', 'user_ended', 'user_sandbox', 'user_none'];
    for (const id of users) {
      const at = new Date();
      await adapter.create({ model: 'user', data: { id, email: `${id}@example.com`, name: id, emailVerified: false, createdAt: at, updatedAt: at }, forceAllowId: true });
    }
    await tables.insert('providerProduct', { provider: 'revenuecat', account: 'project_1', externalProductId: 'prod_yearly', productId: await productId(context(), 'pro_yearly') });
    const row = (userId: string, values: Partial<typeof yearly> = {}) =>
      tables.insert('purchase', { ...yearly, ...values, userId, externalId: userId, provider: 'revenuecat', account: 'project_1' });
    await row('user_live');
    await row('user_grace', { periodEnd: fromNow(-day), accessEndsAt: fromNow(15 * day), billingIssue: true });
    await row('user_ended', { periodEnd: fromNow(-day), accessEndsAt: fromNow(-day), endedAt: fromNow(-day), endReason: 'expired' });
    await row('user_sandbox', { environment: 'sandbox' });
    await auth.api.grantFromServer({ body: { userId: 'user_grant', product: 'admin_pro', reason: 'support', actorId: 'script' } });

    const selected = await hostSelectsPro(new Date());

    const answers = await Promise.all(users.map(async (userId) => ((await auth.api.hasAccess({ body: { userId, entitlement: 'pro' } })).access ? [userId] : [])));
    expect(selected).toEqual(answers.flat().toSorted());
    expect(selected).toEqual(['user_grace', 'user_grant', 'user_live']);
  });

  it("deleteUserData removes only that user's data", async () => {
    const auth = await startCore(context());
    const { tables } = context();
    for (const userId of ['user_a', 'user_b']) {
      await tables.insert('purchase', { ...yearly, id: `purchase_${userId}`, userId, externalId: userId, provider: 'revenuecat', account: 'project_1' });
      await tables.insert('purchaseEvent', { purchaseId: `purchase_${userId}`, userId, type: 'started', state: {}, occurredAt: new Date(), seq: 0 });
      await tables.insert('billingCustomer', { provider: 'revenuecat', account: 'project_1', environment: 'production', externalCustomerId: userId, userId });
    }

    await auth.api.deleteUserData({ body: { userId: 'user_a' } });

    expect((await tables.rows('purchase')).map((row) => row.userId)).toEqual(['user_b']);
    expect((await tables.rows('purchaseEvent')).map((line) => line.userId)).toEqual(['user_b']);
    expect((await tables.rows('billingCustomer')).map((link) => link.userId)).toEqual(['user_b']);
  });
});

describeEachDialect(
  (context) => {
    it('Event naming a RevenueCat anonymous id processed for the real user', async () => {
      const readState = vi.fn<Provider['readState']>(() => Promise.resolve({ status: 'ok', purchases: [yearly] }));
      const provider: Provider = {
        id: 'fake',
        account: 'project_1',
        webhook: { verify: () => true, eventId: () => 'evt_1', customersIn: (event) => (event as { customers: string[] }).customers },
        readState,
      };
      const auth = await context().startAuth([subscriptions({ db: context().db, products: [], providers: [provider] })]);
      const { adapter } = await auth.$context;
      const at = new Date();
      const user = await adapter.create<{ id: string }>({
        model: 'user',
        data: { email: 'user@example.com', name: 'user', emailVerified: false, createdAt: at, updatedAt: at },
      });
      const anonymous = '$RCAnonymousID:8f2a6c1e0b9d4e7f';
      await context().tables.insert('providerEvent', {
        provider: 'fake',
        externalEventId: 'evt_1',
        payload: { customers: [anonymous, user.id] },
        status: 'pending',
        attempts: 0,
        nextAttemptAt: at,
        receivedAt: at,
      });

      await auth.api.sweep();

      expect((await context().tables.rows('providerEvent'))[0]).toMatchObject({ status: 'processed', lastError: null });
      expect(readState.mock.calls.map(([customer]) => customer)).toEqual([user.id]);
      expect((await context().tables.rows('purchase')).map((row) => row.userId)).toEqual([user.id]);
    });
  },
  { advanced: { database: { generateId: 'uuid' } } },
);
