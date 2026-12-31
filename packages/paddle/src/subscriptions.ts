import type { NeutralPurchase } from '@devmonks/subscriptions-core';

import type { PaddleClient, Subscription } from './client.js';
import { refundOf, type Refund } from './refunds.js';

const day = 24 * 60 * 60 * 1000;
/** Paddle charges at the period end, so a paying user keeps access while it does (design D5). */
const renewalMarginMs = day;
/** How long access lasts past the start of an unpaid period (design, question 1). */
const pastDueAccessMs = 14 * day;

const dateOf = (value: string | null | undefined) => (value == null ? null : new Date(value));

type State = Pick<NeutralPurchase, 'periodEnd' | 'accessEndsAt' | 'willRenew' | 'endedAt' | 'endReason' | 'billingIssue'>;

const notEnded = { endedAt: null, endReason: null, billingIssue: false };

/** Undefined when Paddle's dates do not say until when: access with no end would read as lifetime access. */
const stateOf = (subscription: Subscription): State | undefined => {
  const { status, scheduled_change: change, current_billing_period: period } = subscription;
  if (status === 'canceled') {
    const canceledAt = dateOf(subscription.canceled_at);
    if (canceledAt === null) return undefined;
    return { ...notEnded, periodEnd: null, accessEndsAt: canceledAt, willRenew: false, endedAt: canceledAt, endReason: 'expired' };
  }
  if (status === 'paused') {
    const pausedAt = dateOf(subscription.paused_at);
    if (pausedAt === null) return undefined;
    return { ...notEnded, periodEnd: null, accessEndsAt: pausedAt, willRenew: change?.action === 'resume' };
  }
  if (period === null) return undefined;
  const stopsAt = change === null || change.action === 'resume' ? null : new Date(change.effective_at);
  const willRenew = stopsAt === null;
  if (status === 'past_due') {
    // The current period is the unpaid one, so the subscription is paid until it starts.
    const unpaidFrom = new Date(period.starts_at);
    const graceEnd = new Date(unpaidFrom.getTime() + pastDueAccessMs);
    const accessEndsAt = stopsAt !== null && stopsAt < graceEnd ? stopsAt : graceEnd;
    return { ...notEnded, periodEnd: unpaidFrom, accessEndsAt, willRenew, billingIssue: true };
  }
  const periodEnd = new Date(period.ends_at);
  return { ...notEnded, periodEnd, accessEndsAt: stopsAt ?? new Date(periodEnd.getTime() + renewalMarginMs), willRenew };
};

type Price = NeutralPurchase['price'];

/**
 * What each subscription that still bills charges per renewal, by its id: Paddle's preview counts the
 * buyer's country price, discount and tax. One that cannot be read has no price here, so the writer
 * keeps the stored one.
 */
export const readPrices = async (client: PaddleClient, subscriptions: readonly Subscription[]) => {
  const prices = new Map<string, Price>();
  const billing = subscriptions.filter(({ status }) => status !== 'canceled');
  const reads = await Promise.all(
    billing.map(async ({ id }) => ({ id, read: await client.getSubscription(id, ['recurring_transaction_details']) })),
  );
  for (const { id, read } of reads) {
    if (read.status !== 'ok') continue;
    const totals = read.data.recurring_transaction_details?.totals;
    if (totals !== undefined) prices.set(id, { amount: Number(totals.total), currency: totals.currency_code });
  }
  return prices;
};

/** A refunded period gives no access from the approval on; the row is not ended while Paddle still bills. */
const withRefund = (state: State, refund: Refund | undefined): State => {
  if (refund === undefined) return state;
  const accessEndsAt = state.accessEndsAt !== null && state.accessEndsAt < refund.approvedAt ? state.accessEndsAt : refund.approvedAt;
  return { ...state, accessEndsAt, endReason: state.endedAt === null ? null : 'refund' };
};

const toPurchase = (
  subscription: Subscription,
  refunds: readonly Refund[],
  price: Price,
  environment: NeutralPurchase['environment'],
): NeutralPurchase | undefined => {
  const [item] = subscription.items;
  const state = stateOf(subscription);
  if (item === undefined || state === undefined) {
    console.error(`subscriptions: Paddle subscription ${subscription.id} cannot be mapped`);
    return undefined;
  }
  return {
    ...withRefund(state, refundOf(subscription, refunds)),
    externalId: subscription.id,
    environment,
    channel: 'web',
    externalProductId: item.price.id,
    kind: 'subscription',
    periodStart: dateOf(subscription.current_billing_period?.starts_at),
    trialEndsAt: dateOf(item.trial_dates?.ends_at),
    providerData: { status: subscription.status },
    ...(price && { price }),
  };
};

/** Each subscription as a neutral purchase; undefined when one of them cannot be mapped. */
export const toPurchases = (
  subscriptions: readonly Subscription[],
  refunds: readonly Refund[],
  prices: ReadonlyMap<string, Price>,
  environment: NeutralPurchase['environment'],
) => {
  const purchases = subscriptions.map((subscription) => toPurchase(subscription, refunds, prices.get(subscription.id), environment));
  return purchases.every((purchase) => purchase !== undefined) ? purchases : undefined;
};
