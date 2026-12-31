import { getTableColumns, sql, type SQL, type Table } from 'drizzle-orm';

type ColumnKey<T extends Table> = keyof T['_']['columns'] & string;

const columnOf = <T extends Table>(table: T, key: ColumnKey<T>) => {
  const column = getTableColumns(table)[key];
  if (column === undefined) throw new Error(`No column ${key} in ${table._.name}`);
  return column;
};

/**
 * The `DO UPDATE` part of a conditional upsert, the same SQL on Postgres and SQLite: set these
 * columns from `excluded`, and only when one of them differs (null-safe).
 */
export const updateWhenChanged = <T extends Table>(table: T, keys: readonly ColumnKey<T>[]) => {
  const set: Record<string, SQL> = {};
  const differs: SQL[] = [];
  for (const key of keys) {
    const column = columnOf(table, key);
    const excluded = sql`excluded.${sql.identifier(column.name)}`;
    set[key] = excluded;
    differs.push(sql`${column} is distinct from ${excluded}`);
  }
  return { set, setWhere: sql`(${sql.join(differs, sql` or `)})` };
};

/**
 * True while the row still holds `stored`'s values in these columns (null-safe); false when there
 * was no stored row. Guards a conditional write against a row another write changed meanwhile.
 */
export const stillStored = <T extends Table>(
  table: T,
  keys: readonly ColumnKey<T>[],
  stored: Partial<Record<ColumnKey<T>, unknown>> | undefined,
) => {
  if (stored === undefined) return sql`false`;
  const same = keys.map((key) => {
    const column = columnOf(table, key);
    return sql`${column} is not distinct from ${sql.param(stored[key], column)}`;
  });
  return sql`(${sql.join(same, sql` and `)})`;
};
