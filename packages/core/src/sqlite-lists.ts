import { sql, type AnyColumn, type SQL } from 'drizzle-orm';

import type { ExternalProduct } from './store.js';

/**
 * `column in (…values)` as one bound variable, a JSON array that `json_each` reads: D1 refuses a
 * statement with more than 100 variables, whatever the length of the list.
 */
export const inValues = (column: AnyColumn, values: readonly string[]): SQL =>
  sql`${column} in (select value from json_each(${JSON.stringify(values)}))`;

/** `column not in (…values)`, as one variable. */
export const notInValues = (column: AnyColumn, values: readonly string[]): SQL =>
  sql`${column} not in (select value from json_each(${JSON.stringify(values)}))`;

/** The purchase row's provider product is one of these, as one variable. */
export const isExternalProductOf = (
  columns: { provider: AnyColumn; account: AnyColumn; externalProductId: AnyColumn },
  products: readonly ExternalProduct[],
): SQL =>
  sql`(${columns.provider}, ${columns.account}, ${columns.externalProductId}) in (select value ->> 0, value ->> 1, value ->> 2 from json_each(${JSON.stringify(
    products.map((external) => [external.provider, external.account, external.externalProductId]),
  )}))`;
