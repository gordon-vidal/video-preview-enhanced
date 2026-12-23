'use strict';
// node test/run.js unit --grep unified_html: the unified webview page (src/unified-html.js) without VS Code: the CSP
// (connect-src loopback ports per transport), the nonce on every script, the script load order the globals need,
// every script on disk, the escaping of the config and of inlined assets, and the DOM the Svelte player mounts on.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { unifiedHtml, UNIFIED_CSS, UNIFIED_SCRIPTS, DEBUG_SCRIPTS, ENTRY_SCRIPT } = require('../../src/unified-html');
const { earlyFetchScript } = require('../../src/page-assets');
// The decoder and media utilities in the order their globals need (the single player's page had this order before
// the unified page replaced it; engine.js reads the four modules before it).
const BASE_ORDER = [
  'membudget.js', 'timestretch.js', 'pool.js', 'hdr.js', 'dist/platform-core.js', 'dist/engine-core.js',
  'dist/playback-core.js', 'thumbs.js', 'gl-renderer.js', 'codec-utils.js', 'decoder-boot.js', 'engine.js', 'picture.js',
  'inspect.js', 'scopes.js', 'exactframe.js',
  'xray.js', 'modes.js',
  'abloop.js',
];

const MEDIA = path.join(__dirname, '..', '..', 'media');
const uri = (...p) => `vsc:/media/${p.join('/')}`;
const input = (more = {}) => ({
  cspSource: 'vsc-src:', uri, base: 'vsc:/build', loader: 'libav-vpe.js', nonce: 'NONCE123', cfg: { page: 1 },
  sequence: false, framePort: 0, transport: 'message', debug: false, ...more,
});
const csp = (html) => /Content-Security-Policy" content="([^"]*);"/.exec(html)[1];
const connect = (html) => csp(html).split('; ').find((d) => d.startsWith('connect-src '));
const srcsOf = (html, nonce = 'NONCE123') => [...html.matchAll(new RegExp(`<script nonce="${nonce}" src="vsc:/media/([^"]+)"></script>`, 'g'))]
  .map((m) => m[1]);

{ // connect-src: the loopback frame server only for the transport in use, only with a port; tests allow both.
  assert.strictEqual(connect(unifiedHtml(input())), 'connect-src vsc-src: blob:');
  assert.strictEqual(connect(unifiedHtml(input({ transport: 'http' }))), 'connect-src vsc-src: blob:', 'no port: nothing');
  // HTTP also lets a large Compare grid's tiles use WebSockets (6 HTTP streams per origin).
  assert.strictEqual(connect(unifiedHtml(input({ framePort: 4321, transport: 'http' }))),
    'connect-src vsc-src: blob: http://127.0.0.1:4321 ws://127.0.0.1:4321');
  assert.strictEqual(connect(unifiedHtml(input({ framePort: 4321, transport: 'ws' }))),
    'connect-src vsc-src: blob: ws://127.0.0.1:4321');
  assert.strictEqual(connect(unifiedHtml(input({ framePort: 4321, transport: 'message' }))), 'connect-src vsc-src: blob:');
  assert.strictEqual(connect(unifiedHtml(input({ framePort: 4321, transport: 'message', debug: true }))),
    'connect-src vsc-src: blob: http://127.0.0.1:4321 ws://127.0.0.1:4321');
  assert.strictEqual(connect(unifiedHtml(input({ framePort: 4321, transport: undefined }))), 'connect-src vsc-src: blob:',
    'no transport means message');
}

{ // The rest of the CSP is fixed and matches the single player's page.
  const html = unifiedHtml(input());
  assert.deepStrictEqual(csp(html).split('; ').slice(0, 6), [
    "default-src 'none'",
    'img-src vsc-src: blob: data:',
    'media-src vsc-src: blob: data:',
    "style-src 'nonce-NONCE123' vsc-src:",
    "script-src 'nonce-NONCE123' vsc-src: blob: 'wasm-unsafe-eval'",
    'worker-src blob:',
  ]);
  assert.match(html, /^<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">\n/);
  const links = [...html.matchAll(/<link rel="stylesheet" href="vsc:\/media\/([^"]+)">/g)].map((m) => m[1]);
  assert.deepStrictEqual(links, UNIFIED_CSS);
  assert.deepStrictEqual(UNIFIED_CSS, ['tokens-vscode.css', 'player.css', 'compare.css', 'folder-rail.css', 'dist/vpe-ui.css']);
}

{ // Every script tag carries the nonce; the tags are exactly UNIFIED_SCRIPTS, in order, after the config.
  const html = unifiedHtml(input());
  const tags = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
  for (const t of tags.filter((x) => !x.includes('application/json'))) assert.ok(t.includes('nonce="NONCE123"'), t);
  assert.deepStrictEqual(srcsOf(html), UNIFIED_SCRIPTS);
  assert.ok(html.indexOf('id="cfg"') < html.indexOf(`src="vsc:/media/${UNIFIED_SCRIPTS[0]}"`), 'config before the scripts');
  assert.strictEqual(new Set(UNIFIED_SCRIPTS).size, UNIFIED_SCRIPTS.length, 'no script twice');
}

{ // Every script exists under media/, and none of the old page scripts (player.js, compare.js) is loaded.
  for (const f of UNIFIED_SCRIPTS) assert.ok(fs.existsSync(path.join(MEDIA, f)), `media/${f} exists`);
  for (const f of UNIFIED_CSS) assert.ok(fs.existsSync(path.join(MEDIA, f)), `media/${f} exists`);
  assert.ok(!UNIFIED_SCRIPTS.includes('player.js') && !UNIFIED_SCRIPTS.includes('compare.js'), 'no old page script');
}

{ // Load order: each module after the globals it reads.
  const at = (f) => { const i = UNIFIED_SCRIPTS.indexOf(f); assert.ok(i >= 0, `${f} is loaded`); return i; };
  const before = (a, b) => assert.ok(at(a) < at(b), `${a} before ${b}`);
  // The decoder and media base keeps its order, first.
  assert.deepStrictEqual(UNIFIED_SCRIPTS.slice(0, BASE_ORDER.length), BASE_ORDER, 'the base order is kept, first');
  for (const dep of ['dist/platform-core.js', 'dist/engine-core.js', 'gl-renderer.js', 'codec-utils.js', 'decoder-boot.js']) before(dep, 'engine.js');
  for (const consumer of ['thumbs.js', 'codec-utils.js', 'engine.js', 'picture.js']) {
    before('dist/playback-core.js', consumer);
  }
  assert.ok(!UNIFIED_SCRIPTS.includes('compare-sync.js'), 'the old Compare lockstep is gone (media/page/ holdLagging)');
  // The session's signals runtime is the one the UI bundles reuse (tools/signals-shared.mjs).
  before('dist/session-core.js', 'dist/webview-ui.js');
  before('dist/session-core.js', 'dist/vpe-ui.js');
  for (const core of ['engine.js', 'compare-compositor.js']) before(core, 'dist/vpe-ui.js');
  assert.strictEqual(UNIFIED_SCRIPTS.at(-1), 'dist/vpe-ui.js', 'the Svelte player comes last');
  assert.ok(!UNIFIED_SCRIPTS.includes('player-host-adapter.js'), 'the webview port is in dist/session-core.js');
}

{ // entryScript: the boot script loads last; without one the page ends with the Svelte player.
  const html = unifiedHtml(input({ entryScript: 'dist/page-entry.js' }));
  const srcs = srcsOf(html);
  assert.deepStrictEqual(srcs, [...UNIFIED_SCRIPTS, 'dist/page-entry.js']);
  for (const name of ['player-subs.js', 'player-tool-hosts.js']) {
    assert.ok(srcs.indexOf(name) >= 0 && srcs.indexOf(name) < srcs.indexOf('dist/page-entry.js'), name);
  }
  assert.ok(!unifiedHtml(input()).includes('dist/page-entry.js'));
}

{ // The test probes load only with debug, each right after the script it needs; the rest of the page is unchanged.
  const probes = Object.values(DEBUG_SCRIPTS);
  assert.deepStrictEqual(probes.sort(), ['compare-debug.js', 'debug-probe.js', 'player-probe.js']);
  for (const f of probes) assert.ok(fs.existsSync(path.join(MEDIA, f)), `media/${f} exists`);
  const plain = srcsOf(unifiedHtml(input({ debug: false, entryScript: 'dist/page-entry.js' })));
  for (const f of probes) assert.ok(!plain.includes(f), `${f} is not loaded without debug`);
  assert.ok(!unifiedHtml(input()).includes('-probe.js') && !unifiedHtml(input()).includes('compare-debug.js'));
  const dbg = srcsOf(unifiedHtml(input({ debug: true, probes: true, entryScript: 'dist/page-entry.js' })));
  assert.deepStrictEqual(srcsOf(unifiedHtml(input({ debug: true, entryScript: 'dist/page-entry.js' }))), plain, 'debug without probes loads none');
  assert.deepStrictEqual(dbg.filter((f) => !probes.includes(f)), plain, 'debug only adds the probes');
  for (const [after, probe] of Object.entries(DEBUG_SCRIPTS)) assert.strictEqual(dbg.indexOf(probe), dbg.indexOf(after) + 1, `${probe} right after ${after}`);
  assert.ok(dbg.indexOf('debug-probe.js') < dbg.indexOf('player-probe.js'), 'debug-probe.js before player-probe.js, which installs it');
  assert.ok(dbg.indexOf('player-probe.js') < dbg.indexOf('dist/page-entry.js'));
}

{ // The decoder's files download before the scripts and styles load; image sequences have no decoder.
  const html = unifiedHtml(input());
  const early = /<script nonce="NONCE123">\{const controller=new AbortController\(\), responses=\{\};self\.vpeEarly=\{controller,responses\};for\(const u of (\[[^\]]*\])\)/.exec(html);
  assert.ok(early, 'early fetch script');
  assert.deepStrictEqual(JSON.parse(early[1]), [
    'vsc:/media/decoder-worker.js', 'vsc:/build/libav-vpe.js', 'vsc:/build/libav-vpe.wasm.js', 'vsc:/build/libav-vpe.wasm.wasm',
  ]);
  assert.ok(html.indexOf('self.vpeEarly') < html.indexOf('player.css'), 'before the stylesheets');
  assert.ok(!unifiedHtml(input({ sequence: true })).includes('vpeEarly'));
}

{ // The config: "<" never closes the JSON script early, and it round-trips.
  const cfg = { page: 2, goto: { frame: 120 }, names: ['</script><b>x.mp4', 'b</style>.mkv'], resume: 3.5 };
  const html = unifiedHtml(input({ cfg }));
  const m = /<script type="application\/json" id="cfg">([^]*?)<\/script>/.exec(html);
  assert.ok(!m[1].includes('<'));
  assert.deepStrictEqual(JSON.parse(m[1]), cfg);
}

{ // Inlined CSS and small scripts keep the nonce and can never close their elements early.
  const html = unifiedHtml(input({
    inlineCss: ['body{color:red}</style><script>x', '.cell{}', '.rail{}'],
    inlineScripts: { 'modes.js': 'const s="</script><!--";' },
  }));
  assert.ok(!html.includes('<link rel="stylesheet"'), 'inlined CSS replaces the link tags');
  assert.ok(html.includes('<style nonce="NONCE123">body{color:red}<\\/style><script>x</style>'));
  assert.ok(html.includes('<script nonce="NONCE123" data-src="modes.js">const s="<\\/script><\\!--";</script>'));
  assert.ok(!html.includes('src="vsc:/media/modes.js"'), 'the inlined script is not also loaded');
  assert.strictEqual(srcsOf(html).length, UNIFIED_SCRIPTS.length - 1);
}

{ // The DOM: the Svelte player's root and the captions layer, once each; nothing else the page draws itself.
  const body = /<body[^>]*>([^]*)<\/body>/.exec(unifiedHtml(input()))[1];
  const ids = [...body.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(ids, ['cfg', 'vpe-svelte', 'subs']);
}

{ // bodyClass: Compare's stage rules (media/compare.css body.compare) can be switched on; nothing unsafe gets in.
  assert.match(unifiedHtml(input()), /<\/head><body class="vpe-svelte">\n/);
  assert.match(unifiedHtml(input({ bodyClass: 'compare' })), /<body class="compare vpe-svelte">/);
  assert.match(unifiedHtml(input({ bodyClass: 'a"><script>' })), /<body class="ascript vpe-svelte">/);
}

{ // media/page-manifest.json is the one list every shell loads: the extension's lists are its own.
  const manifest = JSON.parse(fs.readFileSync(path.join(MEDIA, 'page-manifest.json'), 'utf8'));
  assert.deepStrictEqual(manifest.css, UNIFIED_CSS);
  assert.deepStrictEqual(manifest.scripts, UNIFIED_SCRIPTS);
  assert.deepStrictEqual(manifest.debugScripts, DEBUG_SCRIPTS);
  assert.strictEqual(manifest.entry, ENTRY_SCRIPT);
  for (const probe of Object.values(manifest.debugScripts)) assert.ok(fs.existsSync(path.join(MEDIA, probe)), `media/${probe} exists`);
}

{ // earlyFetchScript: the extension's (nonce, default priority) as unifiedHtml writes it; a web page's without a nonce,
  // at low priority; URLs can never close the script early.
  const html = unifiedHtml(input());
  const urls = ['vsc:/media/decoder-worker.js', 'vsc:/build/libav-vpe.js', 'vsc:/build/libav-vpe.wasm.js', 'vsc:/build/libav-vpe.wasm.wasm'];
  assert.ok(html.includes(`${earlyFetchScript(urls, 'NONCE123')}\n`));
  const web = earlyFetchScript(['/a.js', '/x</script>.wasm'], undefined, 'low');
  assert.match(web, /^<script>\{/);
  assert.ok(web.includes("fetch(u,{priority:\"low\",signal:controller.signal})"));
  assert.strictEqual(web.match(/<\/script>/g).length, 1, 'only its own closing tag');
  const self = {};
  new Function('self', 'fetch', 'AbortController', web.replace(/^<script>|<\/script>$/g, ''))(self, (u, o) => Promise.resolve({ u, o }), AbortController);
  assert.deepStrictEqual(Object.keys(self.vpeEarly.responses), ['/a.js', '/x</script>.wasm']);
  assert.ok(self.vpeEarly.controller instanceof AbortController);
}

finish('unified_html_test: ok');
