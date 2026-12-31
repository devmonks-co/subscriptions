import type { User } from 'better-auth';
import { expect, it } from 'vitest';

import { describeEachDialect } from './support/dialects.js';

/** The eight tables of spec `database-dialects`, each with its `id`; column names sorted. */
const coreColumns: Record<string, string[]> = Object.fromEntries(
  Object.entries({
    product: ['key', 'kind', 'interval', 'trial_days', 'active'],
    product_entitlement: ['product_id', 'entitlement'],
    provider_product: ['provider', 'account', 'external_product_id', 'product_id', 'price_cents', 'currency'],
    purchase: [
      'user_id',
      'customer_id',
      'provider',
      'account',
      'environment',
      'external_id',
      'channel',
      'external_product_id',
      'kind',
      'period_start',
      'period_end',
      'trial_ends_at',
      'access_ends_at',
      'will_renew',
      'billing_issue',
      'scheduled_external_product_id',
      'scheduled_at',
      'ended_at',
      'end_reason',
      'provider_data',
      'price_amount',
      'price_currency',
      'missing_since',
      'access_change_notified_at',
      'checked_at',
      'created_at',
    ],
    billing_customer: ['provider', 'account', 'environment', 'external_customer_id', 'user_id'],
    purchase_event: ['purchase_id', 'user_id', 'type', 'state', 'actor_id', 'reason', 'provider_event_id', 'occurred_at', 'seq'],
    provider_event: [
      'provider',
      'external_event_id',
      'payload',
      'status',
      'attempts',
      'next_attempt_at',
      'received_at',
      'processed_at',
      'last_error',
    ],
    sync_limit: ['user_id', 'started_at', 'calls'],
  }).map(([table, columns]) => [table, ['id', ...columns].toSorted()]),
);

describeEachDialect((context) => {
  it('The suite runs on Postgres, SQLite and D1', async () => {
    const { adapter } = await context().auth.$context;

    const created = await adapter.create<Omit<User, 'id'>, User>({
      model: 'user',
      data: {
        email: 'member@example.com',
        name: 'Member',
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    const found = await adapter.findOne<User>({
      model: 'user',
      where: [{ field: 'id', value: created.id }],
    });

    expect(found).toMatchObject({ id: created.id, email: 'member@example.com', name: 'Member' });
  });

  it('Same columns on both dialects', async () => {
    const catalog = await context().catalog();
    const coreTables = Object.keys(coreColumns);
    const isCore = (index: string) => coreTables.some((table) => index.replace(/^\w+: /, '').startsWith(`${table}(`));

    expect(Object.fromEntries(coreTables.map((table) => [table, catalog.columns[table]]))).toEqual(coreColumns);
    expect(catalog.uniqueKeys.filter(isCore)).toEqual([
      'billing_customer(provider, account, external_customer_id, environment)',
      'product(key)',
      'product_entitlement(product_id, entitlement)',
      'provider_event(provider, external_event_id)',
      'provider_product(provider, account, external_product_id)',
      'purchase(provider, account, environment, external_id)',
      'purchase(user_id, external_product_id)',
      'sync_limit(user_id)',
    ]);
    expect(catalog.indexes.filter(isCore)).toEqual([
      'billing_customer_user_idx: billing_customer(user_id)',
      'provider_event_pending_idx: provider_event(next_attempt_at)',
      'provider_event_received_idx: provider_event(received_at)',
      'purchase_created_idx: purchase(created_at)',
      'purchase_customer_idx: purchase(customer_id)',
      'purchase_event_occurred_idx: purchase_event(occurred_at)',
      'purchase_event_purchase_idx: purchase_event(purchase_id)',
      'purchase_event_user_idx: purchase_event(user_id, occurred_at)',
      'purchase_live_end_idx: purchase(access_ends_at)',
      'purchase_missing_idx: purchase(missing_since)',
      'purchase_unreported_end_idx: purchase(access_ends_at)',
      'purchase_user_access_idx: purchase(user_id, access_ends_at)',
    ]);
    expect(catalog.enumTypes).toEqual([]);
  });
});
