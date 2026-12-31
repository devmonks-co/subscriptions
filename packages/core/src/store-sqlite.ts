import { and, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';

import {
  billingCustomer,
  product,
  productEntitlement,
  providerProduct,
  purchase,
  purchaseEvent,
  syncLimit,
} from './schema/sqlite.js';
import { mappingConflict, openGrantConflict, sqliteQueries } from './store-queries-sqlite.js';
import type { SqliteDatabase, Store } from './store.js';
import { grantSource, productRow } from './products.js';
import { grantMappings, notGrantKeys, purchaseColumns, productColumns } from './store-columns.js';
import { stillStored, updateWhenChanged } from './upsert.js';

/** The queries that need a transaction, run in `better-sqlite3`'s synchronous one. */
const transactions = (db: SqliteDatabase): Pick<Store, 'syncProducts' | 'saveMappings' | 'savePurchase' | 'saveMiss' | 'saveGrant' | 'endGrant' | 'deleteUserData'> => ({
  syncProducts: (products) => {
    const keys = products.map((declared) => declared.key);
    db.transaction((tx) => {
      if (products.length > 0) {
        tx.insert(product)
          .values(
            products.map((declared) => ({
              key: declared.key,
              ...productRow(declared),
            })),
          )
          .onConflictDoUpdate({ target: product.key, ...updateWhenChanged(product, productColumns) })
          .run();
      }
      tx.update(product)
        .set({ active: false })
        .where(and(notInArray(product.key, keys), eq(product.active, true)))
        .run();

      const stored = tx.select({ id: product.id, key: product.key }).from(product).where(inArray(product.key, keys)).all();
      const entitlements = stored.flatMap(({ id, key }) =>
        (products.find((declared) => declared.key === key)?.entitlements ?? []).map((entitlement) => ({
          productId: id,
          entitlement,
        })),
      );
      if (entitlements.length > 0) {
        tx.insert(productEntitlement).values(entitlements).onConflictDoNothing().run();
      }
      const grants = grantMappings(products, stored);
      if (grants.length > 0) {
        tx.insert(providerProduct).values(grants).onConflictDoUpdate(mappingConflict).run();
      }
      const notGrants = notGrantKeys(products);
      if (notGrants.length > 0) {
        tx.delete(providerProduct)
          .where(
            and(
              eq(providerProduct.provider, grantSource.provider),
              eq(providerProduct.account, grantSource.account),
              inArray(providerProduct.externalProductId, notGrants),
            ),
          )
          .run();
      }
      for (const { id, key } of stored) {
        const declared = products.find((candidate) => candidate.key === key)?.entitlements ?? [];
        tx.delete(productEntitlement)
          .where(and(eq(productEntitlement.productId, id), notInArray(productEntitlement.entitlement, [...declared])))
          .run();
      }
    });
    return Promise.resolve();
  },

  saveMappings: async (mappings) => {
    await db.insert(providerProduct).values([...mappings]).onConflictDoUpdate(mappingConflict);
  },

  savePurchase: (link, values, lines, stored, notifiedAt) =>
    Promise.resolve(
      db.transaction((tx) => {
        tx.insert(billingCustomer)
          .values(link)
          .onConflictDoUpdate({
            target: [billingCustomer.provider, billingCustomer.account, billingCustomer.externalCustomerId, billingCustomer.environment],
            ...updateWhenChanged(billingCustomer, ['userId']),
          })
          .run();
        const { set, setWhere } = updateWhenChanged(purchase, purchaseColumns);
        const [changed] = tx
          .insert(purchase)
          .values({ ...values, accessChangeNotifiedAt: notifiedAt ?? null })
          .onConflictDoUpdate({
            target: [purchase.provider, purchase.account, purchase.environment, purchase.externalId],
            set: notifiedAt === undefined ? set : { ...set, accessChangeNotifiedAt: notifiedAt },
            setWhere: sql`${setWhere} and ${stillStored(purchase, purchaseColumns, stored)}`,
          })
          .returning({ id: purchase.id })
          .all();
        if (changed === undefined) return false;
        if (lines.length > 0) tx.insert(purchaseEvent).values(lines.map((line) => ({ ...line, purchaseId: changed.id }))).run();
        return true;
      }),
    ),


  saveMiss: (stored, values, line) =>
    Promise.resolve(
      db.transaction((tx) => {
        const saved = tx
          .update(purchase)
          .set(values)
          .where(
            and(
              eq(purchase.id, stored.id),
              isNull(purchase.endedAt),
              stillStored(purchase, [...purchaseColumns, 'missingSince'], stored),
            ),
          )
          .returning({ id: purchase.id })
          .all();
        if (saved.length === 0) return false;
        if (line !== undefined) {
          tx.insert(purchaseEvent)
            .values({ ...line, purchaseId: stored.id })
            .run();
        }
        return true;
      }),
    ),

  saveGrant: (values, line) =>
    Promise.resolve(
      db.transaction((tx) => {
        const row = tx
          .insert(purchase)
          .values(values)
          .onConflictDoUpdate({ ...openGrantConflict, set: { accessEndsAt: values.accessEndsAt } })
          .returning()
          .get();
        tx.insert(purchaseEvent)
          .values({ ...line, state: row, purchaseId: row.id })
          .run();
        return row;
      }),
    ),

  endGrant: (stored, values, line) =>
    Promise.resolve(
      db.transaction((tx) => {
        const ended = tx
          .update(purchase)
          .set(values)
          .where(and(eq(purchase.id, stored.id), isNull(purchase.endedAt), stillStored(purchase, ['accessEndsAt'], stored)))
          .returning({ id: purchase.id })
          .all();
        if (ended.length === 0) return false;
        tx.insert(purchaseEvent)
          .values({ ...line, purchaseId: stored.id })
          .run();
        return true;
      }),
    ),

  deleteUserData: (userId) => {
    db.transaction((tx) => {
      const rows = tx.select({ id: purchase.id }).from(purchase).where(eq(purchase.userId, userId));
      tx.delete(purchaseEvent)
        .where(or(eq(purchaseEvent.userId, userId), inArray(purchaseEvent.purchaseId, rows)))
        .run();
      tx.delete(purchase).where(eq(purchase.userId, userId)).run();
      tx.delete(billingCustomer).where(eq(billingCustomer.userId, userId)).run();
      tx.delete(syncLimit).where(eq(syncLimit.userId, userId)).run();
    });
    return Promise.resolve();
  },
});

export const sqliteStore = (db: SqliteDatabase): Store => ({ ...sqliteQueries(db), ...transactions(db) });
