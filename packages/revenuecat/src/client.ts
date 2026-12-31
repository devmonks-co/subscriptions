import createClient from 'openapi-fetch';

import type { Page, Paths } from './api-types.js';

const baseUrl = 'https://api.revenuecat.com/v2';
/** A request that takes longer is unavailable. */
const timeoutMs = 5000;
/** The largest page RevenueCat answers. */
const pageSize = 100;
/** Pages read before a list is unavailable: 10,000 items, far more than one customer or catalog has. */
const maxPages = 100;

export interface ClientOptions {
  projectId: string;
  /** A version 2 secret key with read access to customer information and to products. */
  apiKey: string;
}

/**
 * A whole list, never part of one: a list cut short would end purchases that are still there.
 * `cause` says why a list is unavailable: the HTTP status, `timeout`, or why the paging stopped.
 */
type ListAnswer<Item> = { status: 'ok'; items: Item[] } | { status: 'unknown_customer' } | { status: 'unavailable'; cause: string };

const unavailable = (cause: string) => ({ status: 'unavailable', cause }) as const;

/** The cursor of a `next_page` URL; RevenueCat sends the URL whole, with `starting_after`. */
const cursorOf = (nextPage: string) => new URL(nextPage, baseUrl).searchParams.get('starting_after');

/** One page as `openapi-fetch` answers it: the page, or RevenueCat's error. */
interface PageAnswer<Item> {
  data?: Page<Item>;
  error?: { type: string };
  response: Response;
}

/** The list a read is of, named in the error a read cut short logs. */
interface ListName {
  path: string;
  /** `customer <id>` or `project <id>`. */
  of: string;
}

/** A read that stops before the last page is a bug or a loop at RevenueCat, so it is logged, not only unavailable. */
const stopped = ({ path, of }: ListName, pages: number, why: string) => {
  console.error(`subscriptions: RevenueCat read of ${path} for ${of} stopped after ${String(pages)} pages: ${why}`);
  return unavailable(why);
};

/** Every page of a list, until `next_page` is null; a cursor read before would loop, so it is unavailable. */
const allPages = async <Item>(
  list: ListName,
  page: (startingAfter: string | undefined) => Promise<PageAnswer<Item>>,
): Promise<ListAnswer<Item>> => {
  const items: Item[] = [];
  const cursors = new Set<string>();
  let startingAfter: string | undefined;
  for (let read = 1; read <= maxPages; read++) {
    const { data, error, response } = await page(startingAfter);
    if (data === undefined) {
      return response.status === 404 && error?.type === 'resource_missing'
        ? { status: 'unknown_customer' }
        : unavailable(`HTTP ${String(response.status)}`);
    }
    items.push(...data.items);
    if (data.next_page === null) return { status: 'ok', items };
    const cursor = cursorOf(data.next_page);
    if (cursor === null) return stopped(list, read, 'next_page has no starting_after');
    if (cursors.has(cursor)) return stopped(list, read, `next_page repeats the cursor ${cursor}`);
    cursors.add(cursor);
    startingAfter = cursor;
  }
  return stopped(list, maxPages, 'the page cap');
};

const wholeList = async <Item>(
  list: ListName,
  page: (startingAfter: string | undefined) => Promise<PageAnswer<Item>>,
): Promise<ListAnswer<Item>> => {
  try {
    return await allPages(list, page);
  } catch (error) {
    // A timeout, a network failure, or an answer without the body its status promises.
    return unavailable(error instanceof DOMException && error.name === 'TimeoutError' ? 'timeout' : String(error));
  }
};

/** RevenueCat's REST API version 2, typed by `api-types.ts`. */
export const revenueCatClient = ({ projectId, apiKey }: ClientOptions) => {
  const client = createClient<Paths>({ baseUrl, headers: { Authorization: `Bearer ${apiKey}` } });

  /** One page of a list; `path` holds the ids the list needs besides the project's. */
  const pageOf = <Path extends object>(path: Path, startingAfter: string | undefined) => ({
    params: {
      path: { project_id: projectId, ...path },
      query: { limit: pageSize, ...(startingAfter === undefined ? {} : { starting_after: startingAfter }) },
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const subscriptionsPath = '/projects/{project_id}/customers/{customer_id}/subscriptions';
  const purchasesPath = '/projects/{project_id}/customers/{customer_id}/purchases';
  const productsPath = '/projects/{project_id}/products';

  return {
    /** Every subscription of the customer. */
    listSubscriptions: (customerId: string) =>
      wholeList({ path: subscriptionsPath, of: `customer ${customerId}` }, (startingAfter) =>
        client.GET(subscriptionsPath, pageOf({ customer_id: customerId }, startingAfter)),
      ),
    /** Every one-time purchase of the customer. */
    listPurchases: (customerId: string) =>
      wholeList({ path: purchasesPath, of: `customer ${customerId}` }, (startingAfter) =>
        client.GET(purchasesPath, pageOf({ customer_id: customerId }, startingAfter)),
      ),
    /** Every product of the project, archived ones too. */
    listProducts: () =>
      wholeList({ path: productsPath, of: `project ${projectId}` }, (startingAfter) =>
        client.GET(productsPath, pageOf({}, startingAfter)),
      ),
  };
};
