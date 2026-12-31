import type { Provider } from '@devmonks/subscriptions-core';

import type { PaddleClient, SubscriptionPreview } from './client.js';

type Billing = NonNullable<Provider['billing']>;
type User = Parameters<Billing['checkout']>[0]['user'];

const refused = <Reason extends string>(reason: Reason) => ({ status: 'refused', reason }) as const;
const unavailable = { status: 'unavailable' } as const;

/** Why a call about a subscription did not work: Paddle's refusals are about its payment or its state. */
const failure = (answer: { status: 'unavailable' } | { status: 'rejected'; code: string | undefined }) => {
  if (answer.status === 'unavailable') return unavailable;
  return refused(answer.code === 'subscription_payment_declined' ? 'payment_failed' : 'not_possible_now');
};

/**
 * A new customer, or the one that has the user's email when the user has proved the email is theirs
 * or the customer was made for this user, by a checkout that then failed.
 */
const customerFor = async (client: PaddleClient, user: User) => {
  const created = await client.createCustomer(user.email, user.id);
  if (created.status === 'ok') return { status: 'ok', customer: created.data.id } as const;
  if (created.status !== 'rejected' || created.code !== 'customer_already_exists') return unavailable;
  const listed = await client.listCustomers(user.email);
  const [existing] = listed.status === 'ok' ? listed.items : [];
  if (existing === undefined) return unavailable;
  const madeFor = (existing.custom_data as Record<string, unknown> | null | undefined)?.['user_id'];
  if (!user.emailVerified && madeFor !== user.id) return refused('email_not_verified');
  return existing.status === 'archived' ? refused('customer_unavailable') : ({ status: 'ok', customer: existing.id } as const);
};

/** Paddle's amounts are text, in the smallest unit; anything else, a negative one too, is no amount. */
const amount = (text: string | undefined) => (text !== undefined && /^\d+$/.test(text) ? Number(text) : undefined);

type Loose<T> = T extends object ? { [Key in keyof T]?: Loose<T[Key]> | undefined } : T;

/**
 * The cost in Paddle's preview, or undefined when a part of it is missing: a cost is never guessed,
 * so nothing Paddle's file promises is taken for granted.
 */
const costOf = (preview: Loose<SubscriptionPreview> | null) => {
  if (preview === null) return undefined;
  const { immediate_transaction: now, next_billed_at: next, recurring_transaction_details: recurring } = preview;
  // Not `total` and `tax`: they are before earlier credit, and negative for a smaller plan.
  const totals = now?.details?.totals;
  const [payNow, tax, creditUsed, newCredit, renewal] = [
    totals?.grand_total,
    totals?.grand_total_tax,
    totals?.credit,
    totals?.credit_to_balance,
    recurring?.totals?.total,
  ].map(amount);
  if (payNow === undefined || tax === undefined || creditUsed === undefined || newCredit === undefined) return undefined;
  const currency = recurring?.totals?.currency_code;
  const renewsAt = new Date(next ?? Number.NaN);
  if (renewal === undefined || !currency || Number.isNaN(renewsAt.getTime())) return undefined;
  return { currency, payNow, tax, creditUsed, newCredit, renewsAt, renewal };
};

export const billing = (client: PaddleClient, environment: 'sandbox' | 'production', checkoutUrl: string): Billing => ({
  checkout: async ({ user, customer: linked, externalProductId }) => {
    const found = linked === undefined ? await customerFor(client, user) : ({ status: 'ok', customer: linked } as const);
    if (found.status !== 'ok') return found;
    const { customer } = found;
    // Only the last checkout can be paid, so two open tabs cannot both charge.
    const open = await client.listOpenTransactions(customer);
    if (open.status !== 'ok') return unavailable;
    for (const { id } of open.items) {
      if ((await client.cancelTransaction(id)).status !== 'ok') return refused('checkout_in_progress');
    }
    const made = await client.createTransaction({ customerId: customer, priceId: externalProductId, userId: user.id, checkoutUrl });
    const url = made.status === 'ok' ? made.data.checkout?.url : undefined;
    return url == null ? unavailable : { status: 'ok', customer, environment, url };
  },
  cancel: async ({ externalId }) => {
    const current = await client.getSubscription(externalId);
    if (current.status !== 'ok') return failure(current);
    // Until a past-due subscription ends, Paddle keeps trying to collect; a paused one can only end at once.
    const atOnce = current.data.status === 'past_due' || current.data.status === 'paused';
    const canceled = await client.cancelSubscription(externalId, atOnce ? 'immediately' : 'next_billing_period');
    return canceled.status === 'ok' ? { status: 'ok' } : failure(canceled);
  },
  changeProduct: async ({ externalId, externalProductId }) => {
    const current = await client.getSubscription(externalId);
    if (current.status !== 'ok') return failure(current);
    // Paddle's pages disagree on item changes in a trial, so none is tried.
    if (current.data.status === 'trialing') return refused('not_possible_now');
    const changed = await client.changePrice(externalId, externalProductId);
    return changed.status === 'ok' ? { status: 'ok' } : failure(changed);
  },
  previewChange: async ({ externalId, externalProductId }) => {
    const current = await client.getSubscription(externalId);
    if (current.status !== 'ok') return failure(current);
    // The change itself is refused in a trial.
    if (current.data.status === 'trialing') return refused('not_possible_now');
    const answer = await client.previewPrice(externalId, externalProductId);
    if (answer.status !== 'ok') return failure(answer);
    const preview = costOf(answer.data);
    return preview === undefined ? unavailable : { status: 'ok', preview };
  },
});

/** A new portal session each time: its links carry a temporary token. */
export const managementLink =
  (client: PaddleClient): NonNullable<Provider['managementLink']> =>
  async ({ customer, externalId, fixPayment }) => {
    const made = await client.createPortalSession(customer, externalId);
    if (made.status !== 'ok') return failure(made);
    const links = made.data.urls.subscriptions?.find(({ id }) => id === externalId);
    if (links === undefined) return unavailable;
    return { status: 'ok', url: fixPayment ? links.update_subscription_payment_method : links.view_subscription };
  };
