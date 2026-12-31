/**
 * What a host reads the core's Postgres tables with: the tables, the join of a purchase to its
 * product, and the access rule as a condition. Writes stay the core's.
 */
export * from './schema/postgres.js';
export { mapsPurchase, purchaseGivesAccess } from './store-access-postgres.js';
