import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  test: {
    include: ['test/vitest/**/*.test.ts'],
    environment: 'node',
    pool: 'threads',
    restoreMocks: true,
    unstubGlobals: true,
    typecheck: {
      enabled: true,
      include: ['test/vitest/**/*.test.ts'],
      tsconfig: 'config/tsconfig.vitest.json',
    },
  },
});
