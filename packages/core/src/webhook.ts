import { APIError, createAuthEndpoint } from 'better-auth/api';

import { providerById, type Provider } from './provider.js';
import type { Store } from './store.js';

/** Called for an event that changes the provider's catalog; it may be called more than once for one change. */
export type OnCatalogChange = (change: { provider: string; account: string; event: unknown }) => Promise<void> | void;

/** Calls the hook when the event changes the catalog; answers whether it did. */
export const tellCatalogChange = async (provider: Provider, event: unknown, hook: OnCatalogChange | undefined) => {
  if (hook === undefined || provider.webhook.catalogChanged?.(event) !== true) return false;
  await hook({ provider: provider.id, account: provider.account, event });
  return true;
};

/** The body parsed as JSON, without NUL characters in its strings: Postgres `jsonb` refuses them. */
const parsed = (body: string): unknown => {
  try {
    return JSON.parse(body, (_key, value: unknown) => (typeof value === 'string' ? value.replaceAll('\u0000', '') : value));
  } catch {
    return undefined;
  }
};

/**
 * `POST /subscriptions/webhook/:provider`: verifies the request and saves the event, its body
 * parsed as JSON, as `pending`. It reads no provider and writes no purchase; processing does
 * (design D6). A catalog change is also told at once; `sweep()` tells it again from the saved event.
 */
export const webhookEndpoint = (store: Store, providers: readonly Provider[], onCatalogChange: OnCatalogChange | undefined) =>
  createAuthEndpoint(
    '/subscriptions/webhook/:provider',
    { method: 'POST', disableBody: true, requireRequest: true, cloneRequest: true },
    async (ctx) => {
      const provider = providerById(providers, ctx.params.provider);
      if (provider === undefined) throw new APIError('NOT_FOUND');
      const body = await ctx.request.clone().text();
      if (!(await provider.webhook.verify(ctx.request))) throw new APIError('UNAUTHORIZED');

      const payload = parsed(body);
      const externalEventId = payload === undefined ? undefined : provider.webhook.eventId(payload);
      if (externalEventId === undefined) throw new APIError('BAD_REQUEST', { message: 'Not an event with an id.' });

      await store.saveEvent({ provider: provider.id, externalEventId, payload, receivedAt: new Date() });
      await tellCatalogChange(provider, payload, onCatalogChange).catch((error: unknown) => {
        ctx.context.logger.warn(`subscriptions: onCatalogChange failed for event ${externalEventId}: ${String(error)}`);
      });
      return ctx.json({ received: true });
    },
  );
