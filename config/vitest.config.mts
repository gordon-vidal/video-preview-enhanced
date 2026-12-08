import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  test: {
    include: ['test/vitest/**/*.test.ts'],
    environment: 'node',
    pool: 'threads',
    // Real child processes (node, ffmpeg) exceed Vitest's 5 s default when verify:fast runs other checks in parallel.
    testTimeout: 15_000,
    hookTimeout: 15_000,
    restoreMocks: true,
    unstubGlobals: true,
    typecheck: {
      enabled: true,
      include: ['test/vitest/**/*.test.ts'],
      tsconfig: 'config/tsconfig.vitest.json',
    },
  },
});
