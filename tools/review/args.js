'use strict';
// Command-line flags: parsing, the link presets and the merge with the interactive menu's pick.
const { fail } = require('./shell');

const LINKS = {
  off: 'Off (local)',
  'fast-ssh': 'Fast SSH (25 Mbps, 15ms)',
  'typical-ssh': 'Typical SSH (8 Mbps, 40ms)',
  'slow-ssh': 'Slow SSH (2.5 Mbps, 80ms)',
  'very-slow-ssh': 'Very slow SSH (1 Mbps, 150ms)',
  'flaky-ssh': 'Flaky SSH (4 Mbps, 120ms + drops)',
  remote: 'Remote-SSH (no throttle)',
};
const LINK_SPECS = { 'very-slow-ssh': 'mbps=1,rtt=150,jitter=30' };
const TRANSCODES = ['auto', 'always', 'off'];

const USAGE = `Review launcher: a fresh VS Code with a build of the extension and sample videos (docs/REVIEW.md)

Usage: node tools/review.js [target] [flags]      (no arguments in a terminal: interactive menu)
  target                a git ref of the main repo (branch, tag, commit; default main) or a .vsix file
  --dirty               build from the worktree that has the branch checked out, uncommitted changes included
  --web                 no VS Code: build the target's web player and serve it on http://127.0.0.1:<port>/ until
                        Ctrl+C, then delete the build (with --dirty, --keep, --dry-run only)
  --dev                 no packaging: --extensionDevelopmentPath (faster)
  --code <version>      another portable VS Code version instead of the pinned one (Windows)
  --installed           use the installed 'code' instead of the portable build (always, off Windows)
  --media <folder>      open this folder instead of the generated review folder
  --extra-media <path>  add a local folder (as a workspace root) or file (into local/) alongside the review clips; repeatable
  --all-media           include every video file in test/media/ (not just the curated varied set)
  --no-local            ignore review.local.json at the repo root (VPE_REVIEW_CONFIG overrides its path or 'off')
  --checklist <file.md> copy it into the folder as REVIEW.md and open it
  --link <preset>       simulate a Remote-SSH link: ${Object.keys(LINKS).join(' | ')}
  --transcode <mode>    seed the Live transcode setting: ${TRANSCODES.join(' | ')}
  --stress              generate missing stress clips (4K at 60-120 Mb/s, long GOPs, B-frames, ProRes, VFR, 10 min; ~10 GB,
                        into test/media/.stress/ by test/media/make_stress_media.js; already-generated clips are auto-included)
  --stress-quick        the same clips, shorter (~2.5 GB)
  --ffmpeg <exe>        seed videoPreviewEnhanced.ffmpegPath with this ffmpeg (ffprobe next to it): every review uses
                        it, no setup popup or download (for example a build whose NVENC matches your GPU driver)
  --no-ffmpeg-on-path   hide ffmpeg on PATH only
  --svelte-ui           accepted, does nothing: Svelte 5 is the only player UI
  --first-run           open the setup guide on start, as after a fresh install (needs a fresh profile: always here)
  --no-ffmpeg           no ffmpeg at all (PATH hidden and the lookup in the usual places off)
  --dry-run             print every command and path; create and launch nothing
  --package-only        the review's build up to the VSIX (temp worktree, linked deps, npm run build, npm run
                        package), check the VSIX's key files and version, delete it all; never fetches or launches VS Code
  --check               build the target (a branch checked out in a worktree) and verify its player bundle (vpe-ui.js); report 'player UI: Svelte 5'; never launches VS Code. With --dry-run: no build
  --no-wait             return once VS Code started; nothing is cleaned up
  --keep                keep the temp profile, worktree and folder
  --ui                  open the interactive menu       -h, --help   this text
PowerShell spellings (-Dev, -DryRun, -NoFfmpegOnPath ...) work too.`;

const SWITCHES = {
  dirty: 'dirty', dev: 'dev', installed: 'installed', dryrun: 'dryRun', nowait: 'noWait', keep: 'keep',
  noffmpeg: 'noFfmpeg', noffmpegonpath: 'noFfmpegOnPath', firstrun: 'firstRun', ui: 'ui', help: 'help', h: 'help',
  stress: 'stress', stressquick: 'stressQuick', allmedia: 'allMedia', nolocal: 'noLocal', svelteui: 'svelteUi', check: 'check',
  packageonly: 'packageOnly', web: 'web',
};
const VALUES = { code: 'code', media: 'media', checklist: 'checklist', link: 'link', transcode: 'transcode', ffmpeg: 'ffmpeg' };
const MULTI_VALUES = { extramedia: 'extraMedia' };
const WEB_CONFLICTS = {
  dev: '--dev', installed: '--installed', code: '--code', media: '--media', extraMedia: '--extra-media', allMedia: '--all-media',
  checklist: '--checklist', link: '--link', transcode: '--transcode', stress: '--stress', stressQuick: '--stress-quick',
  ffmpeg: '--ffmpeg', noFfmpeg: '--no-ffmpeg', noFfmpegOnPath: '--no-ffmpeg-on-path', firstRun: '--first-run',
  noWait: '--no-wait', packageOnly: '--package-only', check: '--check', ui: '--ui',
};

function parseArgs(argv) {
  const o = {
    target: 'main', dirty: false, dev: false, installed: false, code: '', media: '', checklist: '',
    link: 'off', transcode: '', dryRun: false, noWait: false, keep: false, noFfmpeg: false, noFfmpegOnPath: false, firstRun: false,
    ui: false, help: false, stress: false, stressQuick: false, ffmpeg: '', allMedia: false, noLocal: false, extraMedia: [],
    svelteUi: false, check: false, packageOnly: false, web: false,
  };
  let haveTarget = false;
  for (let i = 0; i < argv.length; i++) {
    const m = /^--?([A-Za-z][\w-]*)(?:[=:]([\s\S]*))?$/.exec(argv[i]);
    if (!m) {
      if (haveTarget) fail(`unexpected argument: ${argv[i]}`);
      o.target = argv[i]; haveTarget = true;
      continue;
    }
    const name = m[1].replace(/-/g, '').toLowerCase();
    if (SWITCHES[name]) {
      if (m[2] !== undefined) fail(`${argv[i]} takes no value`);
      o[SWITCHES[name]] = true;
    } else if (VALUES[name]) {
      const v = m[2] !== undefined ? m[2] : argv[++i];
      if (v === undefined) fail(`${argv[i - 1]} needs a value`);
      o[VALUES[name]] = v;
    } else if (MULTI_VALUES[name]) {
      const v = m[2] !== undefined ? m[2] : argv[++i];
      if (v === undefined) fail(`${argv[i - 1]} needs a value`);
      o[MULTI_VALUES[name]].push(v);
    } else fail(`unknown option: ${argv[i]} (see --help)`);
  }
  o.link = o.link.toLowerCase(); o.transcode = o.transcode.toLowerCase();
  if (!LINKS[o.link]) fail(`--link must be one of: ${Object.keys(LINKS).join(', ')}`);
  if (o.transcode && !TRANSCODES.includes(o.transcode)) fail(`--transcode must be one of: ${TRANSCODES.join(', ')}`);
  if (o.packageOnly && (o.dev || o.check)) fail('--package-only cannot be combined with --dev or --check');
  if (o.ffmpeg && (o.noFfmpeg || o.noFfmpegOnPath)) fail('--ffmpeg cannot be combined with --no-ffmpeg / --no-ffmpeg-on-path');
  if (o.web) {
    const extensionOnly = Object.entries(WEB_CONFLICTS).filter(([k]) => (k === 'link' ? o.link !== 'off' : k === 'extraMedia'
      ? o.extraMedia.length > 0 : Boolean(o[k]))).map(([, flag]) => flag);
    if (extensionOnly.length) fail(`--web cannot be combined with ${extensionOnly.join(', ')} (they set up VS Code)`);
  }
  return o;
}

function linkEnv(link) {
  if (link === 'off') return {};
  return link === 'remote'
    ? { VPE_SIMULATE_REMOTE: 'ssh-remote' }
    : { VPE_SIMULATE_LINK: LINK_SPECS[link] || link, VPE_SIMULATE_REMOTE: 'ssh-remote' };
}

const isVsixPath = (target) => /\.vsix$/i.test(target);

function mergeMenuArgs(original, picked) {
  const o = parseArgs(picked);
  for (const k of ['media', 'checklist', 'code', 'noWait', 'ffmpeg', 'noLocal']) o[k] = original[k];
  o.extraMedia = [...original.extraMedia];
  o.dryRun = o.dryRun || original.dryRun;
  return o;
}

module.exports = { LINKS, LINK_SPECS, TRANSCODES, USAGE, parseArgs, linkEnv, isVsixPath, mergeMenuArgs };
