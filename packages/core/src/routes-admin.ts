import type { User } from 'better-auth';
import { APIError, createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import * as z from 'zod';

import { entitlementsOf, type AccessOptions } from './access.js';
import { adminPurchaseView } from './can.js';
import { findProvider, type Provider } from './provider.js';
import type { CanManage } from './routes-access.js';
import { channels, historyTypes } from './schema/values.js';
import type { PurchaseWithProduct, Store } from './store.js';

interface AdminRouteDeps {
  store: Store;
  providers: readonly Provider[];
  access: AccessOptions;
  canManage: CanManage;
  /** Who may read every user's purchases and history, and change nothing (a plugin option). */
  canRead: CanManage;
}

/** One page: at most 100 items, 50 by default. */
const page = {
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
};

const instant = z.iso.datetime({ offset: true });

const purchasesQuery = z.object({
  userId: z.string().optional(),
  provider: z.string().optional(),
  channel: z.enum(channels).optional(),
  productKey: z.string().optional(),
  /** `true`: rows not ended; `false`: ended rows. */
  live: z.enum(['true', 'false']).optional(),
  ...page,
});

const historyQuery = z.object({
  userId: z.string().optional(),
  type: z.enum(historyTypes).optional(),
  from: instant.optional(),
  to: instant.optional(),
  ...page,
});

const optionalDate = (value: string | undefined) => (value === undefined ? undefined : new Date(value));

/** The admin reads (design D8): the purchase list, one user's rows with their history, and the history log. */
export const adminEndpoints = ({ store, providers, access, canManage, canRead }: AdminRouteDeps) => {
  /** Answers whether the caller may also change things; refuses a caller who may not read. */
  const readerMayManage = async (user: User) => {
    if (await canManage(user)) return true;
    if (await canRead(user)) return false;
    throw new APIError('FORBIDDEN', { message: 'This user may not read subscriptions.' });
  };

  const view = (row: PurchaseWithProduct, mayManage: boolean) =>
    adminPurchaseView(findProvider(providers, row.provider, row.account), row, mayManage);

  return {
    listAdminPurchases: createAuthEndpoint(
      '/subscriptions/admin/purchases',
      { method: 'GET', use: [sessionMiddleware], query: purchasesQuery },
      async (ctx) => {
        const mayManage = await readerMayManage(ctx.context.session.user);
        const { limit, offset, live, ...filter } = ctx.query;
        const { rows, total } = await store.adminPurchases({ ...filter, live: live === undefined ? undefined : live === 'true' }, { limit, offset });
        return { purchases: rows.map((row) => view(row, mayManage)), total };
      },
    ),

    listUserPurchases: createAuthEndpoint(
      '/subscriptions/admin/user-purchases',
      { method: 'GET', use: [sessionMiddleware], query: z.object({ userId: z.string() }) },
      async (ctx) => {
        const mayManage = await readerMayManage(ctx.context.session.user);
        const { userId } = ctx.query;
        if ((await ctx.context.internalAdapter.findUserById(userId)) === null) throw new APIError('NOT_FOUND', { message: 'No user with this id.' });
        const rows = await store.listPurchases(userId);
        const history = await store.historyOfPurchases(rows.map((row) => row.id));
        return {
          entitlements: await entitlementsOf(store, access, userId),
          purchases: rows.map((row) => ({ ...view(row, mayManage), history: history.filter((line) => line.purchaseId === row.id) })),
        };
      },
    ),

    listHistory: createAuthEndpoint(
      '/subscriptions/admin/history',
      { method: 'GET', use: [sessionMiddleware], query: historyQuery },
      async (ctx) => {
        await readerMayManage(ctx.context.session.user);
        const { limit, offset, from, to, ...filter } = ctx.query;
        const { lines, total } = await store.historyLog({ ...filter, from: optionalDate(from), to: optionalDate(to) }, { limit, offset });
        return {
          lines: lines.map(({ provider, channel, productKey, ...line }) => ({ ...line, purchase: { id: line.purchaseId, provider, channel, productKey } })),
          total,
        };
      },
    ),
  };
};
