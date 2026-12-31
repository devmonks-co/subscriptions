import { expect, it } from 'vitest';

import { createStore, type CustomerLink, type HistoryLine, type PurchaseValues } from '../src/store.js';
import { describeEachDialect } from './support/dialects.js';

const minute = 60 * 1000;
const day = 24 * 60 * minute;
const now = new Date('2026-11-16T12:00:00.000Z');
const at = (offset: number) => new Date(now.getTime() + offset);

const link: CustomerLink & { id: string } = {
  id: 'customer_1',
  provider: 'fake',
  account: 'project_1',
  environment: 'production',
  externalCustomerId: 'customer_1',
  userId: 'user_1',
};

const purchase = (externalId: string, values: Partial<PurchaseValues> = {}): PurchaseValues => ({
  id: `row_${externalId}`,
  userId: link.userId,
  customerId: link.id,
  provider: link.provider,
  account: link.account,
  environment: link.environment,
  externalId,
  channel: 'app_store',
  externalProductId: 'prod_yearly',
  kind: 'subscription',
  periodStart: at(-day),
  periodEnd: at(364 * day),
  trialEndsAt: null,
  accessEndsAt: at(364 * day),
  willRenew: true,
  billingIssue: false,
  scheduledExternalProductId: null,
  scheduledAt: null,
  endedAt: null,
  endReason: null,
  providerData: {},
  priceAmount: null,
  priceCurrency: null,
  ...values,
});

const line = (type: HistoryLine['type'], seq = 0): HistoryLine => ({
  userId: link.userId,
  type,
  state: {},
  actorId: null,
  reason: null,
  providerEventId: null,
  occurredAt: now,
  seq,
});

describeEachDialect((context) => {
  it('Two writers on the same row', async () => {
    const store = createStore(context().db);
    await store.savePurchase(link, purchase('sub_1'), [], undefined, undefined);
    const stored = await store.findPurchase({ provider: link.provider, account: link.account, environment: link.environment, externalId: 'sub_1' });
    const first = { values: purchase('sub_1', { accessEndsAt: at(30 * day) }), lines: [line('renewed')] };
    const second = { values: purchase('sub_1', { accessEndsAt: at(60 * day), willRenew: false }), lines: [line('cancelled'), line('grace_started', 1)] };

    const saved = await Promise.all([first, second].map((write) => store.savePurchase(link, write.values, write.lines, stored, undefined)));

    expect(saved.toSorted()).toEqual([false, true]);
    const winner = saved[0] ? first : second;
    expect(await context().tables.rows('purchase')).toEqual([expect.objectContaining({ accessEndsAt: winner.values.accessEndsAt, willRenew: winner.values.willRenew })]);
    expect((await context().tables.rows('purchaseEvent')).map((stored) => stored.type).toSorted()).toEqual(winner.lines.map((each) => each.type).toSorted());
  });

  it('Two consumers leasing the queue', async () => {
    const store = createStore(context().db);
    const ids = ['event_1', 'event_2', 'event_3', 'event_4'];
    for (const id of ids) await store.saveEvent({ provider: 'fake', externalEventId: id, payload: { id }, receivedAt: at(-day) });

    const leases = await Promise.all([at(5 * minute), at(6 * minute)].map((leaseEnds) => store.leaseEvents(now, leaseEnds, ids.length)));

    expect(leases.flat().map((event) => event.externalEventId).toSorted()).toEqual(ids);
    expect((await context().tables.rows('providerEvent')).map((event) => event.attempts)).toEqual([1, 1, 1, 1]);
  });

  it("A list longer than D1's variable limit", async () => {
    const store = createStore(context().db);
    const externalIds = Array.from({ length: 150 }, (_, index) => `sub_${String(index)}`);
    for (const externalId of externalIds) await context().tables.insert('purchase', { ...purchase(externalId), accessChangeNotifiedAt: null });

    await store.markChecked((await context().tables.rows('purchase')).map((row) => row.id), now);

    const rows = await context().tables.rows('purchase');
    expect(rows).toHaveLength(150);
    expect(rows.every((row) => row.checkedAt?.getTime() === now.getTime())).toBe(true);
  });
});
