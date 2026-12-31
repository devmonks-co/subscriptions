import type { Provider } from '@devmonks/subscriptions-core';

interface NmiOptions {
  /** Names the NMI merchant account in the core's rows. */
  account: string;
}

const notBuilt = (): never => {
  throw new Error('subscriptions: the NMI adapter is not built yet.');
};

/** A provider with all six groups. */
type DriveProvider = Provider & Required<Pick<Provider, 'catalog' | 'catalogAdmin' | 'pricing' | 'billing'>>;

/**
 * The NMI adapter (design D11): a drive provider with every group, channel `web`. Each method is
 * a stub until the NMI change fills it in.
 */
export const nmi = (options: NmiOptions): DriveProvider => ({
  id: 'nmi',
  account: options.account,
  webhook: { verify: notBuilt, eventId: notBuilt, customersIn: notBuilt },
  readState: notBuilt,
  catalog: { listProducts: notBuilt },
  catalogAdmin: { createProduct: notBuilt, updateProduct: notBuilt, archiveProduct: notBuilt },
  pricing: { setPrice: notBuilt },
  billing: { checkout: notBuilt, cancel: notBuilt, changeProduct: notBuilt },
});
