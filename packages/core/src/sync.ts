import type { BetterAuthOptions } from 'better-auth';
import { APIError, createAuthEndpoint, sessionMiddleware } from 'better-auth/api';

import { entitlementsOf, reportEndedByTime, type AccessOptions } from './access.js';
import type { SyncCatalog } from './catalog.js';
import { purchaseView } from './can.js';
import { findProvider, type Provider } from './provider.js';
import { customerKey, processEvents } from './queue.js';
import type { CustomerLink, DueCandidate, Store } from './store.js';
import { minute } from './time.js';
import type { OnCatalogChange } from './webhook.js';
import { warnUnknownMissing, writePurchases, type Logger, type WriteCause } from './writer.js';

/** Design D7. */
const syncsPerMinute = 10;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Where Better Auth makes uuid user ids, an id that is not a uuid is no user. A provider's own ids
 * (RevenueCat's `$RCAnonymousID:…`) are then never looked up, which Postgres would refuse.
 */
const canBeUserId = (options: BetterAuthOptions, id: string) => options.advanced?.database?.generateId !== 'uuid' || uuid.test(id);

/** The schedule in ms. */
export type SweepTiming = Record<'lead' | 'minGap' | 'maxGap' | 'window' | 'missingGap', number>;

export interface SyncDeps {
  store: Store;
  providers: readonly Provider[];
  access: AccessOptions;
  timing: SweepTiming;
  syncCatalog: SyncCatalog;
  /** Writes the declared products when this build could not (plugin.ts). */
  productsWritten: (logger: Logger) => Promise<void>;
  onCatalogChange: OnCatalogChange | undefined;
}

/** Reads one customer now and writes what the read lists, its lines carrying what caused the read; answers the read's status. */
export const readCustomer = async (
  { store, access, timing, syncCatalog }: SyncDeps,
  logger: Logger,
  provider: Provider,
  customer: string,
  userId: string,
  cause: WriteCause,
) => {
  const read = await provider.readState(customer);
  if (read.status === 'ok') {
    await writePurchases(
      { store, logger, access, missingGap: timing.missingGap, syncCatalog },
      { provider: provider.id, account: provider.account, customerId: customer, userId, purchases: read.purchases, cause },
    );
  } else if (read.status === 'unknown_customer') {
    await warnUnknownMissing({ store, logger }, provider.id, provider.account, customer);
  }
  return read.status;
};

/** The customers a sync reads: every customer linked to the user, and the user's own id at each provider with no link. */
const customersOf = async (store: Store, providers: readonly Provider[], userId: string) => {
  const links = eachOnce(await store.linkedCustomers(userId));
  return providers.flatMap((provider) => {
    const linked = links
      .filter((link) => link.provider === provider.id && link.account === provider.account)
      .map((link) => link.externalCustomerId);
    return (linked.length > 0 ? linked : [userId]).map((customer) => ({ provider, customer }));
  });
};

/** Reads every customer of the user at every provider and writes what they list; answers whether all could be read. */
export const readUser = async (deps: SyncDeps, logger: Logger, userId: string) => {
  let allRead = true;
  for (const { provider, customer } of await customersOf(deps.store, deps.providers, userId)) {
    if ((await readCustomer(deps, logger, provider, customer, userId, { reason: 'sync' })) === 'unavailable') allRead = false;
  }
  return allRead;
};

/**
 * The due rule (design D7) of a row that is not ended, on `checked_at` (the last sweep attempt,
 * whatever it answered). The lead mark (its end minus the lead) makes the row due once: until a
 * check after it. The end and the end of the missing gap repeat: from the later of them that has
 * passed, the row is due right away, then whenever the time since the last check is at least the
 * time from the mark to that check, kept between the minimum and the maximum gap (about 1, 2, 4
 * hours after it and so on, up to daily, by default). So it is read once in the lead, again and
 * again after its end until `window` (the caller's query keeps only those rows), and after its
 * missing gap with no such limit. A missing row ends at the first `ok` read that still does not
 * list it; while reads fail or answer unknown it keeps its access until `access_ends_at`.
 */
const isDue = (row: DueCandidate, now: number, { lead, minGap, maxGap, missingGap }: SweepTiming) => {
  const end = row.accessEndsAt?.getTime();
  const checked = row.checkedAt?.getTime();
  const unchecked = (mark: number) => mark <= now && (checked === undefined || checked < mark);
  if (end !== undefined && unchecked(end - lead)) return true;
  const marks = [
    ...(end === undefined ? [] : [end]),
    ...(row.missingSince === null ? [] : [row.missingSince.getTime() + missingGap]),
  ].filter((mark) => mark <= now);
  if (marks.length === 0) return false;
  const mark = Math.max(...marks);
  return unchecked(mark) || (checked !== undefined && now - checked >= Math.min(Math.max(checked - mark, minGap), maxGap));
};

/** Each provider account's customer once: the first of its links. */
const eachOnce = (links: readonly CustomerLink[]) => {
  const seen = new Set<string>();
  return links.filter((link) => {
    const key = customerKey(link.provider, link.account, link.externalCustomerId);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** The sync route and `sweep()` (design D7). */
export const syncEndpoints = (deps: SyncDeps) => {
  const { store, providers, access, timing, syncCatalog } = deps;
  return {
    syncPurchases: createAuthEndpoint('/subscriptions/sync', { method: 'POST', use: [sessionMiddleware] }, async (ctx) => {
      const userId = ctx.context.session.user.id;
      const now = Date.now();
      // In the database, so the limit holds where the plugin is built for every request.
      if ((await store.countSync(userId, new Date(now), new Date(now - minute))) > syncsPerMinute) {
        throw new APIError('TOO_MANY_REQUESTS', { message: 'Too many syncs; try again in a minute.' });
      }

      if (!(await readUser(deps, ctx.context.logger, userId))) throw new APIError('SERVICE_UNAVAILABLE', { message: 'A payment provider is unavailable; try again later.' });

      const rows = await store.listPurchases(userId);
      return {
        entitlements: await entitlementsOf(store, access, userId),
        purchases: rows.map((row) => purchaseView(findProvider(providers, row.provider, row.account), row)),
      };
    }),

    /** What the project's scheduler calls; answers how many events it took, customers it read, and reads and catalogs that failed. */
    sweep: createAuthEndpoint.serverOnly({ method: 'POST' }, async (ctx) => {
      const { internalAdapter, logger } = ctx.context;
      await deps.productsWritten(logger);
      const { taken: events, read, processCatalogChanges } = await processEvents({
        store,
        providers,
        access,
        logger,
        clock: () => new Date(),
        userExists: async (id) => canBeUserId(ctx.context.options, id) && (await internalAdapter.findUserById(id)) !== null,
        missingGap: timing.missingGap,
        syncCatalog,
        onCatalogChange: deps.onCatalogChange,
      });
      let failures = await syncCatalog(logger);

      const now = Date.now();
      const from = new Date(now - timing.window);
      const candidates = await store.dueCandidates({ from, dueBy: new Date(now + timing.lead) });
      let customers = 0;
      // The due rows of each customer, built once; production links come first.
      const dueByCustomer = new Map<string, { link: DueCandidate; ids: string[] }>();
      for (const row of candidates) {
        if (!isDue(row, now, timing)) continue;
        const key = customerKey(row.provider, row.account, row.externalCustomerId);
        const entry = dueByCustomer.get(key);
        if (entry === undefined) dueByCustomer.set(key, { link: row, ids: [row.id] });
        else entry.ids.push(row.id);
      }
      for (const [key, { link, ids }] of dueByCustomer) {
        const provider = findProvider(providers, link.provider, link.account);
        if (provider === undefined) continue;
        // A customer an event already had read in this run is not read again; its due rows count as checked.
        if (read.has(key)) {
          await store.markChecked(ids, new Date());
          continue;
        }
        const customer = `customer ${link.externalCustomerId} of provider ${provider.id}`;
        try {
          // Every attempt moves the due rows' schedule, whatever the read answers, so a customer the
          // provider does not know or cannot read now waits for the next slot, not the next sweep.
          const status = await readCustomer(deps, logger, provider, link.externalCustomerId, link.userId, { reason: 'sweep' }).finally(() =>
            store.markChecked(ids, new Date()),
          );
          if (status === 'unavailable') {
            failures++;
            logger.warn(`subscriptions: sweep could not read ${customer}: unavailable`);
          } else {
            customers++;
          }
        } catch (error) {
          failures++;
          logger.warn(`subscriptions: sweep could not read ${customer}: ${String(error)}`);
        }
      }

      await reportEndedByTime(store, access, logger, from);
      await processCatalogChanges();
      return { events, customers, failures };
    }),
  };
};
