import type { AuthContext, User } from 'better-auth';
import { APIError, createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import * as z from 'zod';

import { entitlementsOf, givesAccess, saveAndReport, type AccessOptions } from './access.js';
import { productCan, productView, purchaseView } from './can.js';
import { grantSource } from './products.js';
import { findProvider, type Provider } from './provider.js';
import { newId } from './schema/values.js';
import type { PurchaseValues, Store } from './store.js';
import { endNow, historyLine } from './writer.js';

/** How a 409 names where the user's paid access comes from. */
export const channelNames = {
  app_store: 'App Store',
  play_store: 'Google Play',
  test_store: 'Test Store',
  web: 'web',
  admin: 'admin',
} as const;

/** Whether this user may manage subscriptions: grants, prices (a plugin option). */
export type CanManage = (user: User) => boolean | Promise<boolean>;

/** What a grant or a removal needs from the endpoint's context. */
type RouteContext = Pick<AuthContext, 'internalAdapter' | 'logger'>;

/** Why an admin gives or removes a grant; required, so every grant line says why. */
const reason = z.string().trim().min(1).max(500);

const grantBody = z.object({
  userId: z.string(),
  product: z.string(),
  /** An ISO 8601 time; without it the grant has no end. */
  endsAt: z.iso.datetime({ offset: true }).optional(),
  reason,
});

const removeBody = z.object({ purchaseId: z.string(), reason });

/** Server code names who acts; it goes on the history line as the admin would. */
const fromServer = { actorId: z.string().min(1) };

interface AccessRouteDeps {
  store: Store;
  providers: readonly Provider[];
  access: AccessOptions;
  canManage: CanManage;
  /** For the grant calls from server code, which no route hook runs for. */
  productsWritten: (logger: RouteContext['logger']) => Promise<void>;
}

/** The access check, the entitlement list, grants, the product and purchase rows with `can`, and `setPrice`. */
export const accessEndpoints = ({ store, providers, access, canManage, productsWritten }: AccessRouteDeps) => {
  const providerOf = (row: { provider: string; account: string }) => findProvider(providers, row.provider, row.account);

  const requireManager = async (user: User) => {
    if (!(await canManage(user))) throw new APIError('FORBIDDEN', { message: 'This user may not manage subscriptions.' });
  };

  const noLiveGrant = () => new APIError('BAD_REQUEST', { message: 'No live grant with this id.' });

  /** Gives the grant (design D4); one user has one live grant of a product, so giving it again sets its end. */
  const giveGrant = async ({ internalAdapter, logger }: RouteContext, actorId: string, body: z.infer<typeof grantBody>) => {
    const { userId, product, endsAt, reason } = body;
    await productsWritten(logger);
    if ((await internalAdapter.findUserById(userId)) === null) throw new APIError('NOT_FOUND', { message: 'No user with this id.' });
    if ((await store.findProductKind(product)) !== 'grant') throw new APIError('BAD_REQUEST', { message: `${product} is not a grant product.` });
    const now = new Date();
    // A grant that ends access when it is saved would be a write the hook and `sweep()` could both report.
    if (endsAt !== undefined && !givesAccess(new Date(endsAt), now)) throw new APIError('BAD_REQUEST', { message: 'endsAt must be in the future.' });
    const paid = await store.paidChannelFor(userId, product, now, access.acceptSandbox);
    if (paid !== undefined) {
      throw new APIError('CONFLICT', { message: `This user already has this access from a ${channelNames[paid]} purchase.` });
    }

    const id = newId();
    const row: PurchaseValues = {
      id,
      userId,
      customerId: null,
      ...grantSource,
      environment: 'production',
      externalId: id,
      channel: 'admin',
      externalProductId: product,
      kind: 'grant',
      periodStart: null,
      periodEnd: null,
      trialEndsAt: null,
      accessEndsAt: endsAt === undefined ? null : new Date(endsAt),
      willRenew: false,
      billingIssue: false,
      scheduledExternalProductId: null,
      scheduledAt: null,
      endedAt: null,
      endReason: null,
      providerData: {},
      priceAmount: null,
      priceCurrency: null,
    };
    let saved = row;
    await saveAndReport(store, access, logger, [userId], async () => {
      saved = await store.saveGrant(row, historyLine(userId, 'granted', { actorId, reason }, now));
      return true;
    });
    return { id: saved.id };
  };

  /** Ends a live grant now, with `end_reason` `admin` (design D4). */
  const removeLiveGrant = async ({ logger }: RouteContext, actorId: string, { purchaseId, reason }: z.infer<typeof removeBody>) => {
    await productsWritten(logger);
    const stored = await store.findPurchaseById(purchaseId);
    if (stored?.kind !== 'grant' || stored.endedAt !== null) throw noLiveGrant();

    const now = new Date();
    const values = { ...endNow(stored, now), endReason: 'admin' as const };
    const line = { ...historyLine(stored.userId, 'revoked', { actorId, reason }, now), state: { ...stored, ...values } };
    // Only a removal that ended the row writes a line. One that lost a race finds the row ended
    // (another removal) or its end moved (the grant given again, so the admin reads it again).
    if (!(await saveAndReport(store, access, logger, [stored.userId], () => store.endGrant(stored, values, line)))) {
      if ((await store.findPurchaseById(stored.id))?.endedAt === null) {
        throw new APIError('CONFLICT', { message: 'The grant changed, read it again.' });
      }
      throw noLiveGrant();
    }
    return { id: stored.id };
  };

  return {
    hasAccess: createAuthEndpoint.serverOnly(
      { method: 'POST', body: z.object({ userId: z.string(), entitlement: z.string() }) },
      async (ctx) => ({ access: (await entitlementsOf(store, access, ctx.body.userId)).includes(ctx.body.entitlement) }),
    ),

    listEntitlements: createAuthEndpoint.serverOnly(
      { method: 'POST', body: z.object({ userId: z.string() }) },
      async (ctx) => ({ entitlements: await entitlementsOf(store, access, ctx.body.userId) }),
    ),

    grantProduct: createAuthEndpoint(
      '/subscriptions/admin/grant',
      { method: 'POST', use: [sessionMiddleware], body: grantBody },
      async (ctx) => {
        const admin = ctx.context.session.user;
        await requireManager(admin);
        return giveGrant(ctx.context, admin.id, ctx.body);
      },
    ),

    /** The grant route for server code (a project's command line): no session, the actor named in the body. */
    grantFromServer: createAuthEndpoint.serverOnly({ method: 'POST', body: grantBody.extend(fromServer) }, async (ctx) => {
      const { actorId, ...body } = ctx.body;
      return giveGrant(ctx.context, actorId, body);
    }),

    removeGrant: createAuthEndpoint(
      '/subscriptions/admin/remove-grant',
      { method: 'POST', use: [sessionMiddleware], body: removeBody },
      async (ctx) => {
        const admin = ctx.context.session.user;
        await requireManager(admin);
        return removeLiveGrant(ctx.context, admin.id, ctx.body);
      },
    ),

    /** The removal route for server code (a project's command line): no session, the actor named in the body. */
    removeGrantFromServer: createAuthEndpoint.serverOnly({ method: 'POST', body: removeBody.extend(fromServer) }, async (ctx) => {
      const { actorId, ...body } = ctx.body;
      return removeLiveGrant(ctx.context, actorId, body);
    }),

    listProviderProducts: createAuthEndpoint(
      '/subscriptions/admin/products',
      { method: 'GET', use: [sessionMiddleware] },
      async (ctx) => {
        await requireManager(ctx.context.session.user);
        const rows = await store.providerProducts();
        return { products: rows.map((row) => productView(providerOf(row), row)) };
      },
    ),

    setPrice: createAuthEndpoint(
      '/subscriptions/admin/set-price',
      {
        method: 'POST',
        use: [sessionMiddleware],
        body: z.object({
          id: z.string(),
          amount: z.number().int().nonnegative(),
          currency: z.string().regex(/^[A-Z]{3}$/),
        }),
      },
      async (ctx) => {
        await requireManager(ctx.context.session.user);
        const { id, amount, currency } = ctx.body;
        const [row] = await store.providerProducts(id);
        if (row === undefined) throw new APIError('NOT_FOUND', { message: 'No provider product with this id.' });
        const provider = providerOf(row);
        const pricing = provider?.pricing;
        if (!productCan(provider, row).setPrice || pricing === undefined) {
          throw new APIError('UNPROCESSABLE_ENTITY', {
            type: 'provider_action_not_supported',
            message: 'The provider of this product does not set prices.',
          });
        }

        await pricing.setPrice(row.externalProductId, amount, currency);
        await store.setPrice(id, amount, currency);
        return { product: productView(provider, { ...row, priceCents: amount, currency }) };
      },
    ),

    listPurchases: createAuthEndpoint('/subscriptions/purchases', { method: 'GET', use: [sessionMiddleware] }, async (ctx) => {
      const rows = await store.listPurchases(ctx.context.session.user.id);
      return { purchases: rows.map((row) => purchaseView(providerOf(row), row)) };
    }),
  };
};
