import { and, asc, eq, inArray, lt, lte, notInArray, sql } from 'drizzle-orm';

import {
  billingCustomer,
  product,
  productEntitlement,
  providerEvent,
  providerProduct,
  purchase,
  purchaseEvent,
} from './schema/postgres.js';
import { postgresAccessQueries } from './store-access-postgres.js';
import { postgresAdminQueries } from './store-admin-postgres.js';
import { postgresSyncQueries } from './store-sync-postgres.js';
import type { PostgresDatabase, Store } from './store.js';
import { grantSource, productRow } from './products.js';
import { grantMappings, notGrantKeys, purchaseColumns, productColumns } from './store-columns.js';
import { stillStored, updateWhenChanged } from './upsert.js';

/** The event is still `pending` under the lease its run took. */
const holds = (lease: { id: string; leaseEnds: Date }) =>
  and(eq(providerEvent.id, lease.id), eq(providerEvent.status, 'pending'), eq(providerEvent.nextAttemptAt, lease.leaseEnds));

/** A mapping upsert: it changes only the product a provider's product id maps to, never its price. */
const mappingConflict = {
  target: [providerProduct.provider, providerProduct.account, providerProduct.externalProductId],
  ...updateWhenChanged(providerProduct, ['productId']),
};

export const postgresStore = (db: PostgresDatabase): Store => ({
  ...postgresAccessQueries(db),
  ...postgresAdminQueries(db),
  ...postgresSyncQueries(db),
  syncProducts: async (products) => {
    const keys = products.map((declared) => declared.key);
    await db.transaction(async (tx) => {
      if (products.length > 0) {
        await tx
          .insert(product)
          .values(
            products.map((declared) => ({
              key: declared.key,
              ...productRow(declared),
            })),
          )
          .onConflictDoUpdate({ target: product.key, ...updateWhenChanged(product, productColumns) });
      }
      await tx
        .update(product)
        .set({ active: false })
        .where(and(notInArray(product.key, keys), eq(product.active, true)));

      const stored = await tx.select({ id: product.id, key: product.key }).from(product).where(inArray(product.key, keys));
      const entitlements = stored.flatMap(({ id, key }) =>
        (products.find((declared) => declared.key === key)?.entitlements ?? []).map((entitlement) => ({
          productId: id,
          entitlement,
        })),
      );
      if (entitlements.length > 0) {
        await tx.insert(productEntitlement).values(entitlements).onConflictDoNothing();
      }
      const grants = grantMappings(products, stored);
      if (grants.length > 0) {
        await tx.insert(providerProduct).values(grants).onConflictDoUpdate(mappingConflict);
      }
      const notGrants = notGrantKeys(products);
      if (notGrants.length > 0) {
        await tx
          .delete(providerProduct)
          .where(
            and(
              eq(providerProduct.provider, grantSource.provider),
              eq(providerProduct.account, grantSource.account),
              inArray(providerProduct.externalProductId, notGrants),
            ),
          );
      }
      for (const { id, key } of stored) {
        const declared = products.find((candidate) => candidate.key === key)?.entitlements ?? [];
        await tx
          .delete(productEntitlement)
          .where(and(eq(productEntitlement.productId, id), notInArray(productEntitlement.entitlement, [...declared])));
      }
    });
  },

  saveMappings: async (mappings) => {
    await db.insert(providerProduct).values([...mappings]).onConflictDoUpdate(mappingConflict);
  },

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
      .where(
        and(
          eq(providerProduct.provider, provider),
          eq(providerProduct.account, account),
          inArray(providerProduct.externalProductId, [...externalProductIds]),
        ),
      );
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

  savePurchase: (link, values, lines, stored, notifiedAt) =>
    db.transaction(async (tx) => {
      await tx
        .insert(billingCustomer)
        .values(link)
        .onConflictDoUpdate({
          target: [billingCustomer.provider, billingCustomer.account, billingCustomer.externalCustomerId, billingCustomer.environment],
          ...updateWhenChanged(billingCustomer, ['userId']),
        });
      const { set, setWhere } = updateWhenChanged(purchase, purchaseColumns);
      const [changed] = await tx
        .insert(purchase)
        .values({ ...values, accessChangeNotifiedAt: notifiedAt ?? null })
        .onConflictDoUpdate({
          target: [purchase.provider, purchase.account, purchase.environment, purchase.externalId],
          set: notifiedAt === undefined ? set : { ...set, accessChangeNotifiedAt: notifiedAt },
          setWhere: sql`${setWhere} and ${stillStored(purchase, purchaseColumns, stored)}`,
        })
        .returning({ id: purchase.id });
      if (changed === undefined) return false;
      if (lines.length > 0) await tx.insert(purchaseEvent).values(lines.map((line) => ({ ...line, purchaseId: changed.id })));
      return true;
    }),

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
});
