import { and, eq, getTableColumns, inArray, is, isNull, or, sql, SQL } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';

import { billingCustomer, product, productEntitlement, providerProduct, purchase, purchaseEvent, syncLimit } from './schema/sqlite.js';
import { newId } from './schema/values.js';
import { grantSource, productRow } from './products.js';
import { inValues, notInValues } from './sqlite-lists.js';
import type { D1Database, HistoryLine, StoredPurchase, Store } from './store.js';
import { notGrantKeys, productColumns, purchaseColumns } from './store-columns.js';
import { mappingConflict, openGrantConflict, sqliteQueries } from './store-queries-sqlite.js';
import { stillStored, updateWhenChanged } from './upsert.js';

/**
 * D1 has no interactive transaction, but runs the statements of one `db.batch([...])` as one
 * transaction, in order, on one connection. So a write that reads and then writes on the other
 * dialects is here a batch whose statements carry their own guards: a conditional upsert or an
 * `UPDATE … WHERE <expected state> RETURNING`, then history lines that insert only `WHERE
 * changes() > 0`. SQLite's `changes()` is the row count of the statement run just before, so a
 * guard that changed nothing also keeps its lines out (an insert of no rows counts 0 too).
 */
const batch = async (db: D1Database, statements: BatchItem<'sqlite'>[]): Promise<unknown[]> =>
  db.batch(statements as [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]]);

/** D1 refuses a statement with more than 100 variables: a multi-row insert goes in chunks of rows. */
const chunks = <T>(rows: readonly T[], size: number): T[][] => {
  const parts: T[][] = [];
  for (let at = 0; at < rows.length; at += size) parts.push(rows.slice(at, at + size));
  return parts;
};

/** A history line, inserted only when the statement run just before it changed a row. */
const lineIfChanged = (db: D1Database, line: Omit<HistoryLine, 'state'> & { state: unknown }, purchaseId: string | SQL) =>
  // The columns of `purchase_event`, in the order of its table.
  db.insert(purchaseEvent).select(sql`select ${newId()}, ${purchaseId}, ${line.userId}, ${line.type}, ${is(line.state, SQL) ? line.state : sql.param(line.state, purchaseEvent.state)}, ${line.actorId}, ${line.reason},
      ${line.providerEventId}, ${sql.param(line.occurredAt, purchaseEvent.occurredAt)}, ${line.seq}
    where changes() > 0`);

/** A `purchase` row as the JSON a history snapshot holds: what `JSON.stringify` makes of the row Drizzle reads (instants as ISO strings, flags as booleans). */
const rowAsJson = sql.raw(
  `json_object(${Object.entries(getTableColumns(purchase))
    .map(([key, column]) => {
      const name = `"${column.name}"`;
      const value =
        column.dataType === 'date'
          ? `case when ${name} is null then null else strftime('%Y-%m-%dT%H:%M:%fZ', ${name} / 1000.0, 'unixepoch') end`
          : column.dataType === 'boolean'
            ? `case when ${name} is null then null when ${name} then json('true') else json('false') end`
            : column.dataType === 'json'
              ? `json(${name})`
              : name;
      return `'${key}', ${value}`;
    })
    .join(', ')})`,
);

/** The store on a D1 handle: the queries of the SQLite store, and every transaction as one batch. */
export const d1Store = (db: D1Database): Store => ({
  ...sqliteQueries(db),

  syncProducts: async (products) => {
    const keys = products.map((declared) => declared.key);
    const entitlements = products.flatMap((declared) => declared.entitlements.map((entitlement) => ({ id: newId(), key: declared.key, entitlement })));
    const grants = products.filter((declared) => declared.kind === 'grant').map((declared) => ({ id: newId(), key: declared.key }));
    const notGrants = notGrantKeys(products);
    await batch(db, [
      ...chunks(products, 15).map((part) =>
        db
          .insert(product)
          .values(
            part.map((declared) => ({
              key: declared.key,
              ...productRow(declared),
            })),
          )
          .onConflictDoUpdate({ target: product.key, ...updateWhenChanged(product, productColumns) }),
      ),
      db
        .update(product)
        .set({ active: false })
        .where(and(notInValues(product.key, keys), eq(product.active, true))),
      // The ids of the declared products are read inside the statements, by key.
      db
        .insert(productEntitlement)
        .select(sql`select j.value ->> 'id', p.id, j.value ->> 'entitlement' from json_each(${JSON.stringify(entitlements)}) j
        join product p on p.key = j.value ->> 'key' where true`)
        .onConflictDoNothing(),
      db
        .insert(providerProduct)
        .select(
          sql`select j.value ->> 'id', ${grantSource.provider}, ${grantSource.account}, j.value ->> 'key', p.id, null, null from json_each(${JSON.stringify(grants)}) j
        join product p on p.key = j.value ->> 'key' where true`,
        )
        .onConflictDoUpdate(mappingConflict),
      db
        .delete(providerProduct)
        .where(
          and(
            eq(providerProduct.provider, grantSource.provider),
            eq(providerProduct.account, grantSource.account),
            inValues(providerProduct.externalProductId, notGrants),
          ),
        ),
      // An entitlement a declared product no longer lists goes; an undeclared product keeps its own.
      db.delete(productEntitlement).where(
        sql`product_id in (select id from product where key in (select value from json_each(${JSON.stringify(keys)})))
          and not exists (
            select 1 from json_each(${JSON.stringify(entitlements)}) j join product p on p.key = j.value ->> 'key'
            where p.id = product_entitlement.product_id and j.value ->> 'entitlement' = product_entitlement.entitlement)`,
      ),
    ]);
  },

  saveMappings: async (mappings) => {
    if (mappings.length === 0) return;
    await batch(
      db,
      chunks(mappings, 15).map((part) => db.insert(providerProduct).values(part).onConflictDoUpdate(mappingConflict)),
    );
  },

  savePurchase: async (link, values, lines, stored, notifiedAt) => {
    const { set, setWhere } = updateWhenChanged(purchase, purchaseColumns);
    const rowId = sql`(select id from purchase where provider = ${values.provider} and account = ${values.account} and environment = ${values.environment} and external_id = ${values.externalId})`;
    const results = await batch(db, [
      db
        .insert(billingCustomer)
        .values(link)
        .onConflictDoUpdate({
          target: [billingCustomer.provider, billingCustomer.account, billingCustomer.externalCustomerId, billingCustomer.environment],
          ...updateWhenChanged(billingCustomer, ['userId']),
        }),
      db
        .insert(purchase)
        .values({ ...values, accessChangeNotifiedAt: notifiedAt ?? null })
        .onConflictDoUpdate({
          target: [purchase.provider, purchase.account, purchase.environment, purchase.externalId],
          set: notifiedAt === undefined ? set : { ...set, accessChangeNotifiedAt: notifiedAt },
          setWhere: sql`${setWhere} and ${stillStored(purchase, purchaseColumns, stored)}`,
        })
        .returning({ id: purchase.id }),
      ...lines.map((line) => lineIfChanged(db, line, rowId)),
    ]);
    return (results[1] as { id: string }[]).length > 0;
  },

  saveMiss: async (stored, values, line) => {
    const results = await batch(db, [
      db
        .update(purchase)
        .set(values)
        .where(and(eq(purchase.id, stored.id), isNull(purchase.endedAt), stillStored(purchase, [...purchaseColumns, 'missingSince'], stored)))
        .returning({ id: purchase.id }),
      ...(line === undefined ? [] : [lineIfChanged(db, line, stored.id)]),
    ]);
    return (results[0] as { id: string }[]).length > 0;
  },

  saveGrant: async (values, line) => {
    const open = sql`user_id = ${values.userId} and provider = ${values.provider} and external_product_id = ${values.externalProductId} and ended_at is null`;
    const [saved] = await batch(db, [
      db
        .insert(purchase)
        .values(values)
        .onConflictDoUpdate({ ...openGrantConflict, set: { accessEndsAt: values.accessEndsAt } })
        .returning(),
      // The snapshot is the row as the upsert left it, built inside the statement.
      lineIfChanged(db, { ...line, state: sql`(select ${rowAsJson} from purchase where ${open})` }, sql`(select id from purchase where ${open})`),
    ]);
    const [row] = saved as StoredPurchase[];
    if (row === undefined) throw new Error('subscriptions: the grant was not saved.');
    return row;
  },

  endGrant: async (stored, values, line) => {
    const results = await batch(db, [
      db
        .update(purchase)
        .set(values)
        .where(and(eq(purchase.id, stored.id), isNull(purchase.endedAt), stillStored(purchase, ['accessEndsAt'], stored)))
        .returning({ id: purchase.id }),
      lineIfChanged(db, line, stored.id),
    ]);
    return (results[0] as { id: string }[]).length > 0;
  },

  deleteUserData: async (userId) => {
    const rows = db.select({ id: purchase.id }).from(purchase).where(eq(purchase.userId, userId));
    await batch(db, [
      db.delete(purchaseEvent).where(or(eq(purchaseEvent.userId, userId), inArray(purchaseEvent.purchaseId, rows))),
      db.delete(purchase).where(eq(purchase.userId, userId)),
      db.delete(billingCustomer).where(eq(billingCustomer.userId, userId)),
      db.delete(syncLimit).where(eq(syncLimit.userId, userId)),
    ]);
  },
});
