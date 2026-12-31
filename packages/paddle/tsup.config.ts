import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'node22',
  dts: true,
  clean: true,
  // The core is an optional peer used for its types only; the built types import it, not copy it.
  external: ['@devmonks/subscriptions-core'],
});
