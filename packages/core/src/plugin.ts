import type { BetterAuthPlugin } from 'better-auth';
import { createAuthEndpoint, createAuthMiddleware } from 'better-auth/api';
import * as z from 'zod';

import { saveAndReport, type AccessOptions, type OnAccessChange } from './access.js';
import { catalogSync, checkStoreIdentifiers } from './catalog.js';
import { declarationChange, type ProductDeclaration } from './products.js';
import { checkProviders, type Provider } from './provider.js';
import { accessEndpoints, type CanManage } from './routes-access.js';
import { adminEndpoints } from './routes-admin.js';
import { billingEndpoints } from './routes-billing.js';
import { createStore, type SubscriptionsDatabase } from './store.js';
import { syncEndpoints, type SweepTiming } from './sync.js';
import { day, minute } from './time.js';
import { webhookEndpoint, type OnCatalogChange } from './webhook.js';
import type { Logger } from './writer.js';

/** The plugin option `readSchedule` (design D7). */
interface ReadSchedule {
  /** How long before its `access_ends_at` a row is read once. */
  leadMinutes: number;
  /** The shortest and the longest gap between two reads of a row after its end or its missing gap. */
  minGapMinutes: number;
  maxGapMinutes: number;
  /** Rows whose access ended longer ago than this are neither read nor reported. */
  windowDays: number;
  /** How long a row stays unlisted before a read that still does not list it ends it. */
  missingGapMinutes: number;
}

const defaultSchedule: ReadSchedule = { leadMinutes: 60, minGapMinutes: 60, maxGapMinutes: 1440, windowDays: 30, missingGapMinutes: 60 };

/** The option with its defaults, in ms; refuses a negative or non-finite value and a minimum gap above the maximum. */
const readTiming = (option: Partial<ReadSchedule> = {}): SweepTiming => {
  const schedule = { ...defaultSchedule, ...option };
  for (const [name, value] of Object.entries(schedule)) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`subscriptions: readSchedule.${name} must be a number of 0 or more.`);
  }
  if (schedule.minGapMinutes > schedule.maxGapMinutes) {
    throw new Error('subscriptions: readSchedule.minGapMinutes must not be above readSchedule.maxGapMinutes.');
  }
  return {
    lead: schedule.leadMinutes * minute,
    minGap: schedule.minGapMinutes * minute,
    maxGap: schedule.maxGapMinutes * minute,
    window: schedule.windowDays * day,
    missingGap: schedule.missingGapMinutes * minute,
  };
};

interface SubscriptionsOptions {
  /** The project's Drizzle handle, on a database with the core's migrations applied. */
  db: SubscriptionsDatabase;
  products: readonly ProductDeclaration[];
  providers?: readonly Provider[];
  hooks?: { onAccessChange?: OnAccessChange; onCatalogChange?: OnCatalogChange };
  /** Sandbox rows give access only when true (default false). */
  acceptSandbox?: boolean;
  /** Who may give grants and set prices; without it nobody may. */
  canManage?: CanManage;
  /** Who may read every user's purchases and history and change nothing; `canManage` may too. */
  canRead?: CanManage;
  /** When `sweep()` reads a row, and when a missing row ends (design D7); each field has a default. */
  readSchedule?: Partial<ReadSchedule>;
}

export const subscriptions = (options: SubscriptionsOptions) => {
  const providers = options.providers ?? [];
  checkProviders(providers);
  checkStoreIdentifiers(options.products);
  const store = createStore(options.db);
  const access: AccessOptions = {
    acceptSandbox: options.acceptSandbox ?? false,
    onAccessChange: options.hooks?.onAccessChange,
  };
  const timing = readTiming(options.readSchedule);
  const syncCatalog = catalogSync({ store, providers, products: options.products, access });
  const canManage = options.canManage ?? (() => false);
  /** Writes the declarations when the stored products differ from them. */
  const writeProducts = async (logger: Logger) => {
    const change = await declarationChange(store, options.products);
    if (!change.stale) return;
    // The users with a live row of a product whose access the declarations change.
    const users = access.onAccessChange === undefined ? [] : await store.liveUsersOf(change, new Date());
    await saveAndReport(store, access, logger, users, async () => {
      await store.syncProducts(options.products);
      return true;
    });
  };
  let written: Promise<void> | undefined;
  /** Once per build; a failed write is tried again by the next caller. */
  const productsWritten = (logger: Logger) =>
    (written ??= writeProducts(logger).catch((error: unknown) => {
      written = undefined;
      throw error;
    }));
  const deps = { store, providers, access, timing, syncCatalog, productsWritten, onCatalogChange: options.hooks?.onCatalogChange };
  return {
    id: 'subscriptions',
    init: async (ctx) => {
      // Sessions and sign-in must work without the product list, so a failure only logs here.
      await productsWritten(ctx.logger).catch((error: unknown) => {
        ctx.logger.warn(`subscriptions: the declared products could not be written: ${String(error)}`);
      });
      // A deleted user's purchase data goes with the user (design D2); Better Auth keeps the project's own hooks beside it.
      return { options: { databaseHooks: { user: { delete: { after: (user) => store.deleteUserData(user.id) } } } } };
    },
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path !== undefined && ctx.path.startsWith('/subscriptions/') && !ctx.path.startsWith('/subscriptions/webhook/'),
          handler: createAuthMiddleware(async (ctx) => {
            await productsWritten(ctx.context.logger);
          }),
        },
      ],
    },
    endpoints: {
      subscriptionsWebhook: webhookEndpoint(store, providers, deps.onCatalogChange),
      ...accessEndpoints({ store, providers, access, canManage, productsWritten }),
      ...adminEndpoints({ store, providers, access, canManage, canRead: options.canRead ?? (() => false) }),
      ...syncEndpoints(deps),
      ...billingEndpoints(deps),
      /** The delete hook's work, for a project that deletes its user rows with SQL and so never runs the hook. */
      deleteUserData: createAuthEndpoint.serverOnly({ method: 'POST', body: z.object({ userId: z.string() }) }, async (ctx) => {
        await store.deleteUserData(ctx.body.userId);
        return { deleted: true };
      }),
    },
  } satisfies BetterAuthPlugin;
};
