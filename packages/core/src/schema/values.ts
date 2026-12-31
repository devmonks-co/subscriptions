/** Allowed values of the text columns. They are checked in code; no column is an enum. */
export const productKinds = ['subscription', 'one_time', 'grant'] as const;
export const intervals = ['month', 'year'] as const;
export const environments = ['sandbox', 'production'] as const;
export const channels = ['app_store', 'play_store', 'test_store', 'web', 'admin'] as const;
/** Why a row ended (design D4): it ran out, a refund, renewal turned off, a failed renewal payment, a move to another product, a grant removed. */
export const endReasons = ['expired', 'refund', 'cancelled', 'billing_error', 'plan_changed', 'admin'] as const;
export const historyTypes = [
  'started',
  'renewed',
  'plan_changed',
  'cancelled',
  'uncancelled',
  'grace_started',
  'expired',
  'refunded',
  'revoked',
  'granted',
  'transferred',
  'restored',
] as const;
/** `provider_event.status`; design D6. */
export const eventStatuses = ['pending', 'processed', 'failed', 'ignored', 'unknown_user'] as const;

export const newId = () => crypto.randomUUID();
