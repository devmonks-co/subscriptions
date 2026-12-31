import { and, count, desc, eq, getTableColumns, gte, isNotNull, isNull, lte } from 'drizzle-orm';

import { product, providerProduct, purchase, purchaseEvent } from './schema/sqlite.js';
import { mapsPurchase } from './store-access-sqlite.js';
import { inValues } from './sqlite-lists.js';
import type { HistoryFilter, PurchaseFilter, SqliteQueryDatabase, Store } from './store.js';

type AdminQueries = Pick<Store, 'adminPurchases' | 'historyOfPurchases' | 'historyLog'>;

/** A history line without its snapshot. */
const lineColumns = {
  id: purchaseEvent.id,
  purchaseId: purchaseEvent.purchaseId,
  userId: purchaseEvent.userId,
  type: purchaseEvent.type,
  actorId: purchaseEvent.actorId,
  reason: purchaseEvent.reason,
  providerEventId: purchaseEvent.providerEventId,
  occurredAt: purchaseEvent.occurredAt,
  seq: purchaseEvent.seq,
};

const newestLines = [desc(purchaseEvent.occurredAt), desc(purchaseEvent.seq), desc(purchaseEvent.id)];

const purchaseWhere = (filter: PurchaseFilter) =>
  and(
    filter.userId === undefined ? undefined : eq(purchase.userId, filter.userId),
    filter.provider === undefined ? undefined : eq(purchase.provider, filter.provider),
    filter.channel === undefined ? undefined : eq(purchase.channel, filter.channel),
    filter.productKey === undefined ? undefined : eq(product.key, filter.productKey),
    filter.live === undefined ? undefined : filter.live ? isNull(purchase.endedAt) : isNotNull(purchase.endedAt),
  );

const historyWhere = (filter: HistoryFilter) =>
  and(
    filter.userId === undefined ? undefined : eq(purchaseEvent.userId, filter.userId),
    filter.type === undefined ? undefined : eq(purchaseEvent.type, filter.type),
    filter.from === undefined ? undefined : gte(purchaseEvent.occurredAt, filter.from),
    filter.to === undefined ? undefined : lte(purchaseEvent.occurredAt, filter.to),
  );

export const sqliteAdminQueries = (db: SqliteQueryDatabase): AdminQueries => ({
  adminPurchases: async (filter, { limit, offset }) => {
    const where = purchaseWhere(filter);
    const rows = await db
      .select({ ...getTableColumns(purchase), productKey: product.key })
      .from(purchase)
      .leftJoin(providerProduct, mapsPurchase)
      .leftJoin(product, eq(product.id, providerProduct.productId))
      .where(where)
      .orderBy(desc(purchase.createdAt), desc(purchase.id))
      .limit(limit)
      .offset(offset);
    const [total] = await db
      .select({ total: count() })
      .from(purchase)
      .leftJoin(providerProduct, mapsPurchase)
      .leftJoin(product, eq(product.id, providerProduct.productId))
      .where(where);
    return { rows, total: total?.total ?? 0 };
  },

  historyOfPurchases: async (ids) => {
    if (ids.length === 0) return [];
    return db
      .select(lineColumns)
      .from(purchaseEvent)
      .where(inValues(purchaseEvent.purchaseId, ids))
      .orderBy(...newestLines);
  },

  historyLog: async (filter, { limit, offset }) => {
    const where = historyWhere(filter);
    const lines = await db
      .select({ ...lineColumns, provider: purchase.provider, channel: purchase.channel, productKey: product.key })
      .from(purchaseEvent)
      .innerJoin(purchase, eq(purchase.id, purchaseEvent.purchaseId))
      .leftJoin(providerProduct, mapsPurchase)
      .leftJoin(product, eq(product.id, providerProduct.productId))
      .where(where)
      .orderBy(...newestLines)
      .limit(limit)
      .offset(offset);
    const [total] = await db
      .select({ total: count() })
      .from(purchaseEvent)
      .innerJoin(purchase, eq(purchase.id, purchaseEvent.purchaseId))
      .where(where);
    return { lines, total: total?.total ?? 0 };
  },
});
