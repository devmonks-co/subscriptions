import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { betterAuth, type BetterAuthOptions, type BetterAuthPlugin } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { migrate as migrateD1 } from 'drizzle-orm/d1/migrator';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { migrate as migrateSqlite } from 'drizzle-orm/better-sqlite3/migrator';
import { drizzle as drizzlePostgres } from 'drizzle-orm/node-postgres';
import { migrate as migratePostgres } from 'drizzle-orm/node-postgres/migrator';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { Miniflare } from 'miniflare';
import pg from 'pg';
import { afterAll, afterEach, beforeEach, describe, inject } from 'vitest';

import * as postgresTables from '../../src/schema/postgres.js';
import * as sqliteTables from '../../src/schema/sqlite.js';

/** A row of `sqlite_master` or of a `pragma` that lists tables, columns or indexes (each query fills the fields it has). */
interface CatalogRow {
  name: string;
  seqno: number;
  unique: number;
  origin: string;
}

/** The part of a D1 binding the tests use (the Workers types are not a dependency). */
interface D1Binding {
  prepare: (query: string) => { all: () => Promise<{ results: CatalogRow[] }> };
  batch: (statements: unknown[]) => Promise<unknown>;
}

type DialectDatabase = pg.Pool | Database.Database | D1Binding;

/** Better Auth options a test block sets beside the defaults (its user id format, for example). */
type ExtraAuthOptions = Pick<BetterAuthOptions, 'advanced'>;

const authOptions = <Plugins extends BetterAuthPlugin[]>(database: DialectDatabase, plugins: Plugins, extra: ExtraAuthOptions) =>
  ({
    ...extra,
    database,
    secret: 'test-secret-that-is-at-least-32-characters',
    baseURL: 'http://localhost:3000',
    emailAndPassword: { enabled: true },
    plugins,
  }) satisfies BetterAuthOptions;

/** A Better Auth instance, its tables created by Better Auth's own migrator, its plugins started. */
const createAuth = async <Plugins extends BetterAuthPlugin[]>(database: DialectDatabase, plugins: Plugins, extra: ExtraAuthOptions = {}) => {
  const options = authOptions(database, plugins, extra);
  const { runMigrations } = await getMigrations(options);
  await runMigrations();
  const auth = betterAuth(options);
  await auth.$context;
  return auth;
};

type Tables = typeof postgresTables;
type TableName = keyof Tables;
type Row<Name extends TableName> = Tables[Name]['$inferSelect'];
type NewRow<Name extends TableName> = Tables[Name]['$inferInsert'];

/** Reads and seeds the core's tables the same way on every dialect. */
interface TableAccess {
  rows: <Name extends TableName>(name: Name) => Promise<Row<Name>[]>;
  insert: <Name extends TableName>(name: Name, values: NewRow<Name>) => Promise<void>;
}

type CoreDatabase = ReturnType<typeof drizzlePostgres> | ReturnType<typeof drizzleSqlite> | ReturnType<typeof drizzleD1>;

type Auth = Awaited<ReturnType<typeof createAuth<[]>>>;

/** What the database holds, read from its own catalog: the same shape on every dialect. */
interface Catalog {
  /** Each table's column names, sorted. */
  columns: Record<string, string[]>;
  /** Each unique index as `table(column, …)`, sorted; primary keys left out. */
  uniqueKeys: string[];
  /** Each other index as `name: table(column, …)`, sorted: two partial indexes may share their columns. */
  indexes: string[];
  /** Enum types (Postgres has them; SQLite never does). */
  enumTypes: string[];
}

const indexName = (table: string, columns: readonly string[]) => `${table}(${columns.join(', ')})`;

const sorted = (catalog: Catalog): Catalog => ({
  columns: Object.fromEntries(Object.entries(catalog.columns).map(([table, names]) => [table, names.toSorted()])),
  uniqueKeys: catalog.uniqueKeys.toSorted(),
  indexes: catalog.indexes.toSorted(),
  enumTypes: catalog.enumTypes.toSorted(),
});

export interface DialectContext {
  /** The raw client Better Auth runs on: a `pg` pool, a `better-sqlite3` database or a D1 binding. */
  database: DialectDatabase;
  /** A Better Auth instance with no plugin. */
  auth: Auth;
  /** The Drizzle handle a project passes to the core, with the core's migrations applied. */
  db: CoreDatabase;
  tables: TableAccess;
  catalog: () => Promise<Catalog>;
  /** Runs one raw statement. */
  run: (statement: string) => Promise<void>;
  /** Starts another Better Auth instance with these plugins on the same database. */
  startAuth: <Plugins extends BetterAuthPlugin[]>(plugins: Plugins) => ReturnType<typeof createAuth<Plugins>>;
}

interface Opened {
  database: DialectDatabase;
  db: CoreDatabase;
  tables: TableAccess;
  catalog: () => Promise<Catalog>;
  run: (statement: string) => Promise<void>;
  close: () => Promise<void>;
}

interface Dialect {
  name: string;
  open: () => Promise<Opened>;
  /** Frees what every test of the block shared. */
  dispose?: () => Promise<void>;
}

const migrationsFolder = (dialect: string) =>
  fileURLToPath(new URL(`../../migrations/${dialect}`, import.meta.url));

const openPostgres = async (): Promise<Opened> => {
  const serverUrl = inject('postgresUrl');
  const databaseName = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  await admin.end();

  const url = new URL(serverUrl);
  url.pathname = `/${databaseName}`;
  const database = new pg.Pool({ connectionString: url.toString() });
  const db = drizzlePostgres(database);
  await migratePostgres(db, { migrationsFolder: migrationsFolder('postgres') });

  const table = (name: TableName): PgTable => postgresTables[name];
  return {
    database,
    db,
    tables: {
      rows: async (name) => (await db.select().from(table(name))) as Row<typeof name>[],
      insert: async (name, values) => {
        await db.insert(table(name)).values(values);
      },
    },
    catalog: async () => {
      const columns: Catalog['columns'] = {};
      const { rows: columnRows } = await database.query<{ table_name: string; column_name: string }>(
        `select table_name, column_name from information_schema.columns where table_schema = 'public'`,
      );
      for (const { table_name, column_name } of columnRows) (columns[table_name] ??= []).push(column_name);
      const { rows: indexRows } = await database.query<{ index_name: string; table_name: string; columns: string[]; is_unique: boolean }>(
        `select c.relname as index_name, t.relname as table_name, i.indisunique as is_unique,
           array(select a.attname from unnest(i.indkey) with ordinality k(attnum, n)
                 join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum order by k.n)::text[] as columns
         from pg_index i join pg_class t on t.oid = i.indrelid join pg_class c on c.oid = i.indexrelid
           join pg_namespace s on s.oid = t.relnamespace
         where s.nspname = 'public' and not i.indisprimary`,
      );
      const { rows: enumRows } = await database.query<{ typname: string }>(`select typname from pg_type where typtype = 'e'`);
      return sorted({
        columns,
        uniqueKeys: indexRows.filter((row) => row.is_unique).map((row) => indexName(row.table_name, row.columns)),
        indexes: indexRows.filter((row) => !row.is_unique).map((row) => `${row.index_name}: ${indexName(row.table_name, row.columns)}`),
        enumTypes: enumRows.map((row) => row.typname),
      });
    },
    run: async (statement) => {
      await database.query(statement);
    },
    close: () => database.end(),
  };
};

const openSqlite = (): Promise<Opened> => {
  const database = new Database(':memory:');
  const db = drizzleSqlite(database);
  migrateSqlite(db, { migrationsFolder: migrationsFolder('sqlite') });

  const table = (name: TableName): SQLiteTable => sqliteTables[name];
  return Promise.resolve({
    database,
    db,
    tables: {
      rows: (name) => Promise.resolve(db.select().from(table(name)).all() as Row<typeof name>[]),
      insert: (name, values) => {
        db.insert(table(name)).values(values).run();
        return Promise.resolve();
      },
    },
    catalog: () => {
      const columns: Catalog['columns'] = {};
      const uniqueKeys: string[] = [];
      const indexes: string[] = [];
      const tableNames = database
        .prepare<[], { name: string }>(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`)
        .all();
      for (const { name } of tableNames) {
        columns[name] = (database.pragma(`table_info("${name}")`) as { name: string }[]).map((column) => column.name);
        for (const index of database.pragma(`index_list("${name}")`) as { name: string; unique: number; origin: string }[]) {
          if (index.origin === 'pk') continue;
          const indexColumns = (database.pragma(`index_info("${index.name}")`) as { seqno: number; name: string }[])
            .sort((a, b) => a.seqno - b.seqno)
            .map((column) => column.name);
          if (index.unique === 1) uniqueKeys.push(indexName(name, indexColumns));
          else indexes.push(`${index.name}: ${indexName(name, indexColumns)}`);
        }
      }
      return Promise.resolve(sorted({ columns, uniqueKeys, indexes, enumTypes: [] }));
    },
    run: (statement) => {
      database.exec(statement);
      return Promise.resolve();
    },
    close: () => {
      database.close();
      return Promise.resolve();
    },
  });
};

/** Miniflare's local D1 (workerd's own SQLite): one runtime per test file, its database emptied before each test. */
let miniflare: Miniflare | undefined;

const openD1 = async (): Promise<Opened> => {
  miniflare ??= new Miniflare({
    modules: true,
    script: 'export default { fetch: () => new Response() };',
    d1Databases: { DB: 'subscriptions-core-test' },
  });
  const database = (await miniflare.getD1Database('DB')) as D1Binding;
  const all = async (statement: string) => (await database.prepare(statement).all()).results;
  const tablesQuery = `select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '_cf_%'`;
  const leftovers = await all(tablesQuery);
  await database.batch(['pragma foreign_keys = off', ...leftovers.map(({ name }) => `drop table "${name}"`)].map((statement) => database.prepare(statement)));
  const db = drizzleD1(database);
  await migrateD1(db, { migrationsFolder: migrationsFolder('sqlite') });

  const table = (name: TableName): SQLiteTable => sqliteTables[name];
  return {
    database,
    db,
    tables: {
      rows: async (name) => (await db.select().from(table(name))) as Row<typeof name>[],
      insert: async (name, values) => {
        await db.insert(table(name)).values(values);
      },
    },
    catalog: async () => {
      const columns: Catalog['columns'] = {};
      const uniqueKeys: string[] = [];
      const indexes: string[] = [];
      for (const row of await all(tablesQuery)) {
        const { name } = row;
        columns[name] = (await all(`pragma table_info("${name}")`)).map((column) => column.name);
        for (const index of await all(`pragma index_list("${name}")`)) {
          if (index.origin === 'pk') continue;
          const indexLabel = index.name;
          const indexColumns = (await all(`pragma index_info("${indexLabel}")`))
            .toSorted((a, b) => a.seqno - b.seqno)
            .map((column) => column.name);
          if (index.unique === 1) uniqueKeys.push(indexName(name, indexColumns));
          else indexes.push(`${indexLabel}: ${indexName(name, indexColumns)}`);
        }
      }
      return sorted({ columns, uniqueKeys, indexes, enumTypes: [] });
    },
    run: async (statement) => {
      await all(statement);
    },
    close: () => Promise.resolve(),
  };
};

const dialects: Dialect[] = [
  { name: 'postgres', open: openPostgres },
  { name: 'sqlite', open: openSqlite },
  {
    name: 'd1',
    open: openD1,
    dispose: async () => {
      await miniflare?.dispose();
      miniflare = undefined;
    },
  },
];

/**
 * Registers the tests in `body` once per dialect. Each test gets an empty database of its own
 * with the core's migrations applied, and a Better Auth instance on it; `context()` returns
 * them inside a test. `auth` options apply to every Better Auth instance of the block, the first
 * one too, so Better Auth's migrator creates its tables with them.
 */
export const describeEachDialect = (body: (context: () => DialectContext) => void, auth: ExtraAuthOptions = {}) => {
  describe.each(dialects)('$name', (dialect) => {
    let current: DialectContext | undefined;
    let close: (() => Promise<void>) | undefined;

    afterAll(() => dialect.dispose?.());

    beforeEach(async () => {
      const { database, db, tables, catalog, run, close: closeDatabase } = await dialect.open();
      close = closeDatabase;
      current = {
        database,
        auth: await createAuth(database, [], auth),
        db,
        tables,
        catalog,
        run,
        startAuth: (plugins) => createAuth(database, plugins, auth),
      };
    });

    afterEach(async () => {
      await close?.();
      current = undefined;
      close = undefined;
    });

    body(() => {
      if (current === undefined) throw new Error('The dialect context exists only inside a test.');
      return current;
    });
  });
};
