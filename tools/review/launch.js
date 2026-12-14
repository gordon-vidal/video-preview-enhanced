'use strict';
// The review run: print the plan, build and install the target, fill the folder, launch VS Code, clean up.
// --package-only stops after the package: the same worktree, deps, build and VSIX, then checks the VSIX.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { LINKS, linkEnv } = require('./args');
const { defaultChecklist } = require('./checklist');
const { ensureWorktreeDeps, unlinkLinkedDirs } = require('./deps');
const { buildWorkspaceJson, gatherMedia, loadLocalConfig } = require('./media');
const {
  IS_WIN, fail, q, say, cmd, note, showLaunch, git, gitWithEnv, run, runCode, isFile, isDir, linkOrCopy, stamp, cleanEnv,
  makeWorkDir, hideFfmpeg, stopVsCode,
} = require('./shell');
const { TOOL_ROOT, VSIX_REQUIRED, findMain, inspectVsix, resolveTarget, resolveVsCode } = require('./target');

const BASE_SETTINGS = {
  'workbench.startupEditor': 'none',
  'workbench.welcomePage.walkthroughs.openOnInstall': false,
  'workbench.tips.enabled': false,
  'workbench.enableExperiments': false,
  'security.workspace.trust.enabled': false,
  'update.mode': 'none',
  'update.showReleaseNotes': false,
  'extensions.autoCheckUpdates': false,
  'extensions.autoUpdate': false,
  'extensions.ignoreRecommendations': true,
  'telemetry.telemetryLevel': 'off',
  'window.restoreWindows': 'none',
};

/** The temp worktree, its deps, the bundles and the VSIX: one plan for a review and for --package-only. */
function packagePlan(o, target, { main, toolRoot, work }) {
  const { isVsix, sha, short, wt, hasBuild } = target;
  let { vsix, buildDir } = target;
  const src = path.join(work, 'src');
  const needWorktree = !isVsix && !buildDir;
  if (needWorktree) buildDir = src;
  if (!isVsix) vsix = path.join(work, `vpe-${short}.vsix`);
  // `npm run package` is the one vsce call (package.json); test/host/review_test.js keeps it the only one.
  const packageArgs = ['run', 'package', '--', '--out', vsix];
  return {
    main, src, buildDir, vsix, needWorktree,
    needCompile: !isVsix && hasBuild,
    needPackage: !o.dev && !isVsix,
    donorRoots: [...new Set([wt, toolRoot, main].filter(Boolean).map((d) => path.normalize(d)))],
    worktreeArgs: ['worktree', 'add', '--detach', src, sha],
    wtCmd: `(GIT_LFS_SKIP_SMUDGE=1) git -C ${q(main)} worktree add --detach ${q(src)} ${sha}`,
    compileCmd: `(cd ${q(buildDir)}) npm run build`,
    packageArgs,
    packageCmd: `(cd ${q(buildDir)}) npm run package -- --out ${q(vsix)}`,
  };
}

function printPackagePlan(p) {
  if (p.needWorktree) cmd(p.wtCmd);
  if (p.needWorktree && p.needCompile) {
    cmd(`prepare deps in ${q(p.buildDir)} (link node_modules/ui if lockfile matches, else npm ci)`);
  }
  if (p.needCompile) cmd(p.compileCmd);
  if (p.needPackage) cmd(p.packageCmd);
}

/** Runs the plan; `state.madeWorktree` and `state.linked` tell the caller's cleanup what to undo. */
function runPackagePlan(p, env, state) {
  if (p.needWorktree) {
    cmd(p.wtCmd);
    // The package holds no LFS file (.gitattributes): skip downloading the test clips into a throwaway tree.
    state.madeWorktree = gitWithEnv({ ...env, GIT_LFS_SKIP_SMUDGE: '1' }, p.main, ...p.worktreeArgs).ok;
    if (!state.madeWorktree) fail('git worktree add failed');
  }
  if (p.needCompile) {
    ensureWorktreeDeps(p.buildDir, p.donorRoots, { dryRun: false, env, linked: state.linked });
    cmd(p.compileCmd);
    const c = run(IS_WIN ? 'npm.cmd' : 'npm', ['run', 'build'], { cwd: p.buildDir, stdio: 'inherit', env });
    if (c.status !== 0) fail(`npm run build failed in ${p.buildDir}`);
  }
  if (p.needPackage) {
    cmd(p.packageCmd);
    const b = run(IS_WIN ? 'npm.cmd' : 'npm', p.packageArgs, { cwd: p.buildDir, stdio: 'inherit', env });
    if (b.status !== 0 || !isFile(p.vsix)) {
      fail("vsce failed. 'npm run package' fetches it with npx on first use (needs network once; later runs use "
        + "the npm cache). Check 'npm run package -- --help', or build a .vsix yourself and pass its path.");
    }
  }
}

/** Undoes runPackagePlan: links first, so a junctioned donor node_modules is never deleted through the worktree. */
function removeBuildTree(p, state) {
  unlinkLinkedDirs(state.linked);
  if (state.madeWorktree) {
    git(p.main, 'worktree', 'remove', '--force', p.src); git(p.main, 'worktree', 'prune'); state.madeWorktree = false;
  }
}

/** --package-only: the review's build up to the VSIX, checked and deleted again; no VS Code is fetched or started. */
async function packageOnly(o) {
  const toolRoot = TOOL_ROOT;
  const main = findMain(toolRoot);
  const target = resolveTarget(o, main);
  if (target.isVsix) fail('--package-only builds a package from a git ref, not from a .vsix');
  const work = o.dryRun ? path.join(os.tmpdir(), `vpe-review-${stamp()}-XXXXXX`) : makeWorkDir();
  const p = packagePlan(o, target, { main, toolRoot, work });
  say();
  say(`Review package check (--package-only: no VS Code is fetched or launched)${o.dryRun ? ' (DRY RUN)' : ''}`);
  say(`  target       : ${target.describe}`);
  say(`  commit       : ${target.sha}`);
  say(`  version      : ${target.version} (package.json)`);
  say(`  work         : ${work}`);
  say();
  const inspectCmd = `inspect ${q(p.vsix)}  (${VSIX_REQUIRED.join(', ')}; version ${target.version})`;
  if (o.dryRun) {
    say('Plan:');
    printPackagePlan(p);
    cmd(inspectCmd);
    if (!o.keep) {
      if (p.needWorktree) cmd(`git -C ${q(main)} worktree remove --force ${q(p.src)}`);
      cmd(`remove ${q(work)}`);
    }
    return;
  }
  const t0 = Date.now();
  const state = { madeWorktree: false, linked: [] };
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (o.keep) { say(`Kept: ${work}`); return; }
    removeBuildTree(p, state);
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 2000 }); } catch {}
  };
  const onSignal = () => { cleanup(); process.exit(130); };
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
  let result;
  try {
    runPackagePlan(p, cleanEnv(), state);
    cmd(inspectCmd);
    result = inspectVsix(p.vsix, target.version);
  } finally {
    process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal);
    cleanup();
  }
  if (!result.ok) fail(`the package is broken: ${result.problems.join('; ')}`);
  if (!o.keep) {
    const leftWorktree = git(main, 'worktree', 'list', '--porcelain').raw.split(/\r?\n/)
      .some((l) => l.startsWith('worktree ') && path.normalize(l.slice(9)) === path.normalize(p.src));
    if (fs.existsSync(work) || leftWorktree) fail(`could not fully remove ${work}`);
    say(`Cleaned up ${work}`);
  }
  say(`package-only: OK  ${path.basename(p.vsix)}  version ${result.version}, ${result.files} files, `
    + `${(result.bytes / 1048576).toFixed(1)} MB, in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}

async function launch(o) {
  if (o.packageOnly) { await packageOnly(o); return; }
  const toolRoot = TOOL_ROOT;
  const main = findMain(toolRoot);
  const localCfg = loadLocalConfig(main, o);
  const allMedia = o.allMedia || localCfg.allMedia;
  const ffmpegPath = o.ffmpeg || (!o.noFfmpeg && !o.noFfmpegOnPath ? localCfg.ffmpeg : '');
  const target = resolveTarget(o, main);
  const { sha, version, describe } = target;

  let getCode = path.join(main, 'test', 'vscode', 'get_code.js');
  if (!isFile(getCode)) getCode = path.join(toolRoot, 'test', 'vscode', 'get_code.js');
  const vs = resolveVsCode(o, getCode);
  const media = gatherMedia(o, { toolRoot, main, localCfg, allMedia });
  const { items, missing, stressWhat, extraFolders, sidecarSrc, srt } = media;
  if (o.media && !isDir(o.media)) fail(`--media folder not found: ${o.media}`);
  if (ffmpegPath && !isFile(ffmpegPath)) fail(`--ffmpeg file not found: ${ffmpegPath}`);
  if (o.checklist && !isFile(o.checklist)) fail(`--checklist file not found: ${o.checklist}`);

  // Made only now that nothing can be refused any more.
  const work = o.dryRun ? path.join(os.tmpdir(), `vpe-review-${stamp()}-XXXXXX`) : makeWorkDir();
  const pkg = packagePlan(o, target, { main, toolRoot, work });
  const { vsix, buildDir } = pkg;
  const userData = path.join(work, 'user-data');
  const extDir = path.join(work, 'extensions');
  const videos = path.join(work, 'videos');
  const openFolder = o.media || videos;
  const workspaceFile = extraFolders.length ? path.join(work, 'review.code-workspace') : '';
  const openTarget = workspaceFile || openFolder;
  const reviewMd = path.join(openFolder, 'REVIEW.md');
  const extra = linkEnv(o.link);
  say();
  say(`Review launcher${o.dryRun ? ' (DRY RUN: nothing is created or launched)' : ''}`);
  say(`  target       : ${describe}`);
  say(`  commit       : ${sha}`);
  say(`  version      : ${version} (package.json)`);
  say(`  mode         : ${o.dev ? 'development host (--extensionDevelopmentPath, no package)' : 'installed VSIX'}`);
  say(`  VS Code      : ${vs.version}  [${vs.exe}]`);
  say(`  profile      : ${work}  (user-data, extensions)`);
  say(`  folder       : ${openFolder}${o.media ? '  (your own folder)' : ''}`);
  if (allMedia && !o.media) say('  test media   : all test/media/ clips');
  if (localCfg.path) say(`  local config : ${localCfg.path}`);
  if (extraFolders.length) say(`  extra folders: ${extraFolders.map((f) => `${f.name} (${f.path})`).join(', ')}`);
  if (o.link !== 'off') say(`  ssh link     : ${LINKS[o.link]}  [${o.link}]`);
  if (o.transcode) say(`  transcode    : ${o.transcode}  (seeded in settings.json)`);
  if (ffmpegPath) say(`  ffmpeg       : ${path.resolve(ffmpegPath)}  (videoPreviewEnhanced.ffmpegPath)`);
  if (o.firstRun) say('  first run    : the setup guide opens on start, as after a fresh install');
  say('  player UI    : Svelte 5 (ui/)');
  if (missing.length) {
    say(`  missing media: ${missing.join(', ')}  (made by test/media/make_media.js, test/tracks/make_media.js)`);
  }
  say();

  const settings = { ...BASE_SETTINGS };
  if (o.transcode) settings['videoPreviewEnhanced.transcode'] = o.transcode;
  if (ffmpegPath) settings['videoPreviewEnhanced.ffmpegPath'] = path.resolve(ffmpegPath);
  // The extension opens its setup guide on the first start only with VS Code's default here.
  if (o.firstRun) settings['workbench.welcomePage.walkthroughs.openOnInstall'] = true;
  const settingsFile = path.join(userData, 'User', 'settings.json');
  const installArgs = ['--extensions-dir', extDir, '--user-data-dir', userData, '--install-extension', vsix];
  const installCmd = `${q(vs.cli)} ${installArgs.map((a, i) => (i % 2 ? q(a) : a)).join(' ')}`;
  const launchArgs = ['--user-data-dir', userData, '--extensions-dir', extDir, '--new-window', '--skip-release-notes',
    '--skip-welcome', '--disable-workspace-trust'];
  if (o.dev) launchArgs.push(`--extensionDevelopmentPath=${buildDir}`);
  if (vs.wait && !o.noWait) launchArgs.push('--wait');
  launchArgs.push(openTarget, reviewMd);
  const launchCmd = `${q(vs.exe)} ${showLaunch(launchArgs)}`;
  const envLines = Object.entries({ ...extra, ...(o.noFfmpeg ? { VPE_FFMPEG_SEARCH: 'off' } : {}) })
    .map(([k, v]) => `ENV: ${k}=${v}`);

  if (o.dryRun) {
    say('Plan:');
    const env = cleanEnv();
    if (o.noFfmpeg || o.noFfmpegOnPath) hideFfmpeg(o, env, work, true);
    if (vs.fetch) cmd(`node ${q(getCode)} ${vs.version}`);
    printPackagePlan(pkg);
    cmd(`write ${q(settingsFile)}  (no welcome page, no trust prompt, no updates, telemetry off${
      o.transcode ? `, transcode ${o.transcode}` : ''}${ffmpegPath ? `, ffmpegPath ${path.resolve(ffmpegPath)}` : ''})`);
    if (!o.dev) cmd(installCmd);
    if (!o.media) {
      for (const i of items) cmd(`hardlink-or-copy ${q(i[1])} -> ${q(path.join(videos, i[0], i[2]))}`);
      if (sidecarSrc && srt) {
        cmd(`sidecar pair: ${q(path.join(videos, 'subtitles', 'long_20s.mp4'))} + long_20s.en.srt (from ${q(srt)})`);
      }
    }
    if (workspaceFile) cmd(`write ${q(workspaceFile)}  (${extraFolders.length + 1} workspace folders)`);
    cmd(o.checklist ? `copy ${q(o.checklist)} -> ${q(reviewMd)}` : `write default ${q(reviewMd)}`);
    for (const l of envLines) say(l);
    cmd(launchCmd);
    if (!o.keep) {
      if (pkg.needWorktree) cmd(`git -C ${q(main)} worktree remove --force ${q(pkg.src)}`);
      cmd(`remove ${q(work)}  (after the window closes)`);
    }
    return;
  }

  let keep = o.keep;
  const state = { madeWorktree: false, linked: [] };
  const cleanup = () => {
    if (keep) { say(`Kept: ${work}`); return; }
    removeBuildTree(pkg, state);
    try {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 2000 });
    } catch {}
    if (fs.existsSync(work)) note(`could not fully remove ${work}`); else say(`Cleaned up ${work}`);
    keep = true; // once
  };
  // Ctrl+C: from the first signal on, this path alone cleans up, and only once VS Code is confirmed gone.
  let child = null, exited = Promise.resolve(), shutdown = null;
  const onSignal = () => {
    shutdown = shutdown || (async () => {
      if (await stopVsCode(child, exited)) cleanup();
      else {
        keep = true; // the profile and the worktree may still be in use
        note(`could not confirm that VS Code has exited; ${work} (profile, worktree) is left in place. `
          + 'Remove it yourself once VS Code is closed.');
        cleanup();
      }
      process.exit(130);
    })();
  };
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
  try {
    const env = cleanEnv();
    if (o.noFfmpeg || o.noFfmpegOnPath) hideFfmpeg(o, env, work, false);
    Object.assign(env, extra);
    if (vs.fetch) {
      say(`Fetching VS Code ${vs.version} ...`);
      cmd(`node ${q(getCode)} ${vs.version}`);
      const f = spawnSync(process.execPath, [getCode, vs.version], { stdio: 'inherit', windowsHide: true });
      if (f.status !== 0 || !isFile(vs.exe)) fail(`could not fetch VS Code ${vs.version} (network? try --installed)`);
    }
    runPackagePlan(pkg, env, state);
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
    if (!o.dev) {
      cmd(installCmd);
      const r = runCode(vs.cli, installArgs, env);
      for (const l of `${r.stdout || ''}${r.stderr || ''}`.split(/\r?\n/).filter(Boolean)) say(`  ${l}`);
      if (r.status !== 0) fail('installing the VSIX failed');
    }
    if (!o.media) {
      for (const [group, from, name] of items) {
        fs.mkdirSync(path.join(videos, group), { recursive: true });
        linkOrCopy(from, path.join(videos, group, name));
      }
      if (sidecarSrc && srt) {
        const d = path.join(videos, 'subtitles');
        fs.mkdirSync(d, { recursive: true });
        linkOrCopy(sidecarSrc, path.join(d, 'long_20s.mp4')); fs.copyFileSync(srt, path.join(d, 'long_20s.en.srt'));
      }
    }
    if (workspaceFile) fs.writeFileSync(workspaceFile, buildWorkspaceJson(openFolder, extraFolders));
    if (o.checklist) fs.copyFileSync(o.checklist, reviewMd);
    else {
      const sidecar = Boolean(sidecarSrc && srt);
      fs.writeFileSync(reviewMd, defaultChecklist({
        o, describe, version, sha, vs, items, missing, sidecar, stressWhat, extraFolders,
      }));
    }
    say('Launching VS Code ...');
    for (const l of envLines) say(l);
    cmd(launchCmd);
    child = spawn(vs.exe, launchArgs, { env, stdio: 'ignore', detached: o.noWait || !IS_WIN });
    exited = new Promise((resolve) => child.once('exit', resolve));
    if (o.noWait) {
      child.unref(); keep = true; note(`--no-wait: leaving ${work} in place; delete it yourself.`);
    } else {
      await Promise.race([exited, new Promise((_, reject) => child.once('error', reject))]);
    }
  } finally {
    if (shutdown) await shutdown; // never returns: it exits the process
    process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal);
    cleanup();
  }
}

module.exports = { launch, packageOnly, packagePlan, printPackagePlan, runPackagePlan, removeBuildTree };
