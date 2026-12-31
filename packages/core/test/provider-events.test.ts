import { expect, it, vi } from 'vitest';

import { subscriptions, type OnCatalogChange, type Provider } from '../src/index.js';
import { processEvents } from '../src/queue.js';
import { createStore } from '../src/store.js';
import type { NeutralPurchase } from '../src/writer.js';
import { describeEachDialect } from './support/dialects.js';
import { noCatalog } from './support/providers.js';

const minute = 60 * 1000;
const day = 24 * 60 * minute;
const now = new Date('2026-11-16T12:00:00.000Z');
const at = (offset: number) => new Date(now.getTime() + offset);

const yearly: NeutralPurchase = {
  externalId: 'sub_1',
  environment: 'production',
  channel: 'app_store',
  externalProductId: 'prod_yearly',
  kind: 'subscription',
  periodStart: new Date('2026-11-01T00:00:00.000Z'),
  periodEnd: new Date('2027-11-01T00:00:00.000Z'),
  trialEndsAt: null,
  accessEndsAt: new Date('2027-11-01T00:00:00.000Z'),
  willRenew: true,
  endedAt: null,
  endReason: null,
  billingIssue: false,
  providerData: {},
};

interface FakeEvent {
  id?: string;
  customers?: string[];
}

/** A provider whose events are `{ id, customers }` and whose secret is `Bearer secret`. */
const fakeProvider = (purchases: Record<string, NeutralPurchase[]> = {}) => {
  const readState = vi.fn<Provider['readState']>((customer) =>
    Promise.resolve({ status: 'ok', purchases: purchases[customer] ?? [] }),
  );
  const customersIn = vi.fn((event: unknown) => (event as FakeEvent).customers ?? []);
  const provider: Provider = {
    id: 'fake',
    account: 'project_1',
    webhook: {
      verify: (request) => request.headers.get('authorization') === 'Bearer secret',
      eventId: (event) => (event as FakeEvent).id,
      customersIn,
    },
    readState,
  };
  return { provider, readState, customersIn };
};

describeEachDialect((context) => {
  const post = async (provider: Provider, body: unknown, secret = 'secret') => {
    const auth = await context().startAuth([subscriptions({ db: context().db, products: [], providers: [provider] })]);
    return auth.handler(webhookRequest(body, secret));
  };

  const webhookRequest = (body: unknown, secret = 'secret') =>
    new Request('http://localhost:3000/api/auth/subscriptions/webhook/fake', {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const run = async (provider: Provider, clock = () => now, logger = { warn: vi.fn() }) => {
    const { adapter } = await context().auth.$context;
    await processEvents({
      store: createStore(context().db),
      providers: [provider],
      userExists: async (id) => (await adapter.findOne({ model: 'user', where: [{ field: 'id', value: id }] })) !== null,
      logger,
      access: { acceptSandbox: false, onAccessChange: undefined },
      clock,
      missingGap: 60 * minute,
      syncCatalog: noCatalog,
    });
  };

  const createUser = async (id: string) => {
    const { adapter } = await context().auth.$context;
    await adapter.create({
      model: 'user',
      data: { id, email: `${id}@example.com`, name: id, emailVerified: false, createdAt: now, updatedAt: now },
      forceAllowId: true,
    });
  };

  const seedEvent = (externalEventId: string, payload: FakeEvent, values: { attempts?: number; receivedAt?: Date; provider?: string } = {}) =>
    context().tables.insert('providerEvent', {
      provider: values.provider ?? 'fake',
      externalEventId,
      payload: { id: externalEventId, ...payload },
      status: 'pending',
      attempts: values.attempts ?? 0,
      nextAttemptAt: values.receivedAt ?? now,
      receivedAt: values.receivedAt ?? now,
    });

  const events = () => context().tables.rows('providerEvent');
  const eventNamed = async (externalEventId: string) => (await events()).find((row) => row.externalEventId === externalEventId);

  it('Valid event saved', async () => {
    const { provider, readState } = fakeProvider();
    const body = { id: 'evt_1', customers: ['user_a'], type: 'RENEWAL' };

    const response = await post(provider, body);

    expect(response.status).toBe(200);
    const saved = await events();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ provider: 'fake', externalEventId: 'evt_1', payload: body, status: 'pending', attempts: 0 });
    expect(saved[0]?.nextAttemptAt).toEqual(saved[0]?.receivedAt);
    expect(await context().tables.rows('purchase')).toEqual([]);
    expect(readState).not.toHaveBeenCalled();
  });

  it('Wrong secret refused', async () => {
    const { provider } = fakeProvider();

    const response = await post(provider, { id: 'evt_1', customers: ['user_a'] }, 'wrong');

    expect(response.status).toBe(401);
    expect(await events()).toEqual([]);
  });

  it('Duplicate webhook saved once', async () => {
    const { provider } = fakeProvider();
    const body = { id: 'evt_1', customers: ['user_a'] };

    const answers = [await post(provider, body), await post(provider, body)];

    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(await events()).toHaveLength(1);
  });

  it('Webhook with a NUL character saved', async () => {
    const { provider } = fakeProvider();

    const response = await post(provider, { id: 'evt_1', customers: ['user_a'], displayName: 'a\u0000b' });

    expect(response.status).toBe(200);
    const saved = await events();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.payload).toEqual({ id: 'evt_1', customers: ['user_a'], displayName: 'ab' });
  });

  it('Event for an unknown user', async () => {
    const { provider, readState } = fakeProvider();
    await seedEvent('evt_1', { customers: ['nobody'] });

    await run(provider);
    await run(provider, () => at(day));

    expect(await eventNamed('evt_1')).toMatchObject({ status: 'unknown_user', attempts: 1 });
    expect(readState).not.toHaveBeenCalled();
  });

  it('Two workers take each event once', async () => {
    const { provider, customersIn, readState } = fakeProvider();
    const customers = ['user_a', 'user_b', 'user_c', 'user_d'];
    for (const customer of customers) {
      await createUser(customer);
      await seedEvent(`evt_${customer}`, { customers: [customer] });
    }
    // The first run holds its first read until the second run is over, so the second run leases
    // while the first one holds every event.
    let firstHasRead: (value: unknown) => void = () => undefined;
    let secondIsOver: (value: unknown) => void = () => undefined;
    const read = new Promise((resolve) => (firstHasRead = resolve));
    const over = new Promise((resolve) => (secondIsOver = resolve));
    readState.mockImplementationOnce(async () => {
      firstHasRead(undefined);
      await over;
      return { status: 'ok', purchases: [] };
    });

    const first = run(provider);
    await read;
    await run(provider);
    secondIsOver(undefined);
    await first;

    const taken = customersIn.mock.calls.map(([event]) => (event as FakeEvent).id);
    expect(taken.toSorted()).toEqual(customers.map((customer) => `evt_${customer}`));
    expect((await events()).map(({ status, attempts }) => ({ status, attempts }))).toEqual(
      customers.map(() => ({ status: 'processed', attempts: 1 })),
    );
  });

  it('Out-of-order webhook changes nothing', async () => {
    const { provider } = fakeProvider({ user_a: [yearly] });
    await createUser('user_a');
    await seedEvent('evt_newer', { customers: ['user_a'] });
    await run(provider);
    const rows = await context().tables.rows('purchase');
    const lines = await context().tables.rows('purchaseEvent');

    await seedEvent('evt_older', { customers: ['user_a'] }, { receivedAt: at(-minute) });
    await run(provider, () => at(minute));

    expect(await eventNamed('evt_older')).toMatchObject({ status: 'processed' });
    expect(await context().tables.rows('purchase')).toEqual(rows);
    expect(await context().tables.rows('purchaseEvent')).toEqual(lines);
  });

  it('Failing event tried again later', async () => {
    const { provider, readState } = fakeProvider();
    let time = now;
    // The read fails one minute into the run; the retry counts from the failure.
    readState.mockImplementation(() => {
      time = at(minute);
      return Promise.reject(new Error('provider down'));
    });
    await createUser('user_a');
    await seedEvent('evt_1', { customers: ['user_a'] });

    await run(provider, () => time);
    await run(provider, () => at(2 * minute));

    expect(await eventNamed('evt_1')).toMatchObject({ status: 'pending', attempts: 1, nextAttemptAt: at(3 * minute) });
    expect(readState).toHaveBeenCalledTimes(1);
  });

  it('Event failed after the last attempt', async () => {
    const { provider, readState } = fakeProvider();
    readState.mockRejectedValue(new Error('provider down'));
    await createUser('user_a');
    await seedEvent('evt_1', { customers: ['user_a'] }, { attempts: 5 });

    await run(provider);
    await run(provider, () => at(day));

    expect(await eventNamed('evt_1')).toMatchObject({ status: 'failed', attempts: 6 });
    expect(readState).toHaveBeenCalledTimes(1);
  });

  it('Failed attempt keeps its error', async () => {
    const { provider, readState } = fakeProvider();
    readState.mockRejectedValueOnce(new Error('RevenueCat is down')).mockRejectedValueOnce(new Error('Still down'));
    await createUser('user_a');
    await seedEvent('evt_1', { customers: ['user_a'] });

    await run(provider);
    await run(provider, () => at(day));

    const event = await eventNamed('evt_1');
    expect(event).toMatchObject({ status: 'pending', attempts: 2 });
    expect(event?.lastError).toMatch(/Still down/);
  });

  it('Event of an unregistered provider failed at once', async () => {
    const { provider } = fakeProvider();
    await seedEvent('evt_1', { customers: ['user_a'] }, { provider: 'gone' });

    await run(provider);
    await run(provider, () => at(day));

    const event = await eventNamed('evt_1');
    expect(event).toMatchObject({ status: 'failed', attempts: 1 });
    expect(event?.lastError).toMatch(/gone/);
  });

  it('One failing event does not stop the others', async () => {
    const { provider, readState } = fakeProvider();
    readState.mockImplementation((customer) =>
      customer === 'user_b' ? Promise.reject(new Error('read failed')) : Promise.resolve({ status: 'ok', purchases: [] }),
    );
    for (const customer of ['user_a', 'user_b', 'user_c']) {
      await createUser(customer);
      await seedEvent(`evt_${customer}`, { customers: [customer] });
    }

    await run(provider);

    expect((await events()).map(({ externalEventId, status }) => [externalEventId, status]).toSorted()).toEqual([
      ['evt_user_a', 'processed'],
      ['evt_user_b', 'pending'],
      ['evt_user_c', 'processed'],
    ]);
    expect((await eventNamed('evt_user_b'))?.lastError).toMatch(/read failed/);
  });

  it('Each event is read with its own payload', async () => {
    const { provider, readState } = fakeProvider();
    await createUser('user_a');
    await seedEvent('evt_1', { customers: ['user_a'] });
    await seedEvent('evt_2', { customers: ['user_a'] });

    await run(provider);

    expect(readState.mock.calls.map(([customer, event]) => [customer, (event as FakeEvent).id]).toSorted()).toEqual([
      ['user_a', 'evt_1'],
      ['user_a', 'evt_2'],
    ]);
  });

  it('Old events pruned', async () => {
    const { provider } = fakeProvider();
    await seedEvent('evt_old', {}, { receivedAt: at(-91 * day) });
    await seedEvent('evt_recent', {}, { receivedAt: at(-89 * day) });

    await run(provider);

    expect((await events()).map((row) => row.externalEventId)).toEqual(['evt_recent']);
  });
  const catalogEvent = { id: 'evt_price', catalog: true };

  /** The fake provider, its events with `catalog` changing its catalog, and a core that tells `told` about them. */
  const startWithCatalogHook = async () => {
    const { provider } = fakeProvider();
    provider.webhook.catalogChanged = (event) => (event as { catalog?: boolean }).catalog === true;
    const told = vi.fn<OnCatalogChange>();
    const auth = await context().startAuth([
      subscriptions({ db: context().db, products: [], providers: [provider], hooks: { onCatalogChange: told } }),
    ]);
    const send = (secret?: string) => auth.handler(webhookRequest(catalogEvent, secret));
    return { auth, told, send };
  };

  const change = { provider: 'fake', account: 'project_1', event: catalogEvent };

  it('Catalog change told at once', async () => {
    const { told, send } = await startWithCatalogHook();

    const response = await send();

    expect(response.status).toBe(200);
    expect(told).toHaveBeenCalledExactlyOnceWith(change);
  });

  it('Unsigned catalog change not told', async () => {
    const { told, send } = await startWithCatalogHook();

    const response = await send('wrong');

    expect(response.status).toBe(401);
    expect(told).not.toHaveBeenCalled();
  });

  it('Failing catalog hook keeps the event', async () => {
    const { auth, told, send } = await startWithCatalogHook();
    told.mockRejectedValueOnce(new Error('the project is down'));

    const response = await send();
    await auth.api.sweep();

    expect(response.status).toBe(200);
    expect(told.mock.calls).toEqual([[change], [change]]);
    expect(await context().tables.rows('providerEvent')).toEqual([expect.objectContaining({ status: 'processed' })]);
  });

  it('Hanging catalog hook holds up no purchase event', async () => {
    const { auth, told } = await startWithCatalogHook();
    await createUser('user_a');
    await seedEvent(catalogEvent.id, { catalog: true } as FakeEvent, { receivedAt: at(-minute) });
    await seedEvent('evt_purchase', { customers: ['user_a'] });
    told.mockImplementation(() => {
      // Only the timers set from here on are faked: the ones that limit the hook.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      return new Promise<never>(() => undefined);
    });

    try {
      const swept = auth.api.sweep();
      await vi.waitFor(() => {
        expect(told).toHaveBeenCalled();
      });
      expect(await eventNamed('evt_purchase')).toMatchObject({ status: 'processed' });

      await vi.advanceTimersByTimeAsync(30_000);
      await swept;
    } finally {
      vi.useRealTimers();
    }

    expect(await eventNamed(catalogEvent.id)).toMatchObject({ status: 'pending', lastError: expect.stringMatching(/30 seconds/) as string });
  });
});
