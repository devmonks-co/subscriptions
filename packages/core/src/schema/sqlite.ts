import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

import { channels, endReasons, environments, eventStatuses, historyTypes, intervals, newId, productKinds } from './values.js';

const id = () => text('id').primaryKey().$defaultFn(newId);
const instant = (name: string) => integer(name, { mode: 'timestamp_ms' });
const flag = (name: string) => integer(name, { mode: 'boolean' });
const json = (name: string) => text(name, { mode: 'json' });

export const product = sqliteTable(
  'product',
  {
    id: id(),
    key: text('key').notNull(),
    kind: text('kind', { enum: productKinds }).notNull(),
    interval: text('interval', { enum: intervals }),
    trialDays: integer('trial_days'),
    active: flag('active').notNull(),
  },
  (table) => [uniqueIndex('product_key_unique').on(table.key)],
);

export const productEntitlement = sqliteTable(
  'product_entitlement',
  {
    id: id(),
    productId: text('product_id').notNull(),
    entitlement: text('entitlement').notNull(),
  },
  (table) => [uniqueIndex('product_entitlement_unique').on(table.productId, table.entitlement)],
);

export const providerProduct = sqliteTable(
  'provider_product',
  {
    id: id(),
    provider: text('provider').notNull(),
    account: text('account').notNull(),
    externalProductId: text('external_product_id').notNull(),
    productId: text('product_id').notNull(),
    priceCents: integer('price_cents'),
    currency: text('currency'),
  },
  (table) => [
    uniqueIndex('provider_product_unique').on(table.provider, table.account, table.externalProductId),
  ],
);

export const purchase = sqliteTable(
  'purchase',
  {
    id: id(),
    userId: text('user_id').notNull(),
    customerId: text('customer_id'),
    provider: text('provider').notNull(),
    account: text('account').notNull(),
    environment: text('environment', { enum: environments }).notNull(),
    externalId: text('external_id').notNull(),
    channel: text('channel', { enum: channels }).notNull(),
    externalProductId: text('external_product_id').notNull(),
    kind: text('kind', { enum: productKinds }).notNull(),
    periodStart: instant('period_start'),
    periodEnd: instant('period_end'),
    trialEndsAt: instant('trial_ends_at'),
    accessEndsAt: instant('access_ends_at'),
    willRenew: flag('will_renew').notNull(),
    /** The provider reports a failing renewal payment (billing retry, grace, account hold). */
    billingIssue: flag('billing_issue').notNull().default(false),
    /** The provider's product id the row moves to at `scheduled_at`. */
    scheduledExternalProductId: text('scheduled_external_product_id'),
    scheduledAt: instant('scheduled_at'),
    endedAt: instant('ended_at'),
    endReason: text('end_reason', { enum: endReasons }),
    /** What the subscriber is charged per renewal, in the currency's smallest unit. */
    priceAmount: integer('price_amount'),
    priceCurrency: text('price_currency'),
    providerData: json('provider_data').notNull(),
    /** When a read of the row's customer first did not list it; null while it is listed. */
    missingSince: instant('missing_since'),
    accessChangeNotifiedAt: instant('access_change_notified_at'),
    /** `sweep()`'s last read attempt of the row's customer while the row was due (design D7). */
    checkedAt: instant('checked_at'),
    /** When the core first stored the row; the admin list's order. */
    createdAt: instant('created_at')
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex('purchase_unique').on(table.provider, table.account, table.environment, table.externalId),
    index('purchase_user_access_idx').on(table.userId, table.accessEndsAt),
    /** `sweep()`'s due rows by their end, and a customer's rows. */
    index('purchase_live_end_idx').on(table.accessEndsAt).where(sql`ended_at is null`),
    index('purchase_missing_idx').on(table.missingSince).where(sql`missing_since is not null`),
    index('purchase_customer_idx').on(table.customerId),
    index('purchase_created_idx').on(table.createdAt),
    /** `sweep()`'s claim of access ended by time: only rows whose end is not reported yet. */
    index('purchase_unreported_end_idx')
      .on(table.accessEndsAt)
      .where(sql`access_change_notified_at is null or access_ends_at > access_change_notified_at`),
    /** At most one grant per user and product that is not ended. */
    uniqueIndex('purchase_open_grant_unique')
      .on(table.userId, table.externalProductId)
      .where(sql`provider = 'admin' and ended_at is null`),
  ],
);

export const billingCustomer = sqliteTable(
  'billing_customer',
  {
    id: id(),
    provider: text('provider').notNull(),
    account: text('account').notNull(),
    environment: text('environment', { enum: environments }).notNull(),
    externalCustomerId: text('external_customer_id').notNull(),
    userId: text('user_id').notNull(),
  },
  (table) => [
    /** Its order also serves the lookups of a customer in every environment. */
    uniqueIndex('billing_customer_unique').on(table.provider, table.account, table.externalCustomerId, table.environment),
    index('billing_customer_user_idx').on(table.userId),
  ],
);

export const purchaseEvent = sqliteTable(
  'purchase_event',
  {
    id: id(),
    purchaseId: text('purchase_id').notNull(),
    userId: text('user_id').notNull(),
    type: text('type', { enum: historyTypes }).notNull(),
    state: json('state').notNull(),
    actorId: text('actor_id'),
    reason: text('reason'),
    providerEventId: text('provider_event_id'),
    occurredAt: instant('occurred_at').notNull(),
    /** The line's place among the lines of its write, from 0. */
    seq: integer('seq').notNull(),
  },
  (table) => [
    /** A row's history, and the lines a user's deletion removes. */
    index('purchase_event_purchase_idx').on(table.purchaseId),
    index('purchase_event_user_idx').on(table.userId, table.occurredAt),
    /** The history log, newest first. */
    index('purchase_event_occurred_idx').on(table.occurredAt),
  ],
);

export const providerEvent = sqliteTable(
  'provider_event',
  {
    id: id(),
    provider: text('provider').notNull(),
    externalEventId: text('external_event_id').notNull(),
    payload: json('payload').notNull(),
    status: text('status', { enum: eventStatuses }).notNull(),
    attempts: integer('attempts').notNull(),
    nextAttemptAt: instant('next_attempt_at').notNull(),
    receivedAt: instant('received_at').notNull(),
    processedAt: instant('processed_at'),
    /** The message of the latest failed attempt. */
    lastError: text('last_error'),
  },
  (table) => [
    uniqueIndex('provider_event_unique').on(table.provider, table.externalEventId),
    /** The lease's due events, and the prune. */
    index('provider_event_pending_idx').on(table.nextAttemptAt).where(sql`status = 'pending'`),
    index('provider_event_received_idx').on(table.receivedAt),
  ],
);

/** How often a user has called the sync route since `started_at`. */
export const syncLimit = sqliteTable(
  'sync_limit',
  {
    id: id(),
    userId: text('user_id').notNull(),
    startedAt: instant('started_at').notNull(),
    calls: integer('calls').notNull(),
  },
  (table) => [uniqueIndex('sync_limit_unique').on(table.userId)],
);
