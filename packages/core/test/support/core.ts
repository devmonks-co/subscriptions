import { subscriptions } from '../../src/index.js';
import type { DialectContext } from './dialects.js';

type Options = Omit<Parameters<typeof subscriptions>[0], 'db' | 'products'>;

export const products = [
  { key: 'pro_yearly', kind: 'subscription', interval: 'year', storeIdentifiers: ['pro_yearly', 'pro_yearly:annual'], entitlements: ['pro'] },
  { key: 'pro_monthly', kind: 'subscription', interval: 'month', entitlements: ['pro'] },
  { key: 'pro_lifetime', kind: 'one_time', entitlements: ['pro'] },
  { key: 'admin_pro', kind: 'grant', entitlements: ['pro'] },
] as const;

export const adminEmail = 'admin@example.com';

/** Starts Better Auth with the core and the products above; `admin@example.com` may manage. */
export const startCore = (context: DialectContext, options: Options = {}) =>
  context.startAuth([
    subscriptions({ db: context.db, products, canManage: (user) => user.email === adminEmail, ...options }),
  ]);

/** The stored id of a declared product. */
export const productId = async (context: DialectContext, key: (typeof products)[number]['key']) => {
  const found = (await context.tables.rows('product')).find((product) => product.key === key);
  if (found === undefined) throw new Error(`${key} was not written`);
  return found.id;
};
