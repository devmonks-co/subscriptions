/**
 * What a host on Cloudflare D1 (or SQLite) reads the core's tables with: the tables, the join of
 * a purchase to its product, and the access condition. Writes stay the core's.
 */
export * from './schema/sqlite.js';
export { mapsPurchase, purchaseGivesAccess } from './store-access-sqlite.js';
