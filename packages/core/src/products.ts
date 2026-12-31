import { isDeepStrictEqual } from 'node:util';

import type { intervals, productKinds } from './schema/values.js';
import type { CatalogChange, ExternalProduct, Store } from './store.js';

/** A product as the project declares it in `subscriptions({ products })`. */
export interface ProductDeclaration {
  key: string;
  kind: (typeof productKinds)[number];
  interval?: (typeof intervals)[number];
  trialDays?: number;
  /** The store's ids of this product (`pro_yearly`, `pro_yearly:annual` on Google Play); catalog sync maps them (design D10). */
  storeIdentifiers?: readonly string[];
  entitlements: readonly string[];
}

/** Grants have no provider: their rows and their `provider_product` mappings use these (design D4). */
export const grantSource = { provider: 'admin', account: 'default' } as const;

/** The `product` columns a declaration sets, as `syncProducts` writes them. */
export const productRow = ({ kind, interval, trialDays }: ProductDeclaration) => ({
  kind,
  interval: interval ?? null,
  trialDays: trialDays ?? null,
  active: true,
});

/**
 * What writing the declarations would change: whether it changes anything (`stale`), and what it
 * changes for access, the stored products whose entitlements differ and the grant mappings it adds
 * or deletes.
 */
export const declarationChange = async (store: Store, products: readonly ProductDeclaration[]): Promise<CatalogChange & { stale: boolean }> => {
  const [stored, mappings] = await Promise.all([store.productEntitlements(), store.providerProducts()]);
  const mapped = new Set(
    mappings
      .filter((row) => row.provider === grantSource.provider && row.account === grantSource.account)
      .map((row) => row.externalProductId),
  );
  const productIds: string[] = [];
  const externalProducts: ExternalProduct[] = [];
  let rowsDiffer = stored.some((row) => row.active && !products.some((declared) => declared.key === row.key));
  for (const declared of products) {
    const lines = stored.filter((row) => row.key === declared.key);
    const [row] = lines;
    const wanted = Object.entries(productRow(declared)) as [keyof ReturnType<typeof productRow>, unknown][];
    if (row === undefined || wanted.some(([column, value]) => row[column] !== value)) rowsDiffer = true;
    const had = lines.flatMap((line) => (line.entitlement === null ? [] : [line.entitlement])).toSorted();
    if (row !== undefined && !isDeepStrictEqual(had, [...new Set(declared.entitlements)].toSorted())) productIds.push(row.id);
    if ((declared.kind === 'grant') !== mapped.has(declared.key)) {
      externalProducts.push({ ...grantSource, externalProductId: declared.key });
    }
  }
  return { productIds, externalProducts, stale: rowsDiffer || productIds.length > 0 || externalProducts.length > 0 };
};
