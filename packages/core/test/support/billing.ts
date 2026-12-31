import type { NeutralPurchase, Provider } from '../../src/index.js';
import { productId, startCore } from './core.js';
import type { DialectContext } from './dialects.js';
import { call, signUp } from './http.js';
import { billingProvider } from './providers.js';

const day = 24 * 60 * 60 * 1000;

/** A live yearly subscription of `prod_yearly`, bought in the App Store. */
export const appStorePurchase: NeutralPurchase = {
  externalId: 'sub_app',
  environment: 'production',
  channel: 'app_store',
  externalProductId: 'prod_yearly',
  kind: 'subscription',
  periodStart: new Date(Date.now() - day),
  periodEnd: new Date(Date.now() + 364 * day),
  trialEndsAt: null,
  accessEndsAt: new Date(Date.now() + 364 * day),
  willRenew: true,
  endedAt: null,
  endReason: null,
  billingIssue: false,
  providerData: {},
};

/** Starts the core with the billing provider and any others, `price_yearly` mapped to `pro_yearly` at the billing provider, and signs up one member. */
export const startBilling = async (context: DialectContext, others: readonly Provider[] = []) => {
  const fake = billingProvider();
  const auth = await startCore(context, { providers: [fake.provider, ...others] });
  const yearly = await productId(context, 'pro_yearly');
  await context.tables.insert('providerProduct', { provider: 'fake', account: 'project_1', externalProductId: 'price_yearly', productId: yearly });
  const member = await signUp(auth, 'member@example.com');
  const start = (cookie = member.cookie, externalProductId = 'price_yearly', provider = 'fake') =>
    call(auth, 'POST', '/subscriptions/checkout', cookie, { provider, externalProductId });
  return { ...fake, auth, member, yearly, start };
};
