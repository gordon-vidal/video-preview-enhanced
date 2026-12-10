import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [tailwindcss(), svelte()],
  // media/session imports signals too: one copy, resolved from ui/, so its signals are the ones the views subscribe to.
  resolve: { dedupe: ['@preact/signals-core'] },
  server: { fs: { allow: ['.', '../media/ui', '../media/session'] } },
  test: {
    // The root package.json declares workspaces, so the default resolves to the repo root's cache, which the root
    // Vitest run (started in parallel by verify:fast) also uses and clears: ENOTEMPTY on Windows.
    fsModuleCachePath: 'node_modules/.vitest-cache',
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/setup.ts'],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: 'chromium' }],
      screenshotFailures: false,
    },
  },
});
