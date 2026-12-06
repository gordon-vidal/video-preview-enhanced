'use strict';
// Builds the Svelte 5 UI package (ui/, ADR 0010) into the webview bundle: media/dist/vpe-ui.js (global VpeSvelteUi)
// and media/dist/vpe-ui.css. ui/ has its own dependencies: `npm --prefix ui ci`.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const uiRoot = path.join(root, 'ui');
const OUT = [['vpe-ui.js', 'media/dist/vpe-ui.js'], ['vpe-ui.css', 'media/dist/vpe-ui.css']];

async function build() {
  const vitePath = path.join(uiRoot, 'node_modules', 'vite', 'package.json');
  if (!fs.existsSync(vitePath)) throw new Error('ui/node_modules is missing: run npm --prefix ui ci');
  const viteMain = require.resolve('vite', { paths: [uiRoot] });
  const vite = await import(pathToFileURL(viteMain).href);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-svelte-'));
  try {
    await vite.build({
      root: uiRoot,
      configFile: path.join(uiRoot, 'vite.config.ts'),
      logLevel: 'silent',
      build: {
        outDir,
        emptyOutDir: true,
        // VS Code 1.82 ships Chromium 114.
        target: 'chrome114',
        lib: { entry: 'src/index.ts', formats: ['iife'], name: 'VpeSvelteUi', fileName: () => 'vpe-ui.js', cssFileName: 'vpe-ui' },
      },
    });
    return OUT.map(([from, rel]) => [path.join(root, rel), fs.readFileSync(path.join(outDir, from), 'utf8').replace(/\r\n/g, '\n')]);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

async function main() {
  const files = await build();
  const rel = (file) => path.relative(root, file).split(path.sep).join('/');
  if (process.argv.includes('--check')) {
    for (const [file, text] of files) {
      const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : null;
      if (current === text) console.log(`${rel(file)} is up to date`);
      else {
        process.stderr.write(`${rel(file)} is ${current === null ? 'missing' : 'out of date'}: run npm run build:svelte\n`);
        process.exitCode = 1;
      }
    }
    return;
  }
  for (const [file, text] of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    console.log(`wrote ${rel(file)} (${Math.round(Buffer.byteLength(text) / 1024)} KB)`);
  }
}

main().catch((e) => { process.stderr.write(`${e && e.stack || e}\n`); process.exitCode = 1; });
