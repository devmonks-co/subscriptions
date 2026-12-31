import { is } from 'drizzle-orm';
import { PgDatabase, type PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { DrizzleD1Database } from 'drizzle-orm/d1';
import { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';

import type { ProductDeclaration } from './products.js';
import type { product, providerEvent, providerProduct, purchase, purchaseEvent } from './schema/postgres.js';
import { d1Store } from './store-d1.js';
import { postgresStore } from './store-postgres.js';
import { sqliteStore } from './store-sqlite.js';

export type PostgresDatabase = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;
export type SqliteDatabase = BaseSQLiteDatabase<'sync', unknown, Record<string, unknown>>;

export type D1Database = DrizzleD1Database<Record<string, unknown>>;

/** Either SQLite handle: the queries that only await a builder run on both. */
export type SqliteQueryDatabase = BaseSQLiteDatabase<'sync' | 'async', unknown, Record<string, unknown>>;

/** The project's Drizzle handle: Postgres, SQLite with a synchronous driver (`better-sqlite3`), or Cloudflare D1. */
export type SubscriptionsDatabase = PostgresDatabase | SqliteDatabase | D1Database;

export type StoredPurchase = typeof purchase.$inferSelect;

/** The `purchase` columns the writer sets. */
export type PurchaseValues = Omit<StoredPurchase, 'missingSince' | 'accessChangeNotifiedAt' | 'checkedAt' | 'createdAt'>;

type PurchaseKey = Pick<StoredPurchase, 'provider' | 'account' | 'environment' | 'externalId'>;

export type HistoryLine = Omit<typeof purchaseEvent.$inferSelect, 'id' | 'purchaseId'>;

/** A `provider_product` row with the key and state of its product. */
export type ProviderProductRow = typeof providerProduct.$inferSelect & { productKey: string; active: boolean };

type ProductKind = (typeof product.$inferSelect)['kind'];

export type StoredEvent = typeof providerEvent.$inferSelect;

/** A webhook event as the route saves it. */
type NewEvent = Pick<StoredEvent, 'provider' | 'externalEventId' | 'payload' | 'receivedAt'>;

/** A provider's product id in one provider account. */
export interface ExternalProduct {
  provider: string;
  account: string;
  externalProductId: string;
}

/** What a catalog write may change: products by id, and mappings by the provider's product id. */
export interface CatalogChange {
  productIds: readonly string[];
  externalProducts: readonly ExternalProduct[];
}

/** A row that may be due for a read, with its customer link. */
export type DueCandidate = CustomerLink & Pick<StoredPurchase, 'id' | 'accessEndsAt' | 'checkedAt' | 'missingSince'>;

/** The columns that end a row now; `access_change_notified_at` only when the end takes access away. */
export type EndValues = Pick<StoredPurchase, 'endedAt' | 'accessEndsAt'> & Partial<Pick<StoredPurchase, 'accessChangeNotifiedAt'>>;

/** The columns a missed read changes: when the row went missing, and the end when the miss ends it. */
type MissValues = Pick<StoredPurchase, 'missingSince'> & Partial<EndValues & Pick<StoredPurchase, 'endReason'>>;

/** What the admin purchase list filters on; each field given narrows it ("and"). */
export interface PurchaseFilter {
  userId?: string | undefined;
  provider?: string | undefined;
  channel?: StoredPurchase['channel'] | undefined;
  productKey?: string | undefined;
  /** True: not ended; false: ended. */
  live?: boolean | undefined;
}

/** What the history log filters on; `from` and `to` bound `occurred_at`, both included. */
export interface HistoryFilter {
  /** The user the line names: the user of its time. */
  userId?: string | undefined;
  type?: HistoryLine['type'] | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
}

interface Page {
  limit: number;
  offset: number;
}

/** A history line as the admin reads it: without its snapshot. */
type HistoryEntry = Omit<typeof purchaseEvent.$inferSelect, 'state'>;

/** A purchase row with the key of the product it is mapped to, else null. */
export type PurchaseWithProduct = StoredPurchase & { productKey: string | null };

export interface CustomerLink {
  provider: string;
  account: string;
  environment: StoredPurchase['environment'];
  externalCustomerId: string;
  userId: string;
}

/** The core's queries, one implementation per dialect. */
export interface Store {
  /**
   * Writes the declared products and entitlements and their grant mappings; sets every other
   * product inactive, and deletes the grant mapping of a declared product that is not a grant.
   */
  syncProducts: (products: readonly ProductDeclaration[]) => Promise<void>;
  /** Creates these mappings, or sets the product of the ones that exist; never changes a price. */
  saveMappings: (mappings: readonly (ExternalProduct & { productId: string })[]) => Promise<void>;
  findPurchase: (key: PurchaseKey) => Promise<StoredPurchase | undefined>;
  /** The kind of the product each of these provider's product ids is mapped to; unmapped ids are left out. */
  mappedKinds: (
    provider: string,
    account: string,
    externalProductIds: readonly string[],
  ) => Promise<{ externalProductId: string; kind: ProductKind }[]>;
  /** The ids of the customer's links, one per environment. */
  findCustomerIds: (provider: string, account: string, externalCustomerId: string) => Promise<Pick<CustomerLink & { id: string }, 'id' | 'environment'>[]>;
  /** The user a customer is linked to, if a link exists: the production link first, else the sandbox one. */
  findLinkedUserId: (provider: string, account: string, externalCustomerId: string) => Promise<string | undefined>;
  /** Creates the customer's link only when it has none; answers the user it is linked to. */
  linkCustomer: (link: CustomerLink & { id: string }) => Promise<string>;
  /**
   * In one transaction: creates the customer's link or moves it to the user, then the conditional
   * upsert on the purchase's key. The upsert changes the row only when it differs from `values`
   * and still equals `stored` (no row at all when `stored` is undefined). The lines are written
   * only when the upsert changed the row. Answers whether it did.
   */
  savePurchase: (
    link: CustomerLink & { id: string },
    values: PurchaseValues,
    lines: readonly HistoryLine[],
    stored: StoredPurchase | undefined,
    /** Set on the row when the write is what ends its access, so `sweep()` does not report it again. */
    notifiedAt: Date | undefined,
  ) => Promise<boolean>;
  /** The rows of one provider customer, in every environment, that are not ended. */
  liveRowsOf: (provider: string, account: string, externalCustomerId: string) => Promise<StoredPurchase[]>;
  /** Clears `missing_since` on these rows. */
  clearMisses: (ids: readonly string[]) => Promise<void>;
  /**
   * Saves a missed read on a row that is not ended and still has `stored`'s values, with the
   * line when the miss ends it, in one transaction. Answers whether it saved.
   */
  saveMiss: (stored: StoredPurchase, values: MissValues, line: HistoryLine | undefined) => Promise<boolean>;
  /** The user's customer links. */
  linkedCustomers: (userId: string) => Promise<(CustomerLink & { id: string })[]>;
  /**
   * The rows not ended that may be due for a read (design D7), with their links, production links
   * first: `access_ends_at` in [from, dueBy], or `missing_since` set (with no lower bound). The schedule
   * itself is applied by the caller.
   */
  dueCandidates: (window: { from: Date; dueBy: Date }) => Promise<DueCandidate[]>;
  /** Sets `checked_at` on these rows. */
  markChecked: (ids: readonly string[], at: Date) => Promise<void>;
  /**
   * Marks the rows whose `access_ends_at` is at or before `now` and later than their
   * `access_change_notified_at` (or that have none) as reported now; answers them.
   */
  claimEndedByTime: (now: Date) => Promise<{ id: string; userId: string; accessEndsAt: Date | null }[]>;
  /** The entitlements these rows gave, through their mappings; sandbox rows only when accepted. */
  entitlementsOfRows: (ids: readonly string[], acceptSandbox: boolean) => Promise<{ userId: string; entitlement: string }[]>;
  /** Every stored product with its entitlements (none: one line with a null entitlement). */
  productEntitlements: () => Promise<
    (Pick<typeof product.$inferSelect, 'id' | 'key' | 'kind' | 'interval' | 'trialDays' | 'active'> & { entitlement: string | null })[]
  >;
  /** Adds one to the user's count of syncs, in one statement; a count started at or before `expired` starts again. Answers the count. */
  countSync: (userId: string, now: Date, expired: Date) => Promise<number>;
  /** The users with a row whose access is not over at `now`, of one of these products or mappings. */
  liveUsersOf: (change: CatalogChange, now: Date) => Promise<string[]>;
  /** Saves a `pending` event, due now; an event already saved is left as it is. */
  saveEvent: (event: NewEvent) => Promise<void>;
  /**
   * Leases up to `limit` due events in one `UPDATE … RETURNING` whose `WHERE` repeats the due
   * condition: adds 1 to `attempts` and moves `next_attempt_at` to `leaseEnds`.
   */
  leaseEvents: (now: Date, leaseEnds: Date, limit: number) => Promise<StoredEvent[]>;
  /** Updates a leased event, only while it is `pending` with the lease end its run took. */
  updateEvent: (
    lease: { id: string; leaseEnds: Date },
    values: Partial<Pick<StoredEvent, 'status' | 'nextAttemptAt' | 'processedAt' | 'lastError'>>,
  ) => Promise<void>;
  /** Deletes the events received before `cutoff`, whatever their status. */
  pruneEvents: (cutoff: Date) => Promise<void>;
  /**
   * The access rule (design D4, `accessNotOver` and `environmentAccepted`): the entitlements of the
   * user's rows that give access at `now`. Sorted, each once.
   */
  entitlementsOf: (userId: string, now: Date, acceptSandbox: boolean) => Promise<string[]>;
  findProductKind: (key: string) => Promise<ProductKind | undefined>;
  findPurchaseById: (id: string) => Promise<StoredPurchase | undefined>;
  /** The user's rows, newest first, each with the key of the product it is mapped to, else null. */
  listPurchases: (userId: string) => Promise<PurchaseWithProduct[]>;
  /**
   * In one transaction: inserts the grant row, or, when the user has a grant of that product that
   * is not ended, sets that row's `access_ends_at` instead; then the history line, whose state is
   * the row it saved. Answers that row.
   */
  saveGrant: (values: PurchaseValues, line: Omit<HistoryLine, 'state'>) => Promise<StoredPurchase>;
  /**
   * The channel of a purchase of the user, other than a grant, that gives one of the product's
   * entitlements at `now` under the access rule, if there is one.
   */
  paidChannelFor: (userId: string, productKey: string, now: Date, acceptSandbox: boolean) => Promise<StoredPurchase['channel'] | undefined>;
  /**
   * A purchase of the user, other than a grant, that shares one of the product's entitlements and
   * gives access at `now` under the access rule, or is not ended and will renew or has a billing
   * issue; sandbox rows only when accepted.
   */
  blockingPurchase: (userId: string, productKey: string, now: Date, acceptSandbox: boolean) => Promise<Pick<StoredPurchase, 'id' | 'channel'> | undefined>;
  /**
   * Saves `values` on a grant row that is not ended and still has `stored`'s `access_ends_at`,
   * with its history line, in one transaction. Answers false and writes nothing otherwise.
   */
  endGrant: (stored: StoredPurchase, values: EndValues & Pick<StoredPurchase, 'endReason'>, line: HistoryLine) => Promise<boolean>;
  /** Every `provider_product` row, or the one with this id. */
  providerProducts: (id?: string) => Promise<ProviderProductRow[]>;
  setPrice: (id: string, cents: number, currency: string) => Promise<void>;
  /** One page of every user's rows that match, newest `created_at` first, and how many match. */
  adminPurchases: (filter: PurchaseFilter, page: Page) => Promise<{ rows: PurchaseWithProduct[]; total: number }>;
  /** Every history line of these rows, newest first. */
  historyOfPurchases: (ids: readonly string[]) => Promise<HistoryEntry[]>;
  /** One page of every user's history lines that match, newest first, each with its row's provider, channel and product key. */
  historyLog: (
    filter: HistoryFilter,
    page: Page,
  ) => Promise<{ lines: (HistoryEntry & Pick<StoredPurchase, 'provider' | 'channel'> & { productKey: string | null })[]; total: number }>;
  /**
   * In one transaction: deletes the user's rows, the history lines that name the user or belong to
   * those rows, the user's customer links and sync count.
   */
  deleteUserData: (userId: string) => Promise<void>;
}

export const createStore = (db: SubscriptionsDatabase): Store => {
  if (is(db, PgDatabase)) return postgresStore(db);
  if (is(db, DrizzleD1Database)) return d1Store(db);
  if (is(db, BaseSQLiteDatabase)) return sqliteStore(db);
  throw new Error('subscriptions: `db` must be a Drizzle handle for Postgres, SQLite or Cloudflare D1.');
};
