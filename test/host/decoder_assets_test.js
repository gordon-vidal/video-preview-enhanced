'use strict';
// node test/run.js unit --grep decoder_assets: the decoder build's one description (src/decoder-assets.js) and the
// shells that read it: the webview engine config (src/activation/engine-config.js) and the page's early fetch
// (src/unified-html.js) name the same files, each through its own URL scheme.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const decoder = require('../../src/decoder-assets');
const { EngineConfig } = require('../../src/activation/engine-config');
const { unifiedHtml } = require('../../src/unified-html');

const ROOT = path.resolve(__dirname, '..', '..');
const LIBAV = path.join(ROOT, 'media', decoder.LIBAV_DIR);

{ // Discovery: only the versioned vpe loader, never the unversioned copy or the .mjs builds beside it.
  assert.equal(decoder.findLoader(['libav-vpe.js', 'libav-6.1-vpe.mjs', 'libav-6.1-vpe.wasm.js', 'libav-6.1-vpe.js']), 'libav-6.1-vpe.js');
  assert.equal(decoder.findLoader(['libav-vpe.js', 'README.md']), undefined);
  const loader = decoder.loaderIn(LIBAV);
  assert.match(loader, /^libav-[\d.]+-vpe\.js$/);
  for (const f of decoder.companionsOf(loader)) assert.ok(fs.existsSync(path.join(LIBAV, f)), `${f} beside the loader`);
}

{ // The files: the three workers, the loader and its two companions, and the LGPL material beside the decoder.
  assert.deepEqual(decoder.decoderFiles('libav-1-vpe.js'), [
    'decoder-worker.js', 'thumbs-worker.js', 'xray-worker.js',
    'libav-vpe/libav-1-vpe.js', 'libav-vpe/libav-1-vpe.wasm.js', 'libav-vpe/libav-1-vpe.wasm.wasm',
  ]);
  assert.deepEqual(decoder.decoderNoticeFiles(), ['libav-vpe/LICENSE-NOTE.md', 'libav-vpe/LICENSE-full.txt', 'libav-vpe/vpe-fragments.json']);
  for (const f of [...decoder.DECODER_WORKERS, ...decoder.decoderNoticeFiles()]) assert.ok(fs.existsSync(path.join(ROOT, 'media', f)), `media/${f}`);
}

{ // URL fields and the early fetch, in any scheme.
  const urls = decoder.decoderUrls({ media: (f) => `/m/${f}`, base: '/m/libav-vpe', loader: 'libav-1-vpe.js' });
  assert.deepEqual(urls, {
    workerUrl: '/m/decoder-worker.js', xrayWorkerUrl: '/m/xray-worker.js', libavBase: '/m/libav-vpe',
    loader: '/m/libav-vpe/libav-1-vpe.js', variant: 'vpe',
  });
  assert.deepEqual(decoder.earlyFetchUrls(urls), ['/m/decoder-worker.js', '/m/libav-vpe/libav-1-vpe.js', '/m/libav-vpe/libav-1-vpe.wasm.js', '/m/libav-vpe/libav-1-vpe.wasm.wasm']);
}

{ // The webview engine config: the descriptor's fields through asWebviewUri, the host's own policy beside them.
  const join = (base, ...p) => ({ fsPath: path.join(base.fsPath, ...p), toString: () => `vsc:${path.relative(ROOT, path.join(base.fsPath, ...p)).replace(/\\/g, '/')}` });
  const core = {
    vscode: { Uri: { joinPath: join } },
    context: { extensionUri: { fsPath: ROOT } },
    switches: { debug: false, load: {}, totalMem: () => 0, hdrForce: () => false, thumbPassOff: () => false, noWebgl: () => false },
    config: () => ({}),
    remoteName: () => 'ssh-remote',
    log: () => {},
  };
  const ec = new EngineConfig(core, { nativeAllowedHere: () => false, nativeTransport: () => 'message' });
  const build = ec.libavBuild();
  assert.equal(build.loader, decoder.loaderIn(LIBAV));
  assert.equal(build.variant, 'vpe');
  const cfg = ec.engineCfg({ asWebviewUri: (u) => `https://wv/${u.toString()}` });
  const base = 'https://wv/vsc:media/libav-vpe';
  assert.deepEqual(
    { workerUrl: cfg.workerUrl, xrayWorkerUrl: cfg.xrayWorkerUrl, libavBase: cfg.libavBase, loader: cfg.loader, variant: cfg.variant },
    decoder.decoderUrls({ media: (f) => `https://wv/vsc:media/${f}`, base, loader: build.loader }),
  );
  assert.equal(cfg.remote, true, 'host policy stays the host\'s');
  assert.equal(cfg.mem, null, 'no memory budgets for a remote webview');

  // The page's early fetch asks for the same four files the config names.
  const html = unifiedHtml({ cspSource: 'x', uri: (...p) => `https://wv/vsc:media/${p.join('/')}`, base, loader: build.loader, nonce: 'n', cfg: {} });
  const early = JSON.parse(/for\(const u of (\[[^\]]*\])\)/.exec(html)[1]);
  assert.deepEqual(early, decoder.earlyFetchUrls(cfg));
}

finish('decoder_assets_test: one decoder description feeds the engine config, early fetch and file lists');
