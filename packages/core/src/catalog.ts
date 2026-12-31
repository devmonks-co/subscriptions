import { saveAndReport, type AccessOptions } from './access.js';
import type { ProductDeclaration } from './products.js';
import type { Provider } from './provider.js';
import type { ExternalProduct, Store } from './store.js';
import { minute } from './time.js';
import type { Logger } from './writer.js';

interface CatalogDeps {
  store: Store;
  providers: readonly Provider[];
  products: readonly ProductDeclaration[];
  access: AccessOptions;
}

/** A read starts a catalog sync of its provider account at most once in this time (design D10). */
const onDemandInterval = 10 * minute;

/**
 * Catalog sync (design D10): runs for every provider with `catalog` (`sweep()`), or for the
 * provider account a read names, at most once per `onDemandInterval`; a read within it shares the
 * last run, also while that run is still going. Answers how many catalogs could not be read.
 */
export type SyncCatalog = (logger: Logger, only?: { provider: string; account: string }) => Promise<number>;

/** Refuses a store identifier that two declared products list: catalog sync could map it to either. */
export const checkStoreIdentifiers = (products: readonly ProductDeclaration[]) => {
  const seen = new Set<string>();
  for (const identifier of products.flatMap((declared) => declared.storeIdentifiers ?? [])) {
    if (seen.has(identifier)) throw new Error(`subscriptions: two declared products list store identifier ${identifier}.`);
    seen.add(identifier);
  }
};

/**
 * Maps each listed product whose store identifier a declared product lists to that product, in
 * `provider_product`, writing only new or changed mappings and calling `onAccessChange` for the
 * users whose access they change. A listed product with no match is skipped with one warning per
 * process (a provider also lists its archived products). A catalog that cannot be read is logged,
 * counted, and its mappings are left alone.
 */
export const catalogSync = ({ store, providers, products, access }: CatalogDeps): SyncCatalog => {
  const keyOf = new Map(products.flatMap((declared) => (declared.storeIdentifiers ?? []).map((identifier) => [identifier, declared.key])));
  const warned = new Set<string>();
  const onDemand = new Map<string, { startedAt: number; run: Promise<number> }>();

  const syncNow: SyncCatalog = async (logger, only) => {
    let failures = 0;
    const productIds = new Map((await store.productEntitlements()).map((row) => [row.key, row.id]));
    const stored = await store.providerProducts();
    const changed: (ExternalProduct & { productId: string })[] = [];
    for (const provider of providers) {
      if (provider.catalog === undefined) continue;
      if (only !== undefined && (only.provider !== provider.id || only.account !== provider.account)) continue;
      const source = `provider ${provider.id}, account ${provider.account}`;
      let listed;
      try {
        listed = await provider.catalog.listProducts();
      } catch (error) {
        failures++;
        logger.warn(`subscriptions: catalog of ${source} could not be read: ${String(error)}`);
        continue;
      }
      for (const { externalProductId, storeIdentifier } of listed) {
        const key = keyOf.get(storeIdentifier);
        const productId = key === undefined ? undefined : productIds.get(key);
        if (productId === undefined) {
          const warning = `subscriptions: ${source} lists product ${externalProductId} (${storeIdentifier}), which no declared product lists`;
          if (!warned.has(warning)) logger.warn(warning);
          warned.add(warning);
          continue;
        }
        const mapping = { provider: provider.id, account: provider.account, externalProductId, productId };
        const same = (row: (typeof stored)[number]) =>
          row.provider === mapping.provider && row.account === mapping.account && row.externalProductId === externalProductId;
        if (stored.find(same)?.productId !== productId) changed.push(mapping);
      }
    }
    if (changed.length === 0) return failures;
    const users = access.onAccessChange === undefined ? [] : await store.liveUsersOf({ productIds: [], externalProducts: changed }, new Date());
    await saveAndReport(store, access, logger, users, async () => {
      await store.saveMappings(changed);
      return true;
    });
    return failures;
  };

  return (logger, only) => {
    if (only === undefined) return syncNow(logger);
    const key = JSON.stringify([only.provider, only.account]);
    const last = onDemand.get(key);
    if (last !== undefined && Date.now() - last.startedAt < onDemandInterval) return last.run;
    const run = syncNow(logger, only);
    onDemand.set(key, { startedAt: Date.now(), run });
    // A run that threw is not shared: the next read tries again.
    run.catch(() => onDemand.delete(key));
    return run;
  };
};
