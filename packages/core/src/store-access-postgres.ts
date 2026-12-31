import { and, asc, desc, eq, getTableColumns, inArray, isNull, ne, or, sql, type SQLWrapper } from 'drizzle-orm';

import { accessNotOver, environmentAccepted } from './access.js';
import { product, productEntitlement, providerProduct, purchase, purchaseEvent } from './schema/postgres.js';
import { grantSource } from './products.js';
import type { PostgresDatabase, Store } from './store.js';
import { stillStored } from './upsert.js';

/** A purchase's product is read through its provider's mapping, never stored on the row. */
export const mapsPurchase = and(
  eq(providerProduct.provider, purchase.provider),
  eq(providerProduct.account, purchase.account),
  eq(providerProduct.externalProductId, purchase.externalProductId),
);

/** The partial unique index of grants that are not ended; its predicate is literal SQL. */
const openGrantConflict = {
  target: [purchase.userId, purchase.externalProductId],
  targetWhere: sql`provider = 'admin' and ended_at is null`,
};

/** The entitlements a product gives, as a subquery. */
const entitlementsOfProduct = (db: PostgresDatabase, productKey: string) =>
  db
    .select({ entitlement: productEntitlement.entitlement })
    .from(productEntitlement)
    .innerJoin(product, eq(product.id, productEntitlement.productId))
    .where(eq(product.key, productKey));

/**
 * A purchase row that gives access at `now` under the access rule (design D4). A host puts it in
 * its own queries, joined to the product through `mapsPurchase`; an unmapped row gives no access.
 */
export const purchaseGivesAccess = ({ acceptSandbox, now }: { acceptSandbox: boolean; now: Date }) =>
  and(accessNotOver(purchase.accessEndsAt, now), environmentAccepted(purchase.environment, acceptSandbox));

/** A row of the user that gives access at `now` under the access rule. */
const givesAccessOf = (userId: string, now: Date, acceptSandbox: boolean) =>
  and(eq(purchase.userId, userId), purchaseGivesAccess({ acceptSandbox, now }));

/** A row of the user, not a grant, that gives one of these entitlements now under the access rule. */
const paidFor = (userId: string, entitlements: SQLWrapper, now: Date, acceptSandbox: boolean) =>
  and(givesAccessOf(userId, now, acceptSandbox), ne(purchase.provider, grantSource.provider), inArray(productEntitlement.entitlement, entitlements));

type AccessQueries = Pick<
  Store,
  | 'entitlementsOf'
  | 'findProductKind'
  | 'findPurchaseById'
  | 'listPurchases'
  | 'saveGrant'
  | 'paidChannelFor'
  | 'blockingPurchase'
  | 'endGrant'
  | 'providerProducts'
  | 'setPrice'
>;

export const postgresAccessQueries = (db: PostgresDatabase): AccessQueries => ({
  entitlementsOf: async (userId, now, acceptSandbox) => {
    const rows = await db
      .selectDistinct({ entitlement: productEntitlement.entitlement })
      .from(purchase)
      .innerJoin(providerProduct, mapsPurchase)
      .innerJoin(productEntitlement, eq(productEntitlement.productId, providerProduct.productId))
      .where(givesAccessOf(userId, now, acceptSandbox))
      .orderBy(asc(productEntitlement.entitlement));
    return rows.map((row) => row.entitlement);
  },

  findProductKind: async (key) => {
    const [row] = await db.select({ kind: product.kind }).from(product).where(eq(product.key, key));
    return row?.kind;
  },

  findPurchaseById: async (id) => {
    const [row] = await db.select().from(purchase).where(eq(purchase.id, id));
    return row;
  },

  listPurchases: (userId) =>
    db
      .select({ ...getTableColumns(purchase), productKey: product.key })
      .from(purchase)
      .leftJoin(providerProduct, mapsPurchase)
      .leftJoin(product, eq(product.id, providerProduct.productId))
      .where(eq(purchase.userId, userId))
      .orderBy(desc(purchase.createdAt), desc(purchase.id)),

  saveGrant: (values, line) =>
    db.transaction(async (tx) => {
      const [row] = await tx
        .insert(purchase)
        .values(values)
        .onConflictDoUpdate({ ...openGrantConflict, set: { accessEndsAt: values.accessEndsAt } })
        .returning();
      if (row === undefined) throw new Error('subscriptions: the grant upsert returned no row.');
      await tx.insert(purchaseEvent).values({ ...line, state: row, purchaseId: row.id });
      return row;
    }),

  paidChannelFor: async (userId, productKey, now, acceptSandbox) => {
    const [row] = await db
      .select({ channel: purchase.channel })
      .from(purchase)
      .innerJoin(providerProduct, mapsPurchase)
      .innerJoin(productEntitlement, eq(productEntitlement.productId, providerProduct.productId))
      .where(paidFor(userId, entitlementsOfProduct(db, productKey), now, acceptSandbox))
      .limit(1);
    return row?.channel;
  },

  endGrant: (stored, values, line) =>
    db.transaction(async (tx) => {
      const ended = await tx
        .update(purchase)
        .set(values)
        .where(and(eq(purchase.id, stored.id), isNull(purchase.endedAt), stillStored(purchase, ['accessEndsAt'], stored)))
        .returning({ id: purchase.id });
      if (ended.length === 0) return false;
      await tx.insert(purchaseEvent).values({ ...line, purchaseId: stored.id });
      return true;
    }),

  blockingPurchase: async (userId, productKey, now, acceptSandbox) => {
    const [row] = await db
      .select({ id: purchase.id, channel: purchase.channel })
      .from(purchase)
      .innerJoin(providerProduct, mapsPurchase)
      .innerJoin(productEntitlement, eq(productEntitlement.productId, providerProduct.productId))
      .where(
        and(
          eq(purchase.userId, userId),
          ne(purchase.provider, grantSource.provider),
          inArray(productEntitlement.entitlement, entitlementsOfProduct(db, productKey)),
          environmentAccepted(purchase.environment, acceptSandbox),
          or(
            accessNotOver(purchase.accessEndsAt, now),
            and(isNull(purchase.endedAt), or(eq(purchase.willRenew, true), eq(purchase.billingIssue, true))),
          ),
        ),
      )
      .limit(1);
    return row;
  },

  providerProducts: (id) =>
    db
      .select({ ...getTableColumns(providerProduct), productKey: product.key, active: product.active })
      .from(providerProduct)
      .innerJoin(product, eq(product.id, providerProduct.productId))
      .where(id === undefined ? undefined : eq(providerProduct.id, id)),

  setPrice: async (id, cents, currency) => {
    await db.update(providerProduct).set({ priceCents: cents, currency }).where(eq(providerProduct.id, id));
  },
});
