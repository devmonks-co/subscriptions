## 1. Change

- [x] 1.1 Export the Postgres tables, `mapsPurchase` and `purchaseGivesAccess` (the condition the store runs); test: `packages/core/test/host-access.test.ts` covers "Host query and hasAccess agree"
- [x] 1.2 `auth.api.deleteUserData`, server only, one body with the user-delete hook; test: `packages/core/test/host-access.test.ts` covers "deleteUserData removes only that user's data"
- [x] 1.3 The queue takes a non-uuid id as no user on a uuid host; test: `packages/core/test/host-access.test.ts` covers "Event naming a RevenueCat anonymous id processed for the real user"
- [x] 1.4 README: how a host reads the tables and calls `deleteUserData`
- [x] 1.5 openspec archive add-host-access -y
