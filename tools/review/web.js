'use strict';
// --web: the review's build of the target (the same temp worktree, linked deps and npm run build), then that
// revision's own tools/build-web.js into the work folder, served on 127.0.0.1 until Ctrl+C; then everything is removed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { packagePlan, printPackagePlan, runPackagePlan, removeBuildTree } = require('./launch');
const { fail, q, say, cmd, note, git, run, isFile, stamp, cleanEnv, makeWorkDir } = require('./shell');
const { TOOL_ROOT, findMain, resolveTarget } = require('./target');
const { createSiteServer } = require('../static-site');
const { bindSafePort } = require('../../test/twin/unsafe-ports');

const BUILD_WEB = 'tools/build-web.js';
const BUILD_SNIPPET = "const [root, out] = process.argv.slice(1); require(require('path').join(root, 'tools', 'build-web.js'))"
  + '.buildWeb(root, out).then((f) => console.log(`build-web: ${f.length} files`), '
  + '(e) => { console.error(`build-web: ${e && e.message || e}`); process.exitCode = 1; })';

/** The target revision's own web build, into `site` (never into the build tree's apps/web/dist). */
function buildSite(buildDir, site, env) {
  const r = run(process.execPath, ['-e', BUILD_SNIPPET, buildDir, site], { cwd: buildDir, stdio: 'inherit', env });
  if (r.status !== 0 || !isFile(path.join(site, 'index.html'))) fail(`${BUILD_WEB} failed in ${buildDir}`);
}

function waitForSignal() {
  return new Promise((resolve) => {
    const stop = () => { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); resolve(); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  });
}

/**
 * `io` is for tests: `stop` replaces waiting for Ctrl+C, `onReady` gets the URL once it answers, `build` replaces
 * the npm build and `buildSite` the web build.
 * @param {Record<string, any>} o parsed flags
 * @param {{ stop?: Promise<unknown>, onReady?: (info: { url: string, work: string, site: string, sha: string, buildDir: string }) => void,
 *   build?: (pkg: any, env: NodeJS.ProcessEnv, state: any) => void, buildSite?: typeof buildSite }} [io]
 */
async function webReview(o, io = {}) {
  const main = findMain(TOOL_ROOT);
  const target = resolveTarget(o, main);
  if (target.isVsix) fail('--web builds the player from a git ref, not from a .vsix');
  if (!target.hasBuild) fail(`${target.describe} has no npm build script; it predates the web player`);
  const hasWeb = target.buildDir
    ? isFile(path.join(target.buildDir, BUILD_WEB)) : git(main, 'cat-file', '-e', `${target.sha}:${BUILD_WEB}`).ok;
  if (!hasWeb) fail(`${target.describe} has no ${BUILD_WEB}; it predates the web player`);
  const work = o.dryRun ? path.join(os.tmpdir(), `vpe-review-${stamp()}-XXXXXX`) : makeWorkDir();
  const pkg = { ...packagePlan(o, target, { main, toolRoot: TOOL_ROOT, work }), needPackage: false, needCompile: true };
  const site = path.join(work, 'site');
  say();
  say(`Review launcher: web player${o.dryRun ? ' (DRY RUN: nothing is created or served)' : ''}`);
  say(`  target       : ${target.describe}`);
  say(`  commit       : ${target.sha}`);
  say(`  version      : ${target.version} (package.json)`);
  say(`  build        : ${pkg.buildDir}${pkg.needWorktree ? '  (temporary worktree)' : ''}`);
  say(`  site         : ${site}  (served on 127.0.0.1 only)`);
  say();
  const buildCmd = `(cd ${q(pkg.buildDir)}) node -e "<${BUILD_WEB} buildWeb>" ${q(pkg.buildDir)} ${q(site)}`;
  if (o.dryRun) {
    say('Plan:');
    printPackagePlan(pkg);
    cmd(buildCmd);
    cmd(`serve ${q(site)} at http://127.0.0.1:<free port>/  (until Ctrl+C)`);
    if (!o.keep) {
      if (pkg.needWorktree) cmd(`git -C ${q(main)} worktree remove --force ${q(pkg.src)}`);
      cmd(`remove ${q(work)}  (after Ctrl+C)`);
    }
    return;
  }

  const state = { madeWorktree: false, linked: [] };
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (o.keep) { say(`Kept: ${work}`); return; }
    removeBuildTree(pkg, state);
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 2000 }); } catch {}
    if (fs.existsSync(work)) note(`could not fully remove ${work}`); else say(`Cleaned up ${work}`);
  };
  // A signal during the build cannot wait for the synchronous build to return: clean up and leave at once.
  const onBuildSignal = () => { cleanup(); process.exit(130); };
  process.on('SIGINT', onBuildSignal); process.on('SIGTERM', onBuildSignal);
  let server = null;
  try {
    const env = cleanEnv();
    (io.build || runPackagePlan)(pkg, env, state);
    cmd(buildCmd);
    (io.buildSite || buildSite)(pkg.buildDir, site, env);
    process.removeListener('SIGINT', onBuildSignal); process.removeListener('SIGTERM', onBuildSignal);
    const stop = io.stop || waitForSignal();
    server = createSiteServer(site, { loopbackOnly: true, headers: { 'Cache-Control': 'no-store' } });
    const port = await bindSafePort(server);
    const failed = new Promise((_, reject) => server.once('error', reject));
    const url = `http://127.0.0.1:${port}/`;
    say();
    say(`Web player for ${target.describe} (commit ${target.sha}):`);
    say(`  ${url}`);
    say('Open it in a browser. Ctrl+C stops the server and deletes the build.');
    if (io.onReady) io.onReady({ url, work, site, sha: target.sha, buildDir: pkg.buildDir });
    await Promise.race([stop, failed]);
    say('Stopping the web player ...');
  } finally {
    process.removeListener('SIGINT', onBuildSignal); process.removeListener('SIGTERM', onBuildSignal);
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    }
    cleanup();
  }
}

module.exports = { webReview, buildSite };
