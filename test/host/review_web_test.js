'use strict';
// node test/host/review_web_test.js: review --web. Its flags and dry-run plan (the review's worktree and build, the
// revision's web build, no package and no VS Code); the static server (media types, _headers, refusals outside the
// site, other methods and other Host names); a run against a real temporary worktree of HEAD that serves that
// revision until SIGINT and then removes the worktree and the work folder, also when the web build fails.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..', '..');
const script = path.join(root, 'tools', 'review.js');
const { parseArgs } = require('../../tools/review/args');
const { runPackagePlan } = require('../../tools/review/launch');
const { webReview } = require('../../tools/review/web');
const { findMain, TOOL_ROOT } = require('../../tools/review/target');
const { createSiteServer } = require('../../tools/static-site');
const { bindSafePort } = require('../twin/unsafe-ports');

const git = (cwd, ...a) => spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8', windowsHide: true }).stdout.trim();
const cmds = (out) => out.split(/\r?\n/).filter((l) => l.startsWith('CMD: ')).map((l) => l.slice(5));

function request(port, { method = 'GET', urlPath = '/', host } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: host ? { host } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => resolve({ error: e.code || e.message }));
    req.end();
  });
}

/** A site as tools/build-web.js lays it out, small. */
function writeSite(dir, index = '<!doctype html><title>t</title>') {
  fs.mkdirSync(path.join(dir, 'media', 'libav-vpe'), { recursive: true });
  fs.writeFileSync(path.join(dir, '_headers'), '/*\n  Cross-Origin-Opener-Policy: same-origin\n  Cross-Origin-Embedder-Policy: require-corp\n');
  fs.writeFileSync(path.join(dir, 'index.html'), index);
  fs.writeFileSync(path.join(dir, 'main.js'), 'void 0;\n');
  fs.writeFileSync(path.join(dir, 'page.html'), 'page');
  for (const d of ['page', 'folder']) {
    fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, d, 'index.html'), `${d}/`);
  }
  fs.writeFileSync(path.join(dir, 'media', 'libav-vpe', 'x.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
}

const main = findMain(TOOL_ROOT);
// A Windows temp path can use an 8.3 alias while Git lists the long path. Track the worktree's own registration.
function registration(dir) {
  const admin = git(dir, 'rev-parse', '--absolute-git-dir');
  assert(path.isAbsolute(admin) && fs.existsSync(path.join(admin, 'gitdir')), 'linked worktree registration exists');
  return admin;
}

(async () => {
  // ---- flags ----
  assert.strictEqual(parseArgs(['--web']).web, true);
  assert.strictEqual(parseArgs(['my-branch', '-Web']).web, true);
  assert.strictEqual(parseArgs(['my-branch']).web, false, 'the extension review stays the default');
  const ok = parseArgs(['feat/x', '--web', '--dirty', '--keep', '--dry-run']);
  assert.deepStrictEqual([ok.target, ok.dirty, ok.keep, ok.dryRun], ['feat/x', true, true, true]);
  for (const extra of [['--dev'], ['--installed'], ['--link', 'slow-ssh'], ['--no-wait'], ['--extra-media', 'x'], ['--package-only'], ['--check'], ['--ffmpeg', 'f']]) {
    assert.throws(() => parseArgs(['--web', ...extra]), new RegExp(`--web cannot be combined with ${extra[0]}`), extra.join(' '));
  }

  // ---- dry run: the review's worktree and build, the revision's own web build, loopback; no package, no VS Code ----
  const dry = spawnSync(process.execPath, [script, 'HEAD', '--web', '--dry-run'],
    { encoding: 'utf8', cwd: os.tmpdir(), env: { ...process.env, VPE_REVIEW_CONFIG: 'off' }, windowsHide: true });
  assert.strictEqual(dry.status, 0, dry.stdout + dry.stderr);
  const sha = git(main, 'rev-parse', 'HEAD'); // the launcher resolves refs in the main checkout
  assert(new RegExp(`commit\\s+: ${sha}`).test(dry.stdout), dry.stdout);
  const c = cmds(dry.stdout);
  const at = (re) => c.findIndex((x) => re.test(x));
  const steps = [new RegExp(`worktree add --detach "[^"]*vpe-review-[^"]*[\\\\/]src" ${sha}$`), /^prepare deps in /, /npm run build$/,
    /tools\/build-web\.js buildWeb>" "[^"]*[\\/]src" "[^"]*[\\/]site"$/, /^serve "[^"]*[\\/]site" at http:\/\/127\.0\.0\.1:/, /worktree remove --force/];
  const order = steps.map(at);
  assert(order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1])), `plan in order: ${c.join('\n')}`);
  assert(!c.some((x) => /npm run package|--user-data-dir|--install-extension/.test(x)), 'no package and no VS Code');
  const vsix = spawnSync(process.execPath, [script, path.join(os.tmpdir(), 'x.vsix'), '--web', '--dry-run'], { encoding: 'utf8', windowsHide: true });
  assert.notStrictEqual(vsix.status, 0);

  // ---- the static server ----
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-review-web-'));
  try {
    const site = path.join(scratch, 'site');
    writeSite(site);
    fs.writeFileSync(path.join(scratch, 'secret.txt'), 'outside');
    let linked = false;
    try { fs.symlinkSync(path.join(scratch, 'secret.txt'), path.join(site, 'link.txt'), 'file'); linked = true; } catch {}
    const server = createSiteServer(site, { loopbackOnly: true, headers: { 'Cache-Control': 'no-store' } });
    const port = await bindSafePort(server);
    try {
      const index = await request(port);
      assert.strictEqual(index.status, 200);
      assert.strictEqual(index.headers['content-type'], 'text/html; charset=utf-8');
      assert.strictEqual(index.headers['cross-origin-opener-policy'], 'same-origin', '_headers applies');
      assert.strictEqual(index.headers['cross-origin-embedder-policy'], 'require-corp');
      assert.strictEqual(index.headers['x-content-type-options'], 'nosniff');
      assert.strictEqual(index.headers['cache-control'], 'no-store');
      const wasm = await request(port, { urlPath: '/media/libav-vpe/x.wasm' });
      assert.deepStrictEqual([wasm.status, wasm.headers['content-type'], [...wasm.body.subarray(0, 4)]], [200, 'application/wasm', [0, 0x61, 0x73, 0x6d]]);
      assert.strictEqual((await request(port, { urlPath: '/main.js' })).headers['content-type'], 'text/javascript; charset=utf-8');
      for (const [urlPath, body] of [['/page', 'page'], ['/page/', 'page/'], ['/folder/', 'folder/']]) {
        const r = await request(port, { urlPath });
        assert.deepStrictEqual([r.status, r.headers['content-type'], r.body.toString()], [200, 'text/html; charset=utf-8', body], urlPath);
      }
      assert.strictEqual((await request(port, { urlPath: '/folder' })).status, 404, 'a redirect on the real host, never the page itself');
      const head = await request(port, { method: 'HEAD', urlPath: '/main.js' });
      assert.deepStrictEqual([head.status, head.body.length, head.headers['content-length']], [200, 0, '8']);
      for (const urlPath of ['/..%2Fsecret.txt', '/media/..%2F..%2F..%2Fsecret.txt', '/%2e%2e/secret.txt', '/_headers', '/none.js', '/a%00b', ...(linked ? ['/link.txt'] : [])]) {
        assert.strictEqual((await request(port, { urlPath })).status, 404, urlPath);
      }
      assert.strictEqual((await request(port, { urlPath: '/%E0%A4%A' })).status, 400, 'a malformed path');
      assert.strictEqual((await request(port, { method: 'POST' })).status, 405);
      assert.strictEqual((await request(port, { method: 'PUT', urlPath: '/main.js' })).status, 405);
      assert.strictEqual((await request(port, { host: `attacker.example:${port}` })).status, 403, 'another Host name');
      assert.strictEqual((await request(port, { host: `localhost:${port}` })).status, 200);
      assert.strictEqual((await request(port, { urlPath: '/_HEADERS' })).status, 404, 'case-insensitive filesystems');
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }

    // ---- a real worktree of HEAD, served until SIGINT, then removed ----
    // The npm build is skipped (the worktree add is real): the web build is a stand-in that records the build tree's commit.
    const buildNoDeps = (pkg, env, state) => runPackagePlan({ ...pkg, needCompile: false }, env, state);
    const stampSite = (buildDir, out) => writeSite(out, `<!doctype html><p>${git(buildDir, 'rev-parse', 'HEAD')}</p>`);
    let onReady;
    const ready = new Promise((resolve) => { onReady = resolve; });
    let info;
    const lines = [];
    const log = console.log;
    console.log = (...a) => lines.push(a.join(' '));
    let run;
    const handlers = process.listenerCount('SIGINT');
    try {
      run = webReview(parseArgs(['HEAD', '--web']), {
        build: buildNoDeps,
        buildSite: stampSite,
        onReady,
      });
      info = await Promise.race([ready, run]);
    } finally { console.log = log; }
    assert(info, `ready: ${lines.join('\n')}`);
    assert.strictEqual(info.sha, sha);
    assert.notStrictEqual(path.resolve(info.buildDir), path.resolve(root), 'built in its own worktree');
    const active = registration(info.buildDir);
    assert(lines.includes(`  ${info.url}`) && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(info.url), `URL printed: ${lines.join('\n')}`);
    assert(lines.some((l) => l.includes(`commit ${sha}`)), 'revision printed');
    const port2 = Number(new URL(info.url).port);
    const page = await request(port2);
    assert.strictEqual(page.status, 200);
    assert(page.body.toString().includes(`<p>${sha}</p>`), `the served site is the selected revision's: ${page.body}`);
    process.emit('SIGINT');
    await run;
    assert(!fs.existsSync(info.work), 'work folder removed after Ctrl+C');
    assert(!fs.existsSync(active), 'build worktree removed after Ctrl+C');
    assert.strictEqual(process.listenerCount('SIGINT'), handlers, 'no signal handler left');
    assert.strictEqual((await request(port2)).error, 'ECONNREFUSED', 'the server is closed');

    // ---- a failing web build: nothing is served, everything is removed ----
    let made = null;
    console.log = () => {};
    try {
      await assert.rejects(webReview(parseArgs(['HEAD', '--web']), {
        build: (pkg, env, state) => {
          buildNoDeps(pkg, env, state);
          made = { work: path.dirname(pkg.src), admin: registration(pkg.src) };
        },
        buildSite: () => { throw new Error('web build broke'); },
        onReady: () => assert.fail('served after a failed build'),
      }), /web build broke/);
    } finally { console.log = log; }
    assert(made && !fs.existsSync(made.admin) && !fs.existsSync(made.work), 'removed after a failed build');
    const terms = process.listenerCount('SIGTERM');
    await assert.rejects(webReview(parseArgs(['HEAD', '--web']), {
      build: () => {},
      buildSite: (_, out) => fs.mkdirSync(out),
    }), /_headers/);
    assert.strictEqual(process.listenerCount('SIGINT'), handlers, 'SIGINT released on startup error');
    assert.strictEqual(process.listenerCount('SIGTERM'), terms, 'SIGTERM released on startup error');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  finish('review_web_test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
