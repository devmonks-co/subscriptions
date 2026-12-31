import type { Adjustment, PaddleClient, Subscription, Transaction } from './client.js';

/** The payment of one billing period that was given back, and when that was approved. */
export interface Refund {
  subscriptionId: string;
  startsAt: Date;
  endsAt: Date;
  approvedAt: Date;
}

/** Amounts, not `type`: it is not known which type a refund from the dashboard has (design, item 4). */
const coversAll = (adjustment: Adjustment, transaction: Transaction) =>
  Number(adjustment.totals.total) >= Number(transaction.details.totals.grand_total);

/** The customer's approved refunds and chargebacks that cover the full payment of a period. */
export const readRefunds = async (client: PaddleClient, customerId: string) => {
  const adjustments = await client.listAdjustments(customerId);
  if (adjustments.status !== 'ok') return { status: adjustments.status };
  const approved = adjustments.items.filter((adjustment) => adjustment.status === 'approved');
  if (approved.length === 0) return { status: 'ok' as const, refunds: [] };
  const transactions = await client.listTransactions([...new Set(approved.map((adjustment) => adjustment.transaction_id))]);
  if (transactions.status !== 'ok') return { status: transactions.status };
  const refunds = approved.flatMap((adjustment): Refund[] => {
    const transaction = transactions.items.find((item) => item.id === adjustment.transaction_id);
    if (transaction?.subscription_id == null || transaction.billing_period === null || !coversAll(adjustment, transaction)) return [];
    return [
      {
        subscriptionId: transaction.subscription_id,
        startsAt: new Date(transaction.billing_period.starts_at),
        endsAt: new Date(transaction.billing_period.ends_at),
        approvedAt: new Date(adjustment.updated_at),
      },
    ];
  });
  return { status: 'ok' as const, refunds };
};

/**
 * The refund of the subscription's current period, or of its last one when it is canceled. A
 * current period is matched by its start, so a plan change's own charge does not stand for it.
 */
export const refundOf = (subscription: Subscription, refunds: readonly Refund[]) => {
  const { current_billing_period: period, canceled_at: canceledAt } = subscription;
  return refunds.find((refund) => {
    if (refund.subscriptionId !== subscription.id) return false;
    if (period !== null) return refund.startsAt.getTime() === Date.parse(period.starts_at);
    if (canceledAt == null) return false;
    const canceled = new Date(canceledAt);
    return refund.startsAt < canceled && canceled <= refund.endsAt;
  });
};
