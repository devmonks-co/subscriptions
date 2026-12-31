import { and, asc, eq, inArray, lt, lte, sql } from 'drizzle-orm';

import { billingCustomer, product, providerEvent, providerProduct, purchase } from './schema/sqlite.js';
import { sqliteAccessQueries } from './store-access-sqlite.js';
import { sqliteAdminQueries } from './store-admin-sqlite.js';
import { sqliteSyncQueries } from './store-sync-sqlite.js';
import { updateWhenChanged } from './upsert.js';
import { inValues } from './sqlite-lists.js';
import type { SqliteQueryDatabase, Store } from './store.js';

/** The event is still `pending` under the lease its run took. */
const holds = (lease: { id: string; leaseEnds: Date }) =>
  and(eq(providerEvent.id, lease.id), eq(providerEvent.status, 'pending'), eq(providerEvent.nextAttemptAt, lease.leaseEnds));

/** A mapping upsert: it changes only the product a provider's product id maps to, never its price. */
export const mappingConflict = {
  target: [providerProduct.provider, providerProduct.account, providerProduct.externalProductId],
  ...updateWhenChanged(providerProduct, ['productId']),
};

/** The partial unique index of grants that are not ended; its predicate is literal SQL. */
export const openGrantConflict = {
  target: [purchase.userId, purchase.externalProductId],
  targetWhere: sql`provider = 'admin' and ended_at is null`,
};

/** Every query that is one statement, so it needs no transaction: SQLite and D1 run the same code. */
export const sqliteQueries = (db: SqliteQueryDatabase) => ({
  ...sqliteAccessQueries(db),
  ...sqliteAdminQueries(db),
  ...sqliteSyncQueries(db),

  findPurchase: async (key) => {
    const [row] = await db
      .select()
      .from(purchase)
      .where(
        and(
          eq(purchase.provider, key.provider),
          eq(purchase.account, key.account),
          eq(purchase.environment, key.environment),
          eq(purchase.externalId, key.externalId),
        ),
      );
    return row;
  },

  mappedKinds: async (provider, account, externalProductIds) => {
    if (externalProductIds.length === 0) return [];
    return db
      .select({ externalProductId: providerProduct.externalProductId, kind: product.kind })
      .from(providerProduct)
      .innerJoin(product, eq(product.id, providerProduct.productId))
      .where(and(eq(providerProduct.provider, provider), eq(providerProduct.account, account), inValues(providerProduct.externalProductId, externalProductIds)));
  },

  findCustomerIds: (provider, account, externalCustomerId) =>
    db
      .select({ id: billingCustomer.id, environment: billingCustomer.environment })
      .from(billingCustomer)
      .where(
        and(
          eq(billingCustomer.provider, provider),
          eq(billingCustomer.account, account),
          eq(billingCustomer.externalCustomerId, externalCustomerId),
        ),
      ),

  findLinkedUserId: async (provider, account, externalCustomerId) => {
    const [row] = await db
      .select({ userId: billingCustomer.userId })
      .from(billingCustomer)
      .where(
        and(
          eq(billingCustomer.provider, provider),
          eq(billingCustomer.account, account),
          eq(billingCustomer.externalCustomerId, externalCustomerId),
        ),
      )
      // `production` sorts before `sandbox`.
      .orderBy(asc(billingCustomer.environment))
      .limit(1);
    return row?.userId;
  },

  linkCustomer: async (link) => {
    await db.insert(billingCustomer).values(link).onConflictDoNothing();
    const [row] = await db
      .select({ userId: billingCustomer.userId })
      .from(billingCustomer)
      .where(
        and(
          eq(billingCustomer.provider, link.provider),
          eq(billingCustomer.account, link.account),
          eq(billingCustomer.externalCustomerId, link.externalCustomerId),
          eq(billingCustomer.environment, link.environment),
        ),
      );
    if (row === undefined) throw new Error('subscriptions: the customer link was not saved.');
    return row.userId;
  },

  saveEvent: async (event) => {
    await db
      .insert(providerEvent)
      .values({ ...event, status: 'pending', attempts: 0, nextAttemptAt: event.receivedAt })
      .onConflictDoNothing({ target: [providerEvent.provider, providerEvent.externalEventId] });
  },

  leaseEvents: (now, leaseEnds, limit) => {
    const due = and(eq(providerEvent.status, 'pending'), lte(providerEvent.nextAttemptAt, now));
    const dueIds = db.select({ id: providerEvent.id }).from(providerEvent).where(due).orderBy(asc(providerEvent.nextAttemptAt)).limit(limit);
    return db
      .update(providerEvent)
      .set({ attempts: sql`${providerEvent.attempts} + 1`, nextAttemptAt: leaseEnds })
      .where(and(inArray(providerEvent.id, dueIds), due))
      .returning();
  },

  updateEvent: async (lease, values) => {
    await db.update(providerEvent).set(values).where(holds(lease));
  },

  pruneEvents: async (cutoff) => {
    await db.delete(providerEvent).where(lt(providerEvent.receivedAt, cutoff));
  },
}) satisfies Partial<Store>;
