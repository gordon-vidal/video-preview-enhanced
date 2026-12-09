'use strict';
// The review run: print the plan, build and install the target, fill the folder, launch VS Code, clean up.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { LINKS, linkEnv } = require('./args');
const { defaultChecklist } = require('./checklist');
const { ensureWorktreeDeps, unlinkLinkedDirs } = require('./deps');
const { buildWorkspaceJson, gatherMedia, loadLocalConfig } = require('./media');
const {
  IS_WIN, fail, q, say, cmd, note, showLaunch, git, run, runCode, isFile, isDir, linkOrCopy, stamp, cleanEnv,
  makeWorkDir, hideFfmpeg, stopVsCode,
} = require('./shell');
const { TOOL_ROOT, findMain, resolveTarget, resolveVsCode } = require('./target');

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

async function launch(o) {
  const toolRoot = TOOL_ROOT;
  const main = findMain(toolRoot);
  const localCfg = loadLocalConfig(main, o);
  const allMedia = o.allMedia || localCfg.allMedia;
  const ffmpegPath = o.ffmpeg || (!o.noFfmpeg && !o.noFfmpegOnPath ? localCfg.ffmpeg : '');
  const target = resolveTarget(o, main);
  const { isVsix, sha, short, version, describe, wt, hasBuild } = target;
  let { vsix, buildDir } = target;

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
  const src = path.join(work, 'src');
  const userData = path.join(work, 'user-data');
  const extDir = path.join(work, 'extensions');
  const videos = path.join(work, 'videos');
  const openFolder = o.media || videos;
  const workspaceFile = extraFolders.length ? path.join(work, 'review.code-workspace') : '';
  const openTarget = workspaceFile || openFolder;
  const reviewMd = path.join(openFolder, 'REVIEW.md');
  const needWorktree = !isVsix && !buildDir;
  if (needWorktree) buildDir = src;
  if (!isVsix) vsix = path.join(work, `vpe-${short}.vsix`);

  const needCompile = !isVsix && hasBuild;
  const needBuild = !o.dev && !isVsix;
  const donorRoots = [...new Set([wt, toolRoot, main].filter(Boolean).map((d) => path.normalize(d)))];
  const compileCmd = `(cd ${q(buildDir)}) npm run build`;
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
  // --no-dependencies: node_modules may be a junction to a donor checkout, and npm then reports the linked
  // workspace tree as broken; the extension is one bundle with no runtime dependencies, so the walk adds nothing.
  const buildArgs = ['--yes', '--prefer-offline', '@vscode/vsce', 'package', '--no-dependencies', '-o', vsix];
  const buildCmd = `(cd ${q(buildDir)}) npx --yes --prefer-offline @vscode/vsce package --no-dependencies -o ${q(vsix)}`;
  const wtCmd = `git -C ${q(main)} worktree add --detach ${q(src)} ${sha}`;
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
    if (needWorktree) cmd(wtCmd);
    if (needWorktree && needCompile) {
      cmd(`prepare deps in ${q(buildDir)} (link node_modules/ui if lockfile matches, else npm ci)`);
    }
    if (needCompile) cmd(compileCmd);
    if (needBuild) cmd(buildCmd);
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
      if (needWorktree) cmd(`git -C ${q(main)} worktree remove --force ${q(src)}`);
      cmd(`remove ${q(work)}  (after the window closes)`);
    }
    return;
  }

  let madeWorktree = false, keep = o.keep;
  const linkedDirs = [];
  const cleanup = () => {
    if (keep) { say(`Kept: ${work}`); return; }
    unlinkLinkedDirs(linkedDirs);
    if (madeWorktree) {
      git(main, 'worktree', 'remove', '--force', src); git(main, 'worktree', 'prune'); madeWorktree = false;
    }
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
    if (needWorktree) {
      cmd(wtCmd);
      madeWorktree = git(main, 'worktree', 'add', '--detach', src, sha).ok;
      if (!madeWorktree) fail('git worktree add failed');
    }
    if (needCompile) {
      ensureWorktreeDeps(buildDir, donorRoots, { dryRun: false, env, linked: linkedDirs });
      cmd(compileCmd);
      const c = run(IS_WIN ? 'npm.cmd' : 'npm', ['run', 'build'], { cwd: buildDir, stdio: 'inherit', env });
      if (c.status !== 0) fail(`npm run build failed in ${buildDir}`);
    }
    if (needBuild) {
      cmd(buildCmd);
      const b = run(IS_WIN ? 'npx.cmd' : 'npx', buildArgs, { cwd: buildDir, stdio: 'inherit', env });
      if (b.status !== 0 || !isFile(vsix)) {
        fail("vsce failed. It is fetched with npx on first use (needs network once; later runs use the npm cache). "
          + "Check 'npx --yes @vscode/vsce --version', or build a .vsix yourself and pass its path.");
      }
    }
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

module.exports = { launch };
