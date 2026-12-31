## 1. Change

- [x] 1.1 The D1 store (`store-d1.ts`), the `/d1` entry and `createStore` for a D1 handle; the SQLite store's shared queries take a sync or async handle and long lists go through `json_each`
- [x] 1.2 The D1 run of the suite on Miniflare; test: `packages/core/test/database-dialects.test.ts` covers "The suite runs on Postgres, SQLite and D1"
- [x] 1.3 Test: `packages/core/test/atomic-writes.test.ts` covers "Two writers on the same row", "Two consumers leasing the queue" and "A list longer than D1's variable limit"
- [x] 1.4 README: D1 setup and a Workers example; `bun run pack` sizes in the pull request
- [x] 1.5 openspec archive add-d1-store -y
