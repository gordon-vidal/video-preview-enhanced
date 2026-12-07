'use strict';
// Builds the real Svelte 5 workbench (ui/src/workbench/) into a self-contained single-file HTML
// suitable for inline interactive previews (html_preview / html_render) with real canvas playback.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..', '..');
const UI_ROOT = path.join(ROOT, 'ui');

const escapeStyle = (s) => String(s).replace(/<\/style/gi, '<\\/style');
const escapeScript = (s) => String(s).replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
const sanitizeCss = (s) => String(s).replace(/\b(\d+(?:\.\d+)?)vh\b/gi, '480px');

async function buildSvelteMockupHtml(opts = {}) {
  const vitePath = path.join(UI_ROOT, 'node_modules', 'vite', 'package.json');
  if (!fs.existsSync(vitePath)) throw new Error('ui/node_modules is missing: run npm --prefix ui ci');
  const viteMain = require.resolve('vite', { paths: [UI_ROOT] });
  const vite = await import(pathToFileURL(viteMain).href);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-svelte-mockup-'));
  try {
    await vite.build({
      root: UI_ROOT,
      configFile: path.join(UI_ROOT, 'vite.config.ts'),
      logLevel: 'silent',
      build: {
        outDir,
        emptyOutDir: true,
        target: 'chrome114',
        cssCodeSplit: false,
        lib: {
          entry: 'src/workbench/main.ts',
          formats: ['iife'],
          name: 'VpeSvelteWorkbench',
          fileName: () => 'workbench.js',
          cssFileName: 'workbench',
        },
      },
    });
    const js = fs.readFileSync(path.join(outDir, 'workbench.js'), 'utf8');
    const css = fs.existsSync(path.join(outDir, 'workbench.css'))
      ? fs.readFileSync(path.join(outDir, 'workbench.css'), 'utf8')
      : '';
    const initialTheme = opts.theme || 'vscode-dark';
    const initialScenario = opts.scenario || 'single';
    const embed = opts.embed !== false;

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
${escapeStyle(sanitizeCss(css))}
/* Inline-frame safety: never set vh or height:100% on html/body in T3 html_render. */
html, body {
  margin: 0;
  padding: 0;
  height: auto;
  background: transparent;
  overflow: visible;
}
</style>
</head>
<body data-embed="${embed ? '1' : '0'}" data-initial-theme="${initialTheme}" data-initial-scenario="${initialScenario}">
<div id="app"></div>
<script>
${escapeScript(js)}
</script>
</body>
</html>`;
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let out = '';
  let theme = 'vscode-dark';
  let scenario = 'single';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out' && args[i + 1]) out = args[++i];
    else if (args[i] === '--theme' && args[i + 1]) theme = args[++i];
    else if (args[i] === '--scenario' && args[i + 1]) scenario = args[++i];
  }
  buildSvelteMockupHtml({ theme, scenario })
    .then((html) => {
      if (out) {
        fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
        fs.writeFileSync(out, html, 'utf8');
        console.log(`wrote ${out} (${Math.round(Buffer.byteLength(html) / 1024)} KB)`);
      } else {
        process.stdout.write(html);
      }
    })
    .catch((err) => {
      process.stderr.write(`${err && err.stack || err}\n`);
      process.exitCode = 1;
    });
}

module.exports = { buildSvelteMockupHtml };
