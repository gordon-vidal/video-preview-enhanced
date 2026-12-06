import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [tailwindcss(), svelte()],
  // media/session imports signals too: one copy, resolved from ui/, so its signals are the ones the views subscribe to.
  resolve: { dedupe: ['@preact/signals-core'] },
  // `npm run dev` serves index.html (the workbench); the library build below ignores it.
  server: { fs: { allow: ['.', '../media/ui', '../media/session'] } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    lib: { entry: 'src/index.ts', formats: ['es'], fileName: 'vpe-ui' },
    cssCodeSplit: false,
  },
});
