import { grantSource, type ProductDeclaration } from './products.js';

/** The `product` columns a declaration sets. */
export const productColumns = ['kind', 'interval', 'trialDays', 'active'] as const;

/** The `purchase` columns the writer sets on an existing row (everything but the id and the key). */
export const purchaseColumns = [
  'userId',
  'customerId',
  'channel',
  'externalProductId',
  'kind',
  'periodStart',
  'periodEnd',
  'trialEndsAt',
  'accessEndsAt',
  'willRenew',
  'billingIssue',
  'scheduledExternalProductId',
  'scheduledAt',
  'endedAt',
  'endReason',
  'providerData',
  'priceAmount',
  'priceCurrency',
] as const;

/** The `provider_product` rows that map each declared grant product to itself, so grants read access the same way. */
export const grantMappings = (products: readonly ProductDeclaration[], stored: readonly { id: string; key: string }[]) =>
  stored
    .filter(({ key }) => products.find((declared) => declared.key === key)?.kind === 'grant')
    .map(({ id, key }) => ({ ...grantSource, externalProductId: key, productId: id }));

/** The keys of declared products that are not grants: a grant mapping of one of them is deleted. */
export const notGrantKeys = (products: readonly ProductDeclaration[]) =>
  products.filter((declared) => declared.kind !== 'grant').map((declared) => declared.key);
