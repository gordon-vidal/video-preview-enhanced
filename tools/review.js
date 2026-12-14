#!/usr/bin/env node
'use strict';
// Review launcher (docs/REVIEW.md): the CLI entry; its parts live in tools/review/.
const path = require('path');
const { USAGE, parseArgs, mergeMenuArgs, LINKS, LINK_SPECS, linkEnv } = require('./review/args');
const { defaultChecklist } = require('./review/checklist');
const { hasBuildScript, ensurePackageDeps, ensureWorktreeDeps, unlinkLinkedDirs } = require('./review/deps');
const { launch } = require('./review/launch');
const { MEDIA_PLAN, loadLocalConfig, collectAllTestMedia, buildWorkspaceJson } = require('./review/media');
const { createUiState, applyKey, renderUi, stateToArgs, parseKeys, runUi } = require('./review/menu');
const { ReviewError, fail, say, git, cleanEnv, makeWorkDir, stopVsCode } = require('./review/shell');
const { readVsixVersion, inspectVsix, findMain, checkBuild } = require('./review/target');
const { webReview } = require('./review/web');

async function cli(argv) {
  let o = parseArgs(argv);
  if (o.help) { say(USAGE); return; }
  if (o.check) { for (const l of checkBuild(o).lines) say(l); return; }
  if (o.web) { await webReview(o); return; }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (o.ui || (argv.length === 0 && interactive)) {
    if (!interactive) fail('--ui needs an interactive terminal');
    let branches = [];
    try {
      const main = findMain(path.resolve(__dirname, '..'));
      branches = git(main, 'for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads')
        .raw.split(/\r?\n/).filter(Boolean).slice(0, 30);
    } catch {}
    const picked = await runUi(createUiState({ branches, args: argv.length ? o : null }));
    if (!picked) return;
    o = mergeMenuArgs(o, picked);
  }
  await launch(o);
}

if (require.main === module) {
  cli(process.argv.slice(2)).then(() => process.exit(0), (e) => {
    console.error(`review: ERROR: ${e instanceof ReviewError ? e.message : e.stack || e}`);
    process.exit(1);
  });
}

module.exports = {
  LINK_SPECS, MEDIA_PLAN, parseArgs, linkEnv, createUiState, applyKey, renderUi, stateToArgs, parseKeys,
  readVsixVersion, inspectVsix, LINKS, mergeMenuArgs, cleanEnv, makeWorkDir, stopVsCode, loadLocalConfig,
  collectAllTestMedia, buildWorkspaceJson, defaultChecklist, checkBuild,
  hasBuildScript, ensurePackageDeps, ensureWorktreeDeps, unlinkLinkedDirs,
};
