import { isDeepStrictEqual } from 'node:util';

import { endsAccess, givesAccess, trackAccess, type AccessOptions } from './access.js';
import type { SyncCatalog } from './catalog.js';
import { newId, type channels, type endReasons, type environments, type historyTypes } from './schema/values.js';
import type { CustomerLink, EndValues, HistoryLine, PurchaseValues, Store, StoredPurchase } from './store.js';
import { purchaseColumns } from './store-columns.js';

/** One purchase as a provider reports it now, in the core's terms. */
export interface NeutralPurchase {
  /** The provider's id of the purchase; with the provider, account and environment it is the row's key. */
  externalId: string;
  environment: (typeof environments)[number];
  channel: (typeof channels)[number];
  externalProductId: string;
  kind: 'subscription' | 'one_time';
  periodStart: Date | null;
  periodEnd: Date | null;
  trialEndsAt: Date | null;
  /** Null means lifetime access. */
  accessEndsAt: Date | null;
  willRenew: boolean;
  endedAt: Date | null;
  endReason: (typeof endReasons)[number] | null;
  /** The provider still reports a billing issue (store grace, design D5). */
  billingIssue: boolean;
  providerData: Record<string, unknown>;
  /** What the subscriber is charged per renewal, in the currency's smallest unit; left out when the read does not say. */
  price?: { amount: number; currency: string };
}

/** What caused the write; its ids go on every history line. */
export interface WriteCause {
  providerEventId?: string | undefined;
  actorId?: string | undefined;
  reason?: string | undefined;
}

export interface WriteInput {
  provider: string;
  account: string;
  /** The provider's customer the purchases were read from. */
  customerId: string;
  userId: string;
  purchases: readonly NeutralPurchase[];
  cause: WriteCause;
}

export interface Logger {
  warn: (message: string) => void;
}

interface WriterDeps {
  store: Store;
  logger: Logger;
  access: AccessOptions;
  /** How long a row stays unlisted before a read that still does not list it ends it, in ms (design D7). */
  missingGap: number;
  /** Run once for a read that lists a provider product id with no mapping (design D10). */
  syncCatalog: SyncCatalog;
}

type HistoryType = (typeof historyTypes)[number];

/** A history line of the user's row, with the cause's ids; the caller or the store adds the row's state. */
export const historyLine = (userId: string, type: HistoryType, cause: WriteCause, occurredAt: Date, seq = 0): Omit<HistoryLine, 'state'> => ({
  userId,
  type,
  actorId: cause.actorId ?? null,
  reason: cause.reason ?? null,
  providerEventId: cause.providerEventId ?? null,
  occurredAt,
  seq,
});

/**
 * The values that end a stored row now: `ended_at` now, `access_ends_at` now unless it is already
 * earlier, and marked reported only when the row still gave access (`endsAccess`), so a row whose
 * access had already passed is left for `sweep()` to report.
 */
export const endNow = (stored: StoredPurchase, now: Date): EndValues => {
  const accessEndsAt = givesAccess(stored.accessEndsAt, now) ? now : stored.accessEndsAt;
  return {
    endedAt: now,
    accessEndsAt,
    ...(endsAccess(stored.accessEndsAt, accessEndsAt, now) ? { accessChangeNotifiedAt: now } : {}),
  };
};

/** `a` is later than `b`; null is lifetime, later than any date. */
const isLater = (a: Date | null, b: Date | null) => (a === null ? b !== null : b !== null && a > b);

/** Access past the period end: a grace period. */
const inGrace = (row: Pick<PurchaseValues, 'accessEndsAt' | 'periodEnd'>) =>
  row.periodEnd !== null && isLater(row.accessEndsAt, row.periodEnd);

const sameTime = (a: Date | null, b: Date | null) => a?.getTime() === b?.getTime();

/**
 * An ended row read again as ended in the same billing period keeps the earliest end seen and that
 * end's reason (the stored one when both ends are equal), so a provider that ends a row at the
 * read's time writes nothing on the next read, a reason only a webhook carried survives the reads
 * after it, and an earlier end is taken. A new period that ends again is taken as it is.
 */
const withStoredEnd = (purchase: NeutralPurchase, stored: StoredPurchase | undefined): NeutralPurchase =>
  stored?.endedAt != null &&
  purchase.endedAt !== null &&
  purchase.endedAt >= stored.endedAt &&
  sameTime(purchase.periodEnd, stored.periodEnd)
    ? { ...purchase, endedAt: stored.endedAt, endReason: stored.endReason }
    : purchase;

const accessEndsAt = (purchase: NeutralPurchase, stored: StoredPurchase | undefined) => {
  let access = purchase.accessEndsAt;
  // A stored grace end is not lowered while the provider still reports the billing issue.
  if (purchase.billingIssue && purchase.endedAt === null && stored !== undefined && isLater(stored.accessEndsAt, access)) {
    access = stored.accessEndsAt;
  }
  if (purchase.endedAt !== null && isLater(access, purchase.endedAt)) access = purchase.endedAt;
  return access;
};

/** The history types of one write, in the order the changes happened. */
const historyOf = (stored: StoredPurchase | undefined, next: PurchaseValues) => {
  if (stored === undefined) return ['started'] satisfies HistoryType[];
  const types: HistoryType[] = [];
  if (stored.userId !== next.userId) types.push('transferred');
  if (stored.endedAt !== null && next.endedAt === null) types.push('restored');
  if (stored.externalProductId !== next.externalProductId) types.push('plan_changed');
  if (next.periodEnd !== null && (stored.periodEnd === null || next.periodEnd > stored.periodEnd)) types.push('renewed');
  if (stored.willRenew && !next.willRenew) types.push('cancelled');
  if (!stored.willRenew && next.willRenew) types.push('uncancelled');
  // Without a billing issue, access past the period end is only a renewal margin, not grace.
  if (next.billingIssue && inGrace(next) && !(stored.billingIssue && inGrace(stored))) types.push('grace_started');
  if (stored.endedAt === null && next.endedAt !== null) types.push(next.endReason === 'refund' ? 'refunded' : 'expired');
  return types;
};

const unchanged = (stored: StoredPurchase, next: PurchaseValues) =>
  purchaseColumns.every((column) => isDeepStrictEqual(stored[column], next[column]));

/**
 * The id a new link gets: the same for every write of one customer, so two writes that both find
 * no link agree on it, and neither history snapshot holds an id the other replaced.
 */
export const linkId = async (customer: Omit<CustomerLink, 'userId'>) => {
  const key = JSON.stringify([customer.provider, customer.account, customer.environment, customer.externalCustomerId]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

/** What a read looks up once for all its purchases: the customer's link id per environment, and the mapped product kinds. */
interface ReadLookups {
  linkIds: Map<string, string>;
  kinds: Map<string, string>;
}

const lookUp = async ({ store, logger, syncCatalog }: WriterDeps, { provider, account, customerId, purchases }: WriteInput): Promise<ReadLookups> => {
  const links = await store.findCustomerIds(provider, account, customerId);
  const productIds = [...new Set(purchases.map((purchase) => purchase.externalProductId))];
  const kindsNow = async () => new Map((await store.mappedKinds(provider, account, productIds)).map((row) => [row.externalProductId, row.kind]));
  let kinds = await kindsNow();
  // A product id with no mapping may be new at the provider: one catalog sync, then the kinds again.
  if (productIds.some((id) => !kinds.has(id))) {
    await syncCatalog(logger, { provider, account });
    kinds = await kindsNow();
  }
  return { linkIds: new Map(links.map((link) => [link.environment, link.id])), kinds };
};

const renews = (row: Pick<StoredPurchase, 'willRenew' | 'endedAt'>) => row.willRenew && row.endedAt === null;

/** Logs each row that began to renew beside another renewing row of the same access, once per pair; neither is cancelled. */
const warnPaidTwice = async ({ store, logger, access }: WriterDeps, userId: string, began: readonly string[]) => {
  if (began.length === 0) return;
  const renewing = (await store.listPurchases(userId)).filter(
    (row) => renews(row) && (access.acceptSandbox || row.environment === 'production'),
  );
  const lines = await store.productEntitlements();
  const gives = (key: string | null) => lines.flatMap((line) => (line.key === key && line.entitlement !== null ? [line.entitlement] : []));
  const checked = new Set<string>();
  for (const added of renewing.filter((row) => began.includes(row.id))) {
    checked.add(added.id);
    const wanted = new Set(gives(added.productKey));
    const other = renewing.find((row) => !checked.has(row.id) && gives(row.productKey).some((entitlement) => wanted.has(entitlement)));
    if (other === undefined) continue;
    logger.warn(`subscriptions: user ${userId} pays twice for the same access: purchases ${other.id} and ${added.id} both renew`);
  }
};

/** Saves made for one purchase before the writer gives up on a row other writes keep changing. */
const maxSaves = 5;

/** Saves one purchase of a read; answers the row's id when the save made it begin to renew for the user. */
const writePurchase = async (
  deps: WriterDeps,
  tracked: ReturnType<typeof trackAccess>,
  input: WriteInput,
  { linkIds, kinds }: ReadLookups,
  purchase: NeutralPurchase,
) => {
  const { store, logger } = deps;
  const { provider, account, userId, cause } = input;
  const { environment, externalId, externalProductId } = purchase;
  const customer = { provider, account, environment, externalCustomerId: input.customerId };
  const customerId = linkIds.get(environment) ?? (await linkId(customer));
  // The row keeps the store's kind; the product is read through `provider_product` when access is checked.
  const productKind = kinds.get(externalProductId);
  if (productKind === undefined) {
    logger.warn(`subscriptions: no product for provider ${provider}, account ${account}, external product ${externalProductId}`);
  } else if (productKind !== purchase.kind) {
    logger.warn(
      `subscriptions: purchase ${externalId} of provider ${provider}, account ${account} is ${purchase.kind} but its product is ${productKind}`,
    );
  }

  // In its stored form (JSON drops `undefined`, turns a date into a string), so a read that
  // repeats it compares equal to the stored row.
  const providerData = JSON.parse(JSON.stringify(purchase.providerData)) as Record<string, unknown>;
  // A save that finds the row changed since it was read reads it again and works out the changes again.
  for (let save = 0; save < maxSaves; save++) {
    const stored = await store.findPurchase({ provider, account, environment, externalId });
    const current = withStoredEnd(purchase, stored);
    // A read that says no price keeps the one stored for the same product.
    const kept = stored?.externalProductId === externalProductId ? stored : undefined;
    const next: PurchaseValues = {
      id: stored?.id ?? newId(),
      userId,
      customerId,
      provider,
      account,
      environment,
      externalId,
      channel: purchase.channel,
      externalProductId,
      kind: purchase.kind,
      periodStart: purchase.periodStart,
      periodEnd: purchase.periodEnd,
      trialEndsAt: purchase.trialEndsAt,
      accessEndsAt: accessEndsAt(current, stored),
      willRenew: purchase.willRenew,
      billingIssue: purchase.billingIssue,
      scheduledExternalProductId: stored?.scheduledExternalProductId ?? null,
      scheduledAt: stored?.scheduledAt ?? null,
      endedAt: current.endedAt,
      endReason: current.endReason,
      providerData,
      priceAmount: purchase.price?.amount ?? kept?.priceAmount ?? null,
      priceCurrency: purchase.price?.currency ?? kept?.priceCurrency ?? null,
    };
    if (stored !== undefined && unchanged(stored, next)) return;

    const occurredAt = new Date();
    const lines: HistoryLine[] = historyOf(stored, next).map((type, seq) => ({
      ...historyLine(userId, type, cause, occurredAt, seq),
      state: next,
    }));
    const notifiedAt = endsAccess(stored?.accessEndsAt, next.accessEndsAt, occurredAt) ? occurredAt : undefined;
    const users = stored === undefined ? [userId] : [userId, stored.userId];
    if (await tracked.save(users, () => store.savePurchase({ id: customerId, ...customer, userId }, next, lines, stored, notifiedAt))) {
      const renewedBefore = stored?.userId === userId && renews(stored);
      return renews(next) && !renewedBefore ? next.id : undefined;
    }
  }
  throw new Error(`subscriptions: purchase ${externalId} of provider ${provider} changed under every save.`);
};

const rowKey = (row: Pick<NeutralPurchase, 'environment' | 'externalId'>) => JSON.stringify([row.environment, row.externalId]);

/**
 * A read that did not list a stored row that is not ended: the first such read notes when; a
 * later one, once the row has been missing for the gap, ends it now with an `expired` line.
 */
const missRead = async ({ store, missingGap }: WriterDeps, tracked: ReturnType<typeof trackAccess>, stored: StoredPurchase, cause: WriteCause) => {
  const now = new Date();
  if (stored.missingSince === null) {
    await store.saveMiss(stored, { missingSince: now }, undefined);
    return;
  }
  if (now.getTime() - stored.missingSince.getTime() < missingGap) return;
  const values = { missingSince: stored.missingSince, ...endNow(stored, now), endReason: 'expired' as const };
  const line: HistoryLine = { ...historyLine(stored.userId, 'expired', cause, now), state: { ...stored, ...values } };
  await tracked.save([stored.userId], () => store.saveMiss(stored, values, line));
};

/**
 * Saves one customer's purchases from one provider account, as a read listed them, writing only
 * what changed. Then the rule for rows the read did not list (design D7): a listed row's
 * `missing_since` is cleared, an unlisted row that is not ended is missed. Last, `onAccessChange` is
 * called once for each user whose entitlements the saves changed, also when a save fails: the
 * saves before it are committed, so their changes are reported before the error is thrown.
 */
export const writePurchases = async (deps: WriterDeps, input: WriteInput): Promise<void> => {
  const { store } = deps;
  const tracked = trackAccess(store, deps.access, deps.logger);
  try {
    const lookups = await lookUp(deps, input);
    const began: string[] = [];
    for (const purchase of input.purchases) {
      const id = await writePurchase(deps, tracked, input, lookups, purchase);
      if (id !== undefined) began.push(id);
    }

    const listed = new Set(input.purchases.map(rowKey));
    const live = await store.liveRowsOf(input.provider, input.account, input.customerId);
    await store.clearMisses(live.filter((row) => row.missingSince !== null && listed.has(rowKey(row))).map((row) => row.id));
    for (const row of live) if (!listed.has(rowKey(row))) await missRead(deps, tracked, row, input.cause);

    // After every save, so a row the read also replaces is no longer renewing. The rows are stored, so a failure only logs.
    await warnPaidTwice(deps, input.userId, began).catch((error: unknown) => {
      deps.logger.warn(`subscriptions: could not check user ${input.userId} for double payment: ${String(error)}`);
    });
  } finally {
    await tracked.report();
  }
};

/**
 * A read answered `unknown_customer` for a customer with missing rows: they keep their access
 * until `access_ends_at` (only an `ok` read ends a row), so each is logged for the project to see.
 */
export const warnUnknownMissing = async (
  { store, logger }: Pick<WriterDeps, 'store' | 'logger'>,
  provider: string,
  account: string,
  customer: string,
) => {
  for (const row of await store.liveRowsOf(provider, account, customer)) {
    if (row.missingSince === null) continue;
    logger.warn(
      `subscriptions: provider ${provider}, account ${account} does not know customer ${customer}; missing row ${row.id} keeps its access until it ends`,
    );
  }
};
