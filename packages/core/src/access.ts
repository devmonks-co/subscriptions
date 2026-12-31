import { isDeepStrictEqual } from 'node:util';

import { eq, gt, isNull, or, type Column } from 'drizzle-orm';

import type { Store } from './store.js';
import type { Logger } from './writer.js';

/** Called after a write that changed the user's set of entitlements, with the set as stored now. */
export type OnAccessChange = (userId: string, accessNow: readonly string[]) => Promise<void> | void;

export interface AccessOptions {
  acceptSandbox: boolean;
  onAccessChange: OnAccessChange | undefined;
}

/**
 * The access rule (design D4), half one: a row's access is not over at `now` while its
 * `access_ends_at` is null (lifetime) or later than `now`.
 */
export const givesAccess = (accessEndsAt: Date | null, now: Date) => accessEndsAt === null || accessEndsAt > now;

/** Half one as SQL, for either dialect's `access_ends_at` column. */
export const accessNotOver = (accessEndsAt: Column, now: Date) => or(isNull(accessEndsAt), gt(accessEndsAt, now));

/** The access rule, half two: sandbox rows count only when `acceptSandbox` is true. */
export const environmentAccepted = (environment: Column, acceptSandbox: boolean) =>
  acceptSandbox ? undefined : eq(environment, 'production');

/**
 * A write ends a row's access when the row gave access before it (or did not exist) and gives
 * none after it. Such a write reports the loss through the hook, so it marks the row reported and
 * `sweep()` does not report it again.
 */
export const endsAccess = (before: Date | null | undefined, after: Date | null, now: Date) =>
  !givesAccess(after, now) && (before === undefined || givesAccess(before, now));

/** The user's entitlements now; the access check reads the same list. */
export const entitlementsOf = (store: Store, options: AccessOptions, userId: string) =>
  store.entitlementsOf(userId, new Date(), options.acceptSandbox);

/** Calls the hook; the write is committed, so a failing hook is logged and never fails or undoes it. */
const callHook = async (hook: OnAccessChange, logger: Logger, userId: string, accessNow: readonly string[]) => {
  try {
    await hook(userId, accessNow);
  } catch (error) {
    logger.warn(`subscriptions: onAccessChange failed for user ${userId}: ${String(error)}`);
  }
};

/** Calls for one change at most this many times when other writes keep moving the set. */
const maxCalls = 3;

/**
 * Calls the hook when `after` differs from `before`. `after` is the user's full list when it was
 * read; another write may change it before the hook returns, so the list is read again after each
 * call, and the hook is called again while it moved. The hook may so be called more than once for
 * one change, and the last call carries the list as stored.
 */
const deliver = async (
  store: Store,
  options: AccessOptions,
  logger: Logger,
  hook: OnAccessChange,
  userId: string,
  before: readonly string[],
  after: readonly string[],
) => {
  let was = before;
  let now = after;
  for (let calls = 0; calls < maxCalls && !isDeepStrictEqual(was, now); calls++) {
    await callHook(hook, logger, userId, now);
    was = now;
    now = await entitlementsOf(store, options, userId);
  }
};

/**
 * Notes each user's entitlements before the first save that may touch them; `report` then calls
 * `onAccessChange` for every user a save changed whose set of entitlements is now different
 * (see `deliver`); an error from the hook is logged.
 */
export const trackAccess = (store: Store, options: AccessOptions, logger: Logger) => {
  const before = new Map<string, readonly string[]>();
  const saved = new Set<string>();
  const hook = options.onAccessChange;
  return {
    /** Runs `write`, which answers whether it saved a change for these users. */
    save: async (userIds: readonly string[], write: () => Promise<boolean>) => {
      if (hook !== undefined) {
        for (const userId of userIds) {
          if (!before.has(userId)) before.set(userId, await entitlementsOf(store, options, userId));
        }
      }
      const changed = await write();
      if (changed) for (const userId of userIds) saved.add(userId);
      return changed;
    },
    report: async () => {
      if (hook === undefined) return;
      for (const userId of saved) {
        const was = before.get(userId) ?? [];
        await deliver(store, options, logger, hook, userId, was, await entitlementsOf(store, options, userId));
      }
    },
  };
};

/**
 * One write for these users: tracks their entitlements, runs `write` (which answers whether it
 * saved), then calls `onAccessChange` for each user whose set it changed. Answers whether it saved.
 */
export const saveAndReport = async (
  store: Store,
  options: AccessOptions,
  logger: Logger,
  userIds: readonly string[],
  write: () => Promise<boolean>,
) => {
  const tracked = trackAccess(store, options, logger);
  const saved = await tracked.save(userIds, write);
  await tracked.report();
  return saved;
};

/**
 * Calls `onAccessChange` for the users whose rows' access ended by time after `from` and was not
 * reported yet, by an earlier run or by the write that ended it. The rows are marked first, so
 * two runs never report one row twice and a report is delivered at most once. Rows that ended
 * at or before `from` are marked and not reported. The user's set before is the set now plus
 * what the reported rows gave.
 */
export const reportEndedByTime = async (store: Store, options: AccessOptions, logger: Logger, from: Date) => {
  const claimed = (await store.claimEndedByTime(new Date())).filter((row) => row.accessEndsAt !== null && row.accessEndsAt > from);
  const hook = options.onAccessChange;
  if (hook === undefined || claimed.length === 0) return;
  const gave = await store.entitlementsOfRows(
    claimed.map((row) => row.id),
    options.acceptSandbox,
  );
  for (const userId of new Set(claimed.map((row) => row.userId))) {
    const after = await entitlementsOf(store, options, userId);
    const lost = new Set(gave.filter((row) => row.userId === userId && !after.includes(row.entitlement)).map((row) => row.entitlement));
    if (lost.size > 0) await deliver(store, options, logger, hook, userId, [...after, ...lost].toSorted(), after);
  }
};
