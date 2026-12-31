import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/d1.ts'],
  format: ['esm'],
  target: 'node22',
  dts: true,
  clean: true,
});
