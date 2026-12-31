import { expect, it, vi } from 'vitest';

import type { NeutralPurchase, OnAccessChange, Provider } from '../src/index.js';
import { processEvents } from '../src/queue.js';
import { createStore } from '../src/store.js';
import { productId, startCore } from './support/core.js';
import { describeEachDialect } from './support/dialects.js';
import { noCatalog } from './support/providers.js';
import { call, signUp } from './support/http.js';

const hour = 60 * 60 * 1000;
const day = 24 * hour;
const minute = 60 * 1000;
const fromNow = (ms: number) => new Date(Date.now() + ms);

const yearly: NeutralPurchase = {
  externalId: 'sub_1',
  environment: 'production',
  channel: 'app_store',
  externalProductId: 'prod_yearly',
  kind: 'subscription',
  periodStart: fromNow(-day),
  periodEnd: fromNow(364 * day),
  trialEndsAt: null,
  accessEndsAt: fromNow(364 * day),
  willRenew: true,
  endedAt: null,
  endReason: null,
  billingIssue: false,
  providerData: {},
};

/** A provider whose events are `{ id, customers }`; each customer's read answers `{ status: 'ok', purchases: [] }` until a test says otherwise. */
const fakeProvider = () => {
  const readState = vi.fn<Provider['readState']>(() => Promise.resolve({ status: 'ok', purchases: [] }));
  const provider: Provider = {
    id: 'fake',
    account: 'project_1',
    webhook: {
      verify: () => true,
      eventId: (event) => (event as { id?: string }).id,
      customersIn: (event) => (event as { customers?: string[] }).customers ?? [],
    },
    readState,
  };
  return { provider, readState };
};

const lists = (...purchases: NeutralPurchase[]) => Promise.resolve({ status: 'ok' as const, purchases });

describeEachDialect((context) => {
  type Auth = Awaited<ReturnType<typeof startCore>>;

  const mapYearly = async () => {
    await context().tables.insert('providerProduct', {
      provider: 'fake',
      account: 'project_1',
      externalProductId: 'prod_yearly',
      productId: await productId(context(), 'pro_yearly'),
    });
  };

  /** Starts the core with the fake provider and `prod_yearly` mapped to `pro_yearly`, and signs up one member. */
  const start = async (options: Parameters<typeof startCore>[1] = {}) => {
    const fake = fakeProvider();
    const auth = await startCore(context(), { providers: [fake.provider], ...options });
    await mapYearly();
    const member = await signUp(auth, 'member@example.com');
    return { auth, member, ...fake };
  };

  /** A stored row of the user's customer at the fake provider, as a past read left it; `checkedAt` null unless given. */
  const seedRow = async (userId: string, purchase: NeutralPurchase & { missingSince?: Date }, checkedAt: Date | null = null) => {
    const links = await context().tables.rows('billingCustomer');
    if (!links.some((link) => link.id === `link_${userId}`)) {
      await context().tables.insert('billingCustomer', {
        id: `link_${userId}`,
        provider: 'fake',
        account: 'project_1',
        environment: 'production',
        externalCustomerId: userId,
        userId,
      });
    }
    await context().tables.insert('purchase', { ...purchase, userId, customerId: `link_${userId}`, provider: 'fake', account: 'project_1', checkedAt });
  };

  const sync = (auth: Auth, cookie: string) => call(auth, 'POST', '/subscriptions/sync', cookie);
  const hasAccess = async (auth: Auth, userId: string) =>
    (await auth.api.hasAccess({ body: { userId, entitlement: 'pro' } })).access;
  const rows = () => context().tables.rows('purchase');
  const sweep = (auth: Auth) => auth.api.sweep();

  it('Sync right after a purchase', async () => {
    const { auth, member, readState } = await start();
    readState.mockImplementation(() => lists(yearly));

    const response = await sync(auth, member.cookie);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { entitlements: string[]; purchases: { productKey: string }[] };
    expect(body.entitlements).toEqual(['pro']);
    expect(body.purchases.map((purchase) => purchase.productKey)).toEqual(['pro_yearly']);
    expect(readState).toHaveBeenCalledExactlyOnceWith(member.id);
    expect(await context().tables.rows('providerEvent')).toEqual([]);
    expect((await context().tables.rows('purchaseEvent')).map(({ type, reason }) => ({ type, reason }))).toEqual([
      { type: 'started', reason: 'sync' },
    ]);
  });

  it('Sync while signed out', async () => {
    const { auth, readState } = await start();

    const response = await sync(auth, '');

    expect(response.status).toBe(401);
    expect(readState).not.toHaveBeenCalled();
  });

  it('Too many syncs', async () => {
    const { auth, member, readState } = await start();
    for (let count = 0; count < 10; count++) expect((await sync(auth, member.cookie)).status).toBe(200);

    const response = await sync(auth, member.cookie);

    expect(response.status).toBe(429);
    expect(readState).toHaveBeenCalledTimes(10);
  });

  it('Provider unavailable on sync', async () => {
    const { auth, member, readState } = await start();
    readState.mockImplementation(() => lists(yearly));
    await sync(auth, member.cookie);
    const before = await rows();
    expect(before).toHaveLength(1);
    readState.mockResolvedValue({ status: 'unavailable' });

    const response = await sync(auth, member.cookie);

    expect(response.status).toBe(503);
    expect(await rows()).toEqual(before);
  });

  it('Row missing for one read keeps access', async () => {
    const { auth, member, readState } = await start();
    readState.mockImplementationOnce(() => lists(yearly));
    await sync(auth, member.cookie);

    await sync(auth, member.cookie);

    const [row, ...others] = await rows();
    expect(others).toEqual([]);
    expect(row?.endedAt).toBeNull();
    expect(row?.missingSince).toBeInstanceOf(Date);
    expect(await hasAccess(auth, member.id)).toBe(true);
  });

  it('Row missing for the gap ends it', async () => {
    const { auth, member, readState } = await start({ readSchedule: { missingGapMinutes: 0 } });
    readState.mockImplementationOnce(() => lists(yearly));
    await sync(auth, member.cookie);

    await sync(auth, member.cookie);
    await sync(auth, member.cookie);

    expect((await rows())[0]?.endedAt).toEqual(expect.any(Date));
    expect(await hasAccess(auth, member.id)).toBe(false);
    expect((await context().tables.rows('purchaseEvent')).map((line) => line.type)).toContain('expired');
  });

  it('Two empty reads close together keep access', async () => {
    const { auth, member, readState } = await start();
    readState.mockImplementationOnce(() => lists(yearly));
    await sync(auth, member.cookie);

    await sync(auth, member.cookie);
    await sync(auth, member.cookie);

    expect(await rows()).toEqual([expect.objectContaining({ endedAt: null })]);
    expect(await hasAccess(auth, member.id)).toBe(true);
  });

  it('Row listed again clears the miss', async () => {
    const { auth, member, readState } = await start({ readSchedule: { missingGapMinutes: 0 } });
    readState
      .mockImplementationOnce(() => lists(yearly))
      .mockImplementationOnce(() => lists())
      .mockImplementationOnce(() => lists(yearly));
    await sync(auth, member.cookie);
    await sync(auth, member.cookie);
    await sync(auth, member.cookie);

    await sync(auth, member.cookie);

    const [row, ...others] = await rows();
    expect(others).toEqual([]);
    expect(row?.endedAt).toBeNull();
    expect(row?.missingSince).toBeInstanceOf(Date);
  });

  it('Unknown customer of a missing row is logged', async () => {
    const { member, provider, readState } = await start();
    const logger = { warn: vi.fn() };
    let events = 0;
    /** Processes one webhook event that names the member, as the queue does. */
    const processEvent = async () => {
      const now = new Date();
      await context().tables.insert('providerEvent', {
        provider: 'fake',
        externalEventId: `evt_${String(++events)}`,
        payload: { id: `evt_${String(events)}`, customers: [member.id] },
        status: 'pending',
        attempts: 0,
        nextAttemptAt: now,
        receivedAt: now,
      });
      await processEvents({
        store: createStore(context().db),
        providers: [provider],
        userExists: () => Promise.resolve(true),
        logger,
        access: { acceptSandbox: false, onAccessChange: undefined },
        clock: () => new Date(),
        missingGap: hour,
        syncCatalog: noCatalog,
      });
    };
    readState.mockImplementationOnce(() => lists(yearly));
    await processEvent();
    await processEvent();
    const [row] = await rows();
    readState.mockResolvedValueOnce({ status: 'unknown_customer' });
    logger.warn.mockClear();

    await processEvent();

    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(new RegExp(`fake.*project_1.*${member.id}.*${String(row?.id)}`)));
    expect((await rows())[0]?.endedAt).toBeNull();
  });

  it('Failed read leaves rows alone', async () => {
    const { auth, member, readState } = await start();
    readState.mockImplementationOnce(() => lists(yearly));
    await sync(auth, member.cookie);
    const before = await rows();
    expect(before).toHaveLength(1);
    readState.mockResolvedValue({ status: 'unavailable' });

    await sync(auth, member.cookie);
    await sync(auth, member.cookie);

    expect(await rows()).toEqual(before);
  });

  it('Unknown customer leaves rows alone', async () => {
    const { auth, member, readState } = await start();
    readState.mockImplementationOnce(() => lists(yearly));
    await sync(auth, member.cookie);
    const before = await rows();
    expect(before).toHaveLength(1);
    readState.mockResolvedValue({ status: 'unknown_customer' });

    await sync(auth, member.cookie);
    await sync(auth, member.cookie);

    expect(await rows()).toEqual(before);
  });

  it('Sandbox refused where not allowed', async () => {
    const { auth, member, readState } = await start();
    readState.mockImplementation(() => lists({ ...yearly, environment: 'sandbox' }));

    await sync(auth, member.cookie);

    expect((await rows()).map((row) => row.environment)).toEqual(['sandbox']);
    expect(await hasAccess(auth, member.id)).toBe(false);
  });

  it('Sandbox accepted where allowed', async () => {
    const { auth, member, readState } = await start({ acceptSandbox: true });
    readState.mockImplementation(() => lists({ ...yearly, environment: 'sandbox' }));

    await sync(auth, member.cookie);

    expect(await hasAccess(auth, member.id)).toBe(true);
  });

  it('Sweep reads a due row', async () => {
    const { auth, member, readState } = await start();
    const ending = { ...yearly, periodEnd: fromNow(hour / 2), accessEndsAt: fromNow(hour / 2), willRenew: false };
    await seedRow(member.id, ending);
    const endedAt = new Date();
    readState.mockImplementation(() => lists({ ...ending, endedAt, endReason: 'expired' }));

    const result = await sweep(auth);

    expect((await rows())[0]?.endedAt).toEqual(endedAt);
    expect(result).toMatchObject({ customers: 1 });
    expect((await context().tables.rows('purchaseEvent')).find((line) => line.type === 'expired')?.reason).toBe('sweep');
  });

  it('Sweep leaves rows far from their end alone', async () => {
    const { auth, member, readState } = await start();
    readState.mockImplementationOnce(() => lists(yearly));
    await sync(auth, member.cookie);
    readState.mockClear();

    await sweep(auth);

    expect(readState).not.toHaveBeenCalled();
  });

  it('Sweep does not read a checked row again', async () => {
    const { auth, member, readState } = await start();
    const ending = { ...yearly, periodEnd: fromNow(hour / 2), accessEndsAt: fromNow(hour / 2) };
    await seedRow(member.id, ending);
    readState.mockImplementation(() => lists(ending));

    await sweep(auth);
    await sweep(auth);

    expect(readState).toHaveBeenCalledOnce();
  });

  it('Late renewal is read again', async () => {
    const { auth, member, readState } = await start();
    const lapsed = { ...yearly, periodEnd: fromNow(-3 * hour), accessEndsAt: fromNow(-3 * hour), willRenew: true };
    // A sweep read it an hour after its end, unrenewed; two hours have passed since.
    await seedRow(member.id, lapsed, fromNow(-2 * hour));
    const renewedEnd = fromNow(30 * day);
    readState.mockImplementation(() => lists({ ...lapsed, periodStart: lapsed.periodEnd, periodEnd: renewedEnd, accessEndsAt: renewedEnd }));

    await sweep(auth);

    expect(readState).toHaveBeenCalledOnce();
    expect((await rows())[0]?.accessEndsAt).toEqual(renewedEnd);
  });

  it('Row checked after its end is not read again within the gap', async () => {
    const { auth, member, readState } = await start();
    const other = await signUp(auth, 'other@example.com');
    const lapsed = { ...yearly, periodEnd: fromNow(-3 * hour), accessEndsAt: fromNow(-3 * hour), willRenew: true };
    // Checked 2 hours after the end, 1 hour ago: the next read is due 2 hours after that check.
    await seedRow(member.id, { ...lapsed, externalId: 'sub_member' }, fromNow(-hour));
    // Checked half an hour after the end, 2.5 hours ago: the gap of 1 hour has passed.
    await seedRow(other.id, { ...lapsed, externalId: 'sub_other' }, fromNow(-2.5 * hour));
    readState.mockImplementation((customer) => lists({ ...lapsed, externalId: customer === member.id ? 'sub_member' : 'sub_other' }));

    await sweep(auth);

    expect(readState.mock.calls.map(([customer]) => customer)).toEqual([other.id]);
  });

  it('Unknown customer is not read on every sweep', async () => {
    const { auth, member, readState } = await start();
    await seedRow(member.id, { ...yearly, periodEnd: fromNow(-hour), accessEndsAt: fromNow(-hour) });
    readState.mockResolvedValue({ status: 'unknown_customer' });

    await sweep(auth);
    await sweep(auth);

    expect(readState).toHaveBeenCalledOnce();
  });

  it('Missing row is read again after the window', async () => {
    const { auth, member, readState } = await start();
    // A yearly row the provider stopped listing 40 days ago, longer ago than `windowDays`; the reads since failed.
    await context().tables.insert('billingCustomer', {
      id: 'link_1',
      provider: 'fake',
      account: 'project_1',
      environment: 'production',
      externalCustomerId: member.id,
      userId: member.id,
    });
    await context().tables.insert('purchase', {
      ...yearly,
      userId: member.id,
      customerId: 'link_1',
      provider: 'fake',
      account: 'project_1',
      missingSince: fromNow(-40 * day),
    });

    await sweep(auth);

    expect(readState).toHaveBeenCalledOnce();
    expect((await rows())[0]?.endedAt).toEqual(expect.any(Date));
    expect(await hasAccess(auth, member.id)).toBe(false);
  });

  it('Lead setting used', async () => {
    const { auth, member, readState } = await start({ readSchedule: { leadMinutes: 180 } });
    // Two hours from its end: outside the default lead of an hour, inside a lead of three.
    await seedRow(member.id, { ...yearly, periodEnd: fromNow(2 * hour), accessEndsAt: fromNow(2 * hour) });

    await sweep(auth);

    expect(readState).toHaveBeenCalledOnce();
  });

  it('Long lead checks once', async () => {
    const { auth, member, readState } = await start({ readSchedule: { leadMinutes: 300 } });
    // Its lead began 3 hours ago; a sweep checked it 2 hours ago, inside the lead.
    await seedRow(member.id, { ...yearly, periodEnd: fromNow(2 * hour), accessEndsAt: fromNow(2 * hour) }, fromNow(-2 * hour));

    await sweep(auth);

    expect(readState).not.toHaveBeenCalled();
  });

  it('Minimum gap setting used', async () => {
    const { auth, member, readState } = await start({ readSchedule: { minGapMinutes: 30 } });
    // Ended an hour ago, checked 25 minutes after its end, 35 minutes ago: within the default gap of an hour.
    await seedRow(member.id, { ...yearly, periodEnd: fromNow(-hour), accessEndsAt: fromNow(-hour) }, fromNow(-35 * minute));

    await sweep(auth);

    expect(readState).toHaveBeenCalledOnce();
  });

  it('Maximum gap setting used', async () => {
    const { auth, member, readState } = await start({ readSchedule: { maxGapMinutes: 120 } });
    // Ended 10 days ago, checked 3 hours ago: within the default gap of a day.
    await seedRow(member.id, { ...yearly, periodEnd: fromNow(-10 * day), accessEndsAt: fromNow(-10 * day) }, fromNow(-3 * hour));

    await sweep(auth);

    expect(readState).toHaveBeenCalledOnce();
  });

  it('Window setting used', async () => {
    const onAccessChange = vi.fn<OnAccessChange>();
    const { auth, member, readState } = await start({ readSchedule: { windowDays: 7 }, hooks: { onAccessChange } });
    // Ended 10 days ago, never checked or reported: inside the default window of 30 days.
    await seedRow(member.id, { ...yearly, periodEnd: fromNow(-10 * day), accessEndsAt: fromNow(-10 * day) });

    await sweep(auth);

    expect(readState).not.toHaveBeenCalled();
    expect(onAccessChange).not.toHaveBeenCalled();
  });

  it('Missing gap setting used', async () => {
    const { auth, member, readState } = await start({ readSchedule: { missingGapMinutes: 120 } });
    // Missing for 90 minutes: longer than the default gap of an hour.
    await seedRow(member.id, { ...yearly, missingSince: fromNow(-90 * minute) });

    await sync(auth, member.cookie);

    expect(readState).toHaveBeenCalledOnce();
    expect((await rows())[0]?.endedAt).toBeNull();
  });

  it('Read schedule settings refused when invalid', () => {
    type ReadSchedule = NonNullable<NonNullable<Parameters<typeof startCore>[1]>['readSchedule']>;
    const startWith = (readSchedule: ReadSchedule) => () => startCore(context(), { readSchedule });

    expect(startWith({ leadMinutes: -1 })).toThrow(/readSchedule.leadMinutes/);
    expect(startWith({ minGapMinutes: 120, maxGapMinutes: 60 })).toThrow(/minGapMinutes/);
  });

  it('Sweep processes due events', async () => {
    const { auth, member, readState } = await start();
    const ending = { ...yearly, periodEnd: fromNow(hour / 2), accessEndsAt: fromNow(hour / 2) };
    readState.mockImplementation(() => lists(ending));
    await seedRow(member.id, ending);
    const now = new Date();
    for (const externalEventId of ['evt_1', 'evt_2']) {
      await context().tables.insert('providerEvent', {
        provider: 'fake',
        externalEventId,
        payload: { id: externalEventId, customers: [member.id] },
        status: 'pending',
        attempts: 0,
        nextAttemptAt: now,
        receivedAt: now,
      });
    }

    const result = await sweep(auth);

    expect((await context().tables.rows('providerEvent')).map((event) => event.status)).toEqual(['processed', 'processed']);
    expect(result).toMatchObject({ events: 2, customers: 0 });
    expect(readState).toHaveBeenCalledTimes(2);
    expect((await rows())[0]?.checkedAt).toEqual(expect.any(Date));
  });

  it('Sweep reports access ended by time', async () => {
    const onAccessChange = vi.fn<OnAccessChange>();
    const { auth, member } = await start({ hooks: { onAccessChange } });
    await context().tables.insert('purchase', {
      userId: member.id,
      provider: 'fake',
      account: 'project_1',
      environment: 'production',
      externalId: 'sub_1',
      channel: 'app_store',
      externalProductId: 'prod_yearly',
      kind: 'subscription',
      accessEndsAt: fromNow(-hour),
      willRenew: false,
      providerData: {},
    });

    await sweep(auth);
    await sweep(auth);

    expect(onAccessChange).toHaveBeenCalledExactlyOnceWith(member.id, []);
  });

  it('Old ended rows are not reported', async () => {
    const onAccessChange = vi.fn<OnAccessChange>();
    const { auth, member } = await start({ hooks: { onAccessChange } });
    await context().tables.insert('purchase', {
      userId: member.id,
      provider: 'fake',
      account: 'project_1',
      environment: 'production',
      externalId: 'sub_1',
      channel: 'app_store',
      externalProductId: 'prod_yearly',
      kind: 'subscription',
      accessEndsAt: fromNow(-31 * day),
      willRenew: false,
      providerData: {},
    });

    await sweep(auth);

    expect(onAccessChange).not.toHaveBeenCalled();
    expect((await rows())[0]?.accessChangeNotifiedAt).toEqual(expect.any(Date));
  });

  it('Access ended by a write is not reported again', async () => {
    const onAccessChange = vi.fn<OnAccessChange>();
    const { auth, member, readState } = await start({ hooks: { onAccessChange } });
    readState.mockImplementationOnce(() => lists(yearly));
    await sync(auth, member.cookie);
    readState.mockImplementation(() => lists({ ...yearly, endedAt: new Date(), endReason: 'refund' }));
    await sync(auth, member.cookie);

    await sweep(auth);

    expect(onAccessChange.mock.calls).toEqual([
      [member.id, ['pro']],
      [member.id, []],
    ]);
  });

  it('One failing customer does not stop the sweep', async () => {
    const { auth, member, readState } = await start();
    const other = await signUp(auth, 'other@example.com');
    const ending = { ...yearly, periodEnd: fromNow(hour / 2), accessEndsAt: fromNow(hour / 2) };
    readState.mockImplementation((customer) => lists({ ...ending, externalId: `sub_${customer}` }));
    await seedRow(member.id, { ...ending, externalId: `sub_${member.id}` });
    await seedRow(other.id, { ...ending, externalId: `sub_${other.id}` });
    readState.mockImplementationOnce(() => Promise.reject(new Error('provider down')));

    const result = await sweep(auth);

    expect(readState.mock.calls.map(([customer]) => customer).toSorted()).toEqual([member.id, other.id].toSorted());
    expect(result).toMatchObject({ failures: 1 });
    // The failed attempt moved its row's schedule too.
    expect((await rows()).map((row) => row.checkedAt instanceof Date)).toEqual([true, true]);
  });
  /** `count` syncs of one user, each on a newly built plugin; answers the statuses. */
  const syncOnNewBuilds = async (count: number) => {
    const { auth, member, provider } = await start();
    const statuses: number[] = [];
    for (let at = 0; at < count; at++) {
      statuses.push((await sync(await startCore(context(), { providers: [provider] }), member.cookie)).status);
    }
    return { auth, member, statuses };
  };

  it('Too many syncs across builds', async () => {
    const { statuses } = await syncOnNewBuilds(11);

    expect(statuses).toEqual([...Array<number>(10).fill(200), 429]);
  });

  it('Syncs allowed again after a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { auth, member, statuses } = await syncOnNewBuilds(11);
      expect(statuses.at(-1)).toBe(429);

      vi.setSystemTime(Date.now() + minute);

      expect((await sync(auth, member.cookie)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});
