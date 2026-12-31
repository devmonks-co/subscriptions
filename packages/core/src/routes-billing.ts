import { APIError, createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import * as z from 'zod';

import { purchaseCan, purchaseView } from './can.js';
import { findProvider, providerById, type BillingAnswer, type Provider } from './provider.js';
import { channelNames } from './routes-access.js';
import type { PurchaseWithProduct } from './store.js';
import { readCustomer, readUser, type SyncDeps } from './sync.js';
import { linkId, type Logger } from './writer.js';

const unavailable = () => new APIError('SERVICE_UNAVAILABLE', { message: 'A payment provider is unavailable; try again later.' });

const notSupported = () =>
  new APIError('UNPROCESSABLE_ENTITY', {
    type: 'provider_action_not_supported',
    message: 'This provider does not sell subscriptions here.',
  });

const notPossible = () => new APIError('CONFLICT', { type: 'not_possible_now', message: 'This purchase cannot be changed now.' });

/** The `ok` answer of a billing call; a refusal is a 409 named by its reason, and nothing is retried. */
const accepted = <T>(answer: BillingAnswer<T>) => {
  if (answer.status === 'unavailable') throw unavailable();
  if (answer.status === 'refused') {
    throw new APIError('CONFLICT', { type: answer.reason, message: 'The payment provider refused.' });
  }
  return answer;
};

/** The routes that start and stop payments at a drive provider, and link to their management. */
export const billingEndpoints = (deps: SyncDeps) => {
  const { store, providers, access } = deps;

  /** The key of the active declared subscription product this provider product id maps to. */
  const subscriptionProduct = async (provider: string, account: string, externalProductId: string) => {
    const row = (await store.providerProducts()).find(
      (mapping) => mapping.provider === provider && mapping.account === account && mapping.externalProductId === externalProductId,
    );
    if (row?.active !== true || (await store.findProductKind(row.productKey)) !== 'subscription') {
      throw new APIError('NOT_FOUND', { message: 'No subscription product with this id.' });
    }
    return row.productKey;
  };

  /** The caller's row, with its provider's group for the action and its linked customer, when `can` allows the action. */
  const ownPurchase = async <Group>(
    userId: string,
    purchaseId: string,
    action: 'cancel' | 'changePlan' | 'manageOnWeb',
    groupOf: (provider: Provider) => Group | undefined,
  ) => {
    const row = (await store.listPurchases(userId)).find((purchase) => purchase.id === purchaseId);
    if (row === undefined) throw new APIError('NOT_FOUND', { message: 'No purchase with this id.' });
    const provider = findProvider(providers, row.provider, row.account);
    const group = provider && groupOf(provider);
    if (provider === undefined || group === undefined) throw notSupported();
    const link = (await store.linkedCustomers(userId)).find((customer) => customer.id === row.customerId);
    if (!purchaseCan(provider, row)[action] || link === undefined) throw notPossible();
    return { row, provider, group, ref: { customer: link.externalCustomerId, externalId: row.externalId } };
  };

  /** Reads the customer again after a change and answers the row; a failed read leaves it as stored, for a later read. */
  const readAfter = async (logger: Logger, provider: Provider, customer: string, row: PurchaseWithProduct) => {
    try {
      await readCustomer(deps, logger, provider, customer, row.userId, { actorId: row.userId });
    } catch (error) {
      logger.warn(`subscriptions: could not read purchase ${row.id} after its change: ${String(error)}`);
    }
    const stored = (await store.listPurchases(row.userId)).find((purchase) => purchase.id === row.id) ?? row;
    return { purchase: purchaseView(provider, stored) };
  };

  return {
    checkout: createAuthEndpoint(
      '/subscriptions/checkout',
      { method: 'POST', use: [sessionMiddleware], body: z.object({ provider: z.string(), externalProductId: z.string() }) },
      async (ctx) => {
        const { user } = ctx.context.session;
        const { externalProductId } = ctx.body;
        const provider = providerById(providers, ctx.body.provider);
        if (provider === undefined) throw new APIError('NOT_FOUND', { message: 'No payment provider with this id.' });
        const { id, account, billing } = provider;
        if (billing === undefined) throw notSupported();
        const productKey = await subscriptionProduct(id, account, externalProductId);

        if (!(await readUser(deps, ctx.context.logger, user.id))) throw unavailable();
        const paid = await store.blockingPurchase(user.id, productKey, new Date(), access.acceptSandbox);
        if (paid !== undefined) {
          throw new APIError('CONFLICT', {
            type: 'already_subscribed',
            message: `This user already pays for this access: ${channelNames[paid.channel]} purchase ${paid.id}.`,
          });
        }

        const linked = (await store.linkedCustomers(user.id)).find((link) => link.provider === id && link.account === account);
        const answer = accepted(
          await billing.checkout({
            user: { id: user.id, email: user.email, emailVerified: user.emailVerified },
            customer: linked?.externalCustomerId,
            externalProductId,
          }),
        );

        const link = { provider: id, account, environment: answer.environment, externalCustomerId: answer.customer };
        if ((await store.linkCustomer({ id: await linkId(link), ...link, userId: user.id })) !== user.id) {
          throw new APIError('CONFLICT', { type: 'customer_of_another_user', message: 'This payment customer belongs to another account.' });
        }
        return { url: answer.url };
      },
    ),

    cancel: createAuthEndpoint(
      '/subscriptions/cancel',
      { method: 'POST', use: [sessionMiddleware], body: z.object({ purchaseId: z.string() }) },
      async (ctx) => {
        const { row, provider, group: billing, ref } = await ownPurchase(
          ctx.context.session.user.id,
          ctx.body.purchaseId,
          'cancel',
          (own) => own.billing,
        );
        accepted(await billing.cancel(ref));
        return readAfter(ctx.context.logger, provider, ref.customer, row);
      },
    ),

    changeProduct: createAuthEndpoint(
      '/subscriptions/change-product',
      { method: 'POST', use: [sessionMiddleware], body: z.object({ purchaseId: z.string(), externalProductId: z.string() }) },
      async (ctx) => {
        const { purchaseId, externalProductId } = ctx.body;
        const { row, provider, group: billing, ref } = await ownPurchase(
          ctx.context.session.user.id,
          purchaseId,
          'changePlan',
          (own) => own.billing,
        );
        await subscriptionProduct(provider.id, provider.account, externalProductId);
        accepted(await billing.changeProduct({ ...ref, externalProductId }));
        return readAfter(ctx.context.logger, provider, ref.customer, row);
      },
    ),

    /** What `changeProduct` would cost, behind the same checks; nothing is written. */
    previewChange: createAuthEndpoint(
      '/subscriptions/preview-change',
      { method: 'POST', use: [sessionMiddleware], body: z.object({ purchaseId: z.string(), externalProductId: z.string() }) },
      async (ctx) => {
        const { purchaseId, externalProductId } = ctx.body;
        const { provider, group: previewChange, ref } = await ownPurchase(
          ctx.context.session.user.id,
          purchaseId,
          'changePlan',
          (own) => own.billing?.previewChange,
        );
        await subscriptionProduct(provider.id, provider.account, externalProductId);
        const { preview } = accepted(await previewChange({ ...ref, externalProductId }));
        return { preview };
      },
    ),

    /** The link is temporary: asked for each time, never stored or logged. */
    manage: createAuthEndpoint(
      '/subscriptions/manage',
      { method: 'POST', use: [sessionMiddleware], body: z.object({ purchaseId: z.string() }) },
      async (ctx) => {
        const { row, group: managementLink, ref } = await ownPurchase(
          ctx.context.session.user.id,
          ctx.body.purchaseId,
          'manageOnWeb',
          (provider) => provider.managementLink,
        );
        const { url } = accepted(await managementLink({ ...ref, fixPayment: row.billingIssue }));
        return { url };
      },
    ),
  };
};
