import { and, asc, between, eq, getTableColumns, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';

import { accessNotOver, environmentAccepted } from './access.js';
import { billingCustomer, product, productEntitlement, providerProduct, purchase, purchaseEvent, syncLimit } from './schema/postgres.js';
import { mapsPurchase } from './store-access-postgres.js';
import type { PostgresDatabase, Store } from './store.js';
import { purchaseColumns } from './store-columns.js';
import { stillStored } from './upsert.js';

type SyncQueries = Pick<
  Store,
  | 'liveRowsOf'
  | 'clearMisses'
  | 'saveMiss'
  | 'linkedCustomers'
  | 'dueCandidates'
  | 'markChecked'
  | 'claimEndedByTime'
  | 'entitlementsOfRows'
  | 'productEntitlements'
  | 'countSync'
  | 'liveUsersOf'
>;

const link = {
  provider: billingCustomer.provider,
  account: billingCustomer.account,
  environment: billingCustomer.environment,
  externalCustomerId: billingCustomer.externalCustomerId,
  userId: billingCustomer.userId,
};

export const postgresSyncQueries = (db: PostgresDatabase): SyncQueries => ({
  liveRowsOf: (provider, account, externalCustomerId) =>
    db
      .select(getTableColumns(purchase))
      .from(purchase)
      .innerJoin(billingCustomer, eq(billingCustomer.id, purchase.customerId))
      .where(
        and(
          eq(billingCustomer.provider, provider),
          eq(billingCustomer.account, account),
          eq(billingCustomer.externalCustomerId, externalCustomerId),
          isNull(purchase.endedAt),
        ),
      ),

  clearMisses: async (ids) => {
    if (ids.length === 0) return;
    await db
      .update(purchase)
      .set({ missingSince: null })
      .where(and(inArray(purchase.id, [...ids]), isNotNull(purchase.missingSince)));
  },

  saveMiss: (stored, values, line) =>
    db.transaction(async (tx) => {
      const saved = await tx
        .update(purchase)
        .set(values)
        .where(
          and(
            eq(purchase.id, stored.id),
            isNull(purchase.endedAt),
            stillStored(purchase, [...purchaseColumns, 'missingSince'], stored),
          ),
        )
        .returning({ id: purchase.id });
      if (saved.length === 0) return false;
      if (line !== undefined) await tx.insert(purchaseEvent).values({ ...line, purchaseId: stored.id });
      return true;
    }),

  linkedCustomers: (userId) => db.select({ ...link, id: billingCustomer.id }).from(billingCustomer).where(eq(billingCustomer.userId, userId)),

  dueCandidates: ({ from, dueBy }) =>
    db
      .select({ ...link, id: purchase.id, accessEndsAt: purchase.accessEndsAt, checkedAt: purchase.checkedAt, missingSince: purchase.missingSince })
      .from(purchase)
      .innerJoin(billingCustomer, eq(billingCustomer.id, purchase.customerId))
      .where(and(isNull(purchase.endedAt), or(between(purchase.accessEndsAt, from, dueBy), isNotNull(purchase.missingSince))))
      // `production` sorts before `sandbox`.
      .orderBy(asc(billingCustomer.environment)),

  markChecked: async (ids, at) => {
    if (ids.length === 0) return;
    await db.update(purchase).set({ checkedAt: at }).where(inArray(purchase.id, [...ids]));
  },

  claimEndedByTime: (now) =>
    db
      .update(purchase)
      .set({ accessChangeNotifiedAt: now })
      .where(
        and(
          lte(purchase.accessEndsAt, now),
          or(isNull(purchase.accessChangeNotifiedAt), gt(purchase.accessEndsAt, purchase.accessChangeNotifiedAt)),
        ),
      )
      .returning({ id: purchase.id, userId: purchase.userId, accessEndsAt: purchase.accessEndsAt }),

  entitlementsOfRows: async (ids, acceptSandbox) => {
    if (ids.length === 0) return [];
    return db
      .selectDistinct({ userId: purchase.userId, entitlement: productEntitlement.entitlement })
      .from(purchase)
      .innerJoin(providerProduct, mapsPurchase)
      .innerJoin(productEntitlement, eq(productEntitlement.productId, providerProduct.productId))
      .where(and(inArray(purchase.id, [...ids]), environmentAccepted(purchase.environment, acceptSandbox)));
  },

  productEntitlements: () =>
    db
      .select({
        id: product.id,
        key: product.key,
        kind: product.kind,
        interval: product.interval,
        trialDays: product.trialDays,
        active: product.active,
        entitlement: productEntitlement.entitlement,
      })
      .from(product)
      .leftJoin(productEntitlement, eq(productEntitlement.productId, product.id)),

  countSync: async (userId, now, expired) => {
    const over = sql`${syncLimit.startedAt} <= ${sql.param(expired, syncLimit.startedAt)}`;
    const [counted] = await db
      .insert(syncLimit)
      .values({ userId, startedAt: now, calls: 1 })
      .onConflictDoUpdate({
        target: syncLimit.userId,
        set: {
          startedAt: sql`case when ${over} then excluded.started_at else ${syncLimit.startedAt} end`,
          calls: sql`case when ${over} then 1 else ${syncLimit.calls} + 1 end`,
        },
      })
      .returning({ calls: syncLimit.calls });
    if (counted === undefined) throw new Error('subscriptions: the sync was not counted.');
    return counted.calls;
  },

  liveUsersOf: async ({ productIds, externalProducts }, now) => {
    const matches = [
      ...(productIds.length > 0 ? [inArray(providerProduct.productId, [...productIds])] : []),
      ...externalProducts.map((external) =>
        and(
          eq(purchase.provider, external.provider),
          eq(purchase.account, external.account),
          eq(purchase.externalProductId, external.externalProductId),
        ),
      ),
    ];
    if (matches.length === 0) return [];
    const rows = await db
      .selectDistinct({ userId: purchase.userId })
      .from(purchase)
      .leftJoin(providerProduct, mapsPurchase)
      .where(and(accessNotOver(purchase.accessEndsAt, now), or(...matches)));
    return rows.map((row) => row.userId);
  },
});
