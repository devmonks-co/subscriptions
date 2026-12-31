import type { AccessOptions } from './access.js';
import type { SyncCatalog } from './catalog.js';
import { providerById, type Provider } from './provider.js';
import type { Store, StoredEvent } from './store.js';
import { day, minute } from './time.js';
import { tellCatalogChange, type OnCatalogChange } from './webhook.js';
import { warnUnknownMissing, writePurchases, type Logger } from './writer.js';

/** Design D6. */
const leaseMinutes = 5;
const maxAttempts = 6;
const keepDays = 90;
/** Events leased by one statement: few enough that a batch ends well within its lease. */
const batchSize = 10;
/** How long one `onCatalogChange` call may take before it counts as failed. */
const hookSeconds = 30;

interface QueueRun {
  store: Store;
  providers: readonly Provider[];
  /** Whether Better Auth has a user with this id. */
  userExists: (id: string) => Promise<boolean>;
  logger: Logger;
  access: AccessOptions;
  /** The time now; read for each lease and each failure. */
  clock: () => Date;
  /** In ms (design D7). */
  missingGap: number;
  syncCatalog: SyncCatalog;
  onCatalogChange?: OnCatalogChange | undefined;
}

const later = (date: Date, minutes: number) => new Date(date.getTime() + minutes * minute);

const withinHookTime = async <T>(call: Promise<T>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`subscriptions: onCatalogChange did not answer in ${String(hookSeconds)} seconds.`));
    }, hookSeconds * 1000);
  });
  try {
    return await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
};

/** A customer's user: the one its link names, else the user whose id is the customer id. */
const userOf = async (run: QueueRun, provider: Provider, customer: string) =>
  (await run.store.findLinkedUserId(provider.id, provider.account, customer)) ??
  ((await run.userExists(customer)) ? customer : undefined);

/** One provider account's customer, as a key. */
export const customerKey = (provider: string, account: string, customer: string) => JSON.stringify([provider, account, customer]);

/**
 * Reads and writes the event's customers, each with the event's payload; answers the event's
 * final status. Adds each customer whose read answered `ok` or `unknown_customer` to `read`.
 */
const processEvent = async (run: QueueRun, provider: Provider, event: StoredEvent, read: Set<string>) => {
  const told = await withinHookTime(tellCatalogChange(provider, event.payload, run.onCatalogChange));
  const customers = provider.webhook.customersIn(event.payload);
  if (customers.length === 0) return told ? 'processed' : 'ignored';
  const users: [customer: string, userId: string][] = [];
  for (const customer of customers) {
    const userId = await userOf(run, provider, customer);
    if (userId !== undefined) users.push([customer, userId]);
  }
  if (users.length === 0) return 'unknown_user';

  for (const [customer, userId] of users) {
    const state = await provider.readState(customer, event.payload);
    if (state.status === 'unavailable') throw new Error(`subscriptions: provider ${provider.id} is unavailable.`);
    if (state.status === 'ok') {
      await writePurchases(run, {
        provider: provider.id,
        account: provider.account,
        customerId: customer,
        userId,
        purchases: state.purchases,
        cause: { providerEventId: event.id },
      });
    } else {
      await warnUnknownMissing(run, provider.id, provider.account, customer);
    }
    read.add(customerKey(provider.id, provider.account, customer));
  }
  return 'processed';
};

/**
 * Prunes old events, then leases due events until none is left (design D6) and processes them,
 * all but the catalog changes: `processCatalogChanges` does those, so the caller runs it after the
 * work a slow `onCatalogChange` must not hold up. Answers how many events it took, and the
 * customers it read with an `ok` or `unknown_customer` answer (`customerKey`).
 */
export const processEvents = async (
  run: QueueRun,
): Promise<{ taken: number; read: Set<string>; processCatalogChanges: () => Promise<void> }> => {
  const { store, clock } = run;
  await store.pruneEvents(new Date(clock().getTime() - keepDays * day));

  let taken = 0;
  const read = new Set<string>();
  const process = async (event: StoredEvent) => {
    // `nextAttemptAt` is this run's lease end: the update applies only while the run holds it.
    const lease = { id: event.id, leaseEnds: event.nextAttemptAt };
    const provider = providerById(run.providers, event.provider);
    // No later attempt can do better: the provider was removed from the plugin's options.
    if (provider === undefined) {
      const lastError = `subscriptions: no provider ${event.provider} is registered.`;
      run.logger.warn(`subscriptions: event ${event.id} failed: ${lastError}`);
      await store.updateEvent(lease, { status: 'failed', lastError });
      return;
    }
    try {
      const status = await processEvent(run, provider, event, read);
      await store.updateEvent(lease, { status, processedAt: clock() });
    } catch (error) {
      const lastError = String(error);
      run.logger.warn(`subscriptions: event ${event.id} failed on attempt ${String(event.attempts)}: ${lastError}`);
      await store.updateEvent(lease, {
        lastError,
        ...(event.attempts >= maxAttempts ? { status: 'failed' } : { nextAttemptAt: later(clock(), 2 ** event.attempts) }),
      });
    }
  };

  const catalogChanges: StoredEvent[] = [];
  const processCatalogChanges = async () => {
    for (const event of catalogChanges) await process(event);
  };
  for (;;) {
    const now = clock();
    const leased = await store.leaseEvents(now, later(now, leaseMinutes), batchSize);
    if (leased.length === 0) return { taken, read, processCatalogChanges };
    taken += leased.length;
    for (const event of leased) {
      if (providerById(run.providers, event.provider)?.webhook.catalogChanged?.(event.payload) === true) catalogChanges.push(event);
      else await process(event);
    }
  }
};
