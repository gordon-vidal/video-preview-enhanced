#!/usr/bin/env node
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';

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
  --legacy-ui           show the legacy player instead of the default Svelte 5 one (ui/, ADR 0010): VPE_UI=legacy
  --svelte-ui           accepted, does nothing: Svelte 5 is the default
  --first-run           open the setup guide on start, as after a fresh install (needs a fresh profile: always here)
  --no-ffmpeg           no ffmpeg at all (PATH hidden and the lookup in the usual places off)
  --dry-run             print every command and path; create and launch nothing
  --check               build the target (a branch checked out in a worktree) and verify its player bundle (vpe-ui.js); report 'player UI: Svelte 5' or 'Classic'; never launches VS Code. With --dry-run: no build
  --no-wait             return once VS Code started; nothing is cleaned up
  --keep                keep the temp profile, worktree and folder
  --ui                  open the interactive menu       -h, --help   this text
PowerShell spellings (-Dev, -DryRun, -NoFfmpegOnPath ...) work too.`;

class ReviewError extends Error {}
const fail = (message) => { throw new ReviewError(message); };

const SWITCHES = {
  dirty: 'dirty', dev: 'dev', installed: 'installed', dryrun: 'dryRun', nowait: 'noWait', keep: 'keep',
  noffmpeg: 'noFfmpeg', noffmpegonpath: 'noFfmpegOnPath', firstrun: 'firstRun', ui: 'ui', help: 'help', h: 'help',
  stress: 'stress', stressquick: 'stressQuick', allmedia: 'allMedia', nolocal: 'noLocal', svelteui: 'svelteUi', legacyui: 'legacyUi', check: 'check',
};
const VALUES = { code: 'code', media: 'media', checklist: 'checklist', link: 'link', transcode: 'transcode', ffmpeg: 'ffmpeg' };
const MULTI_VALUES = { extramedia: 'extraMedia' };

function parseArgs(argv) {
  const o = {
    target: 'main', dirty: false, dev: false, installed: false, code: '', media: '', checklist: '',
    link: 'off', transcode: '', dryRun: false, noWait: false, keep: false, noFfmpeg: false, noFfmpegOnPath: false, firstRun: false,
    ui: false, help: false, stress: false, stressQuick: false, ffmpeg: '', allMedia: false, noLocal: false, extraMedia: [],
    svelteUi: false, legacyUi: false, check: false,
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
  if (o.ffmpeg && (o.noFfmpeg || o.noFfmpegOnPath)) fail('--ffmpeg cannot be combined with --no-ffmpeg / --no-ffmpeg-on-path');
  return o;
}

function linkEnv(link) {
  if (link === 'off') return {};
  return link === 'remote'
    ? { VPE_SIMULATE_REMOTE: 'ssh-remote' }
    : { VPE_SIMULATE_LINK: LINK_SPECS[link] || link, VPE_SIMULATE_REMOTE: 'ssh-remote' };
}

const isVsixPath = (target) => /\.vsix$/i.test(target);

const UI_ROWS = [
  { id: 'target', label: 'Target' },
  { id: 'mode', label: 'Mode', options: ['Dev host (fast)', 'Installed VSIX'] },
  { id: 'dirty', label: 'Working copy', options: ['Committed', 'Dirty (uncommitted)'] },
  { id: 'code', label: 'VS Code', options: ['Pinned portable', 'Installed code'] },
  { id: 'link', label: 'SSH / Link sim', options: Object.values(LINKS) },
  { id: 'transcode', label: 'Live transcode', options: ['Auto (default)', 'Always', 'Off'] },
  { id: 'ffmpeg', label: 'FFmpeg', options: ['Normal', 'Hide on PATH', 'No ffmpeg at all'] },
  { id: 'firstRun', label: 'Setup guide', options: ['Closed', 'Open on start (first run)'] },
  { id: 'allMedia', label: 'Test media', options: ['Varied core', 'All test/media/'] },
  { id: 'stress', label: 'Stress clips', options: ['Auto (if present)', 'Quick (~2.5 GB, made once)', 'Full (~10 GB, made once)'] },
  { id: 'keep', label: 'Keep temp profile', options: ['No', 'Yes'] },
];
const LAUNCH_ROW = UI_ROWS.length;
const LINK_IDS = Object.keys(LINKS);

function createUiState({ branches = [], platform = process.platform, args = null } = {}) {
  const a = args;
  return {
    row: 0,
    edit: null,
    target: a ? a.target : 'main',
    targets: ['main', 'HEAD', ...branches.filter((b) => b !== 'main' && b !== 'HEAD')],
    v: {
      mode: a && !a.dev ? 1 : 0,
      dirty: a && a.dirty ? 1 : 0,
      code: (a && a.installed) || platform !== 'win32' ? 1 : 0,
      link: a ? LINK_IDS.indexOf(a.link) : 0,
      transcode: a && a.transcode ? TRANSCODES.indexOf(a.transcode) : 0,
      ffmpeg: a && a.noFfmpeg ? 2 : a && a.noFfmpegOnPath ? 1 : 0,
      firstRun: a && a.firstRun ? 1 : 0,
      allMedia: a && a.allMedia ? 1 : 0,
      stress: a && a.stress ? 2 : a && a.stressQuick ? 1 : 0,
      keep: a && a.keep ? 1 : 0,
    },
  };
}

function cycle(index, step, length) { return (index + step + length) % length; }

function applyKey(state, key) {
  const s = { ...state, v: { ...state.v } };
  const done = (action = null) => ({ state: s, action });

  if (key === 'ctrl-c') return done('quit');
  if (s.edit !== null) {
    if (key === 'enter') { if (s.edit.trim()) s.target = s.edit.trim(); s.edit = null; }
    else if (key === 'esc') s.edit = null;
    else if (key === 'backspace') s.edit = s.edit.slice(0, -1);
    else if (key.length === 1 && key >= ' ') s.edit += key;
    return done();
  }

  const change = (step) => {
    const row = UI_ROWS[s.row];
    if (!row) return;
    if (row.id === 'target') {
      const at = s.targets.indexOf(s.target);
      s.target = s.targets[cycle(at < 0 && step < 0 ? 0 : at, step, s.targets.length)];
    } else s.v[row.id] = cycle(s.v[row.id], step, row.options.length);
  };
  switch (key) {
    case 'up': s.row = cycle(s.row, -1, LAUNCH_ROW + 1); break;
    case 'down': s.row = cycle(s.row, 1, LAUNCH_ROW + 1); break;
    case 'left': change(-1); break;
    case 'right': case ' ': change(1); break;
    case 'e': case 'E': s.row = 0; s.edit = ''; break;
    case 'enter':
      if (s.row === LAUNCH_ROW) return done('launch');
      if (s.row === 0) s.edit = ''; else change(1);
      break;
    case 'd': case 'D': return done('dry');
    case 'q': case 'Q': case 'esc': case 'ctrl-c': return done('quit');
    default: break;
  }
  return done();
}

function stateToArgs(state) {
  const args = [state.target];
  const vsix = isVsixPath(state.target);
  if (!vsix && state.v.mode === 0) args.push('--dev');
  if (!vsix && state.v.dirty === 1) args.push('--dirty');
  if (state.v.code === 1) args.push('--installed');
  if (state.v.link > 0) args.push('--link', LINK_IDS[state.v.link]);
  if (state.v.transcode > 0) args.push('--transcode', TRANSCODES[state.v.transcode]);
  if (state.v.ffmpeg === 1) args.push('--no-ffmpeg-on-path');
  if (state.v.ffmpeg === 2) args.push('--no-ffmpeg');
  if (state.v.firstRun === 1) args.push('--first-run');
  if (state.v.allMedia === 1) args.push('--all-media');
  if (state.v.stress === 1) args.push('--stress-quick');
  if (state.v.stress === 2) args.push('--stress');
  if (state.v.keep === 1) args.push('--keep');
  return args;
}

const showArgs = (args) => args.map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(' ');

function renderUi(state) {
  const vsix = isVsixPath(state.target);
  const lines = [
    'Review launcher',
    'Up/Down move   Left/Right or Space change   Enter edit/launch   D dry-run   Q quit',
    '',
  ];
  UI_ROWS.forEach((row, i) => {
    let value;
    if (row.id === 'target') value = state.edit !== null ? `${state.edit}_` : state.target;
    else value = `< ${row.options[state.v[row.id]]} >`;
    if (vsix && (row.id === 'mode' || row.id === 'dirty')) value += '  (not used for a .vsix)';
    lines.push(`${state.row === i ? '>' : ' '} ${row.label.padEnd(18)}${value}`);
  });
  lines.push(`${state.row === LAUNCH_ROW ? '>' : ' '} [ Launch ]`, '');
  lines.push(state.edit !== null
    ? 'Type a git ref or the path of a .vsix.  Enter = ok   Esc = cancel'
    : 'On Target: Left/Right picks a branch, E or Enter types a ref or .vsix path.');
  lines.push(`Command: node tools/review.js ${showArgs(stateToArgs(state))}`);
  return lines.join('\n');
}

const KEYS = {
  '\x1b[A': 'up', '\x1b[B': 'down', '\x1b[C': 'right', '\x1b[D': 'left',
  '\x1bOA': 'up', '\x1bOB': 'down', '\x1bOC': 'right', '\x1bOD': 'left',
  '\r': 'enter', '\n': 'enter', '\x1b': 'esc', '\x7f': 'backspace', '\b': 'backspace', '\x03': 'ctrl-c',
};

function parseKeys(chunk) {
  const tokens = chunk.match(/\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Z]|\x1b|[\s\S]/gu) || [];
  return tokens.map((t) => KEYS[t] || ([...t].length === 1 ? t : 'unknown'));
}

function runUi(initial) {
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    let state = initial;
    const draw = () => stdout.write(`\x1b[2J\x1b[H${renderUi(state)}\n`);
    const finish = (value) => {
      stdin.removeListener('data', onData); stdin.setRawMode(false); stdin.pause();
      stdout.write('\n');
      resolve(value);
    };
    function onData(chunk) {
      for (const key of parseKeys(String(chunk))) {
        const r = applyKey(state, key);
        state = r.state;
        if (r.action === 'quit') return finish(null);
        if (r.action === 'launch') return finish(stateToArgs(state));
        if (r.action === 'dry') return finish([...stateToArgs(state), '--dry-run']);
      }
      draw();
      return undefined;
    }
    stdin.setEncoding('utf8'); stdin.setRawMode(true); stdin.resume(); stdin.on('data', onData);
    draw();
  });
}

const q = (s) => `"${s}"`;
const say = (s = '') => console.log(s);
const cmd = (s) => console.log(`CMD: ${s}`);
const note = (s) => console.log(`review: ${s}`);
const showLaunch = (args) => args.map((a) => {
  if (!a.startsWith('--')) return q(a);
  const eq = a.indexOf('=');
  return eq < 0 ? a : `${a.slice(0, eq + 1)}${q(a.slice(eq + 1))}`;
}).join(' ');

function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), raw: r.stdout || '' };
}

function run(file, args, opts = {}) {
  if (IS_WIN && /\.(cmd|bat)$/i.test(file)) {
    // cmd.exe expands %NAME% even inside quotes and there is no way to escape it on a command line.
    if ([file, ...args].some((a) => a.includes('%'))) {
      fail(`cannot pass '%' in an argument to ${file}: ${args.join(' ')}`);
    }
    const plain = (a) => /^[\w@.:=/\\-]+$/.test(a);
    const line = `"${[file, ...args].map((a) => (plain(a) ? a : q(a))).join(' ')}"`;
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line],
      { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, ...opts });
  }
  return spawnSync(file, args, { encoding: 'utf8', windowsHide: true, ...opts });
}

function parseCodeCmd(cli) {
  let text;
  try { text = fs.readFileSync(cli, 'utf8'); } catch { return null; }
  const m = /"%~dp0([^"]*Code\.exe)"\s+"%~dp0([^"]*cli\.js)"/i.exec(text);
  const dir = path.dirname(cli);
  return m ? { exe: path.resolve(dir, m[1]), script: path.resolve(dir, m[2]) } : null;
}

/** Not via cmd.exe on Windows: it would expand a %NAME% in a path argument. */
function runCode(cli, args, env) {
  const p = IS_WIN && /\.cmd$/i.test(cli) ? parseCodeCmd(cli) : null;
  if (p) {
    return spawnSync(p.exe, [p.script, ...args],
      { encoding: 'utf8', windowsHide: true, env: { ...env, ELECTRON_RUN_AS_NODE: '1' } });
  }
  return run(cli, args, { env });
}

function which(name) {
  for (const d of (process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    if (!d) continue;
    const p = path.join(d.replace(/^"|"$/g, ''), name);
    try {
      if (!fs.statSync(p).isFile()) continue;
      if (!IS_WIN) fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return '';
}

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

function hasBuildScript(dir) {
  const pkgPath = path.join(dir, 'package.json');
  if (!isFile(pkgPath)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return Boolean(pkg && pkg.scripts && pkg.scripts.build);
  } catch { return false; }
}

function sameLockfile(dirA, dirB) {
  const a = path.join(dirA, 'package-lock.json');
  const b = path.join(dirB, 'package-lock.json');
  if (!isFile(a) || !isFile(b)) return false;
  try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; }
}

function ensurePackageDeps(pkgDir, donorDirs, { dryRun = false, env = process.env, linked = [] } = {}) {
  const targetNm = path.join(pkgDir, 'node_modules');
  if (isDir(targetNm)) return { mode: 'present', path: targetNm };
  const resolvedPkg = path.resolve(pkgDir);
  const donor = donorDirs.find((d) => d && path.resolve(d) !== resolvedPkg
    && isDir(path.join(d, 'node_modules')) && sameLockfile(pkgDir, d));
  if (donor) {
    const donorNm = path.join(donor, 'node_modules');
    cmd(`link ${q(donorNm)} -> ${q(targetNm)}`);
    if (!dryRun) {
      fs.symlinkSync(donorNm, targetNm, IS_WIN ? 'junction' : 'dir');
      linked.push(targetNm);
    }
    return { mode: 'linked', path: targetNm, donor: donorNm };
  }
  cmd(`(cd ${q(pkgDir)}) npm ci --no-audit --no-fund`);
  if (!dryRun) {
    const r = run(IS_WIN ? 'npm.cmd' : 'npm', ['ci', '--no-audit', '--no-fund'], { cwd: pkgDir, stdio: 'inherit', env });
    if (r.status !== 0) fail(`npm ci failed in ${pkgDir}`);
  }
  return { mode: 'install', path: targetNm };
}

function ensureWorktreeDeps(buildDir, donorRoots, opts = {}) {
  const root = ensurePackageDeps(buildDir, donorRoots, opts);
  const uiDir = path.join(buildDir, 'ui');
  const ui = isFile(path.join(uiDir, 'package.json'))
    ? ensurePackageDeps(uiDir, donorRoots.map((r) => path.join(r, 'ui')), opts)
    : null;
  return { root, ui };
}

/** Unlink junctions/symlinks before removing a temp worktree so donor node_modules are never touched. */
function unlinkLinkedDirs(linked) {
  for (const p of [...linked].reverse()) {
    try {
      fs.unlinkSync(p);
    } catch (e) {
      if (e && (e.code === 'EPERM' || e.code === 'EISDIR')) {
        try { fs.rmdirSync(p); } catch {}
      }
    }
  }
  linked.length = 0;
}

function linkOrCopy(from, to) {
  try {
    fs.linkSync(from, to);
  } catch (e) {
    // EXDEV: symlink rather than copy multi-GB clips across volumes.
    if (e && e.code === 'EXDEV') {
      try { fs.symlinkSync(from, to, 'file'); return; } catch {}
    }
    fs.copyFileSync(from, to);
  }
}

function readVsixVersion(file) {
  const buf = fs.readFileSync(file);
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip file');
  let p = buf.readUInt32LE(end + 16);
  for (let n = buf.readUInt16LE(end + 10); n > 0; n--) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    if (buf.toString('utf8', p + 46, p + 46 + nameLen) === 'extension/package.json') {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      return JSON.parse((method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8')).version;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error('no extension/package.json');
}

function findMain(toolRoot) {
  const r = git(toolRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (!r.ok || !r.out) fail(`${toolRoot} is not a git checkout`);
  return path.dirname(path.normalize(r.out));
}

function worktreeOf(main, target) {
  let found = '', cur = {};
  for (const line of git(main, 'worktree', 'list', '--porcelain').raw.split(/\r?\n/).concat('')) {
    if (line === '') {
      if (cur.path && cur.branch && (cur.branch === `refs/heads/${target}` || cur.branch === target)) found = cur.path;
      cur = {};
    } else if (line.startsWith('worktree ')) cur.path = path.normalize(line.slice(9));
    else if (line.startsWith('branch ')) cur.branch = line.slice(7);
  }
  return found;
}

function resolveVsCode(o, getCode) {
  const r = { cli: '', exe: '', version: '', fetch: false, wait: false };
  if (o.installed || !IS_WIN) { // get_code.js only knows the Windows portable build
    const cli = which(IS_WIN ? 'code.cmd' : 'code');
    if (!cli) {
      if (o.dryRun && !o.installed) { // CI has no VS Code: still print the plan
        return { ...r, cli: 'code', exe: 'code', version: "(no portable build here, 'code' not on PATH)", wait: true };
      }
      fail(o.installed ? "--installed: 'code' is not on PATH"
        : "no portable VS Code build for this platform and 'code' is not on PATH");
    }
    if (!o.installed && o.code) note(`--code ${o.code}: no portable builds on this platform; using the installed code`);
    r.cli = cli;
    r.exe = IS_WIN ? path.join(path.dirname(path.dirname(cli)), 'Code.exe') : cli;
    if (IS_WIN && !isFile(r.exe)) fail(`Code.exe not found next to ${cli}`);
    r.wait = !IS_WIN; // the `code` script returns at once unless told to wait
    const v = runCode(cli, ['--version'], cleanEnv());
    r.version = `${(v.stdout || '').split(/\r?\n/)[0]} (installed)`;
    return r;
  }
  r.version = o.code;
  if (!r.version) {
    const m = /PINNED\s*=\s*'([^']+)'/.exec(fs.readFileSync(getCode, 'utf8'));
    if (!m) fail(`cannot read PINNED from ${getCode}`);
    r.version = m[1];
  }
  const dir = path.join(path.dirname(getCode), '.code', r.version);
  r.exe = path.join(dir, 'Code.exe'); r.cli = path.join(dir, 'bin', 'code.cmd');
  r.fetch = !isFile(r.exe);
  return r;
}

// [group, path under test/media, optional]: optional entries are git-ignored and included only when present.
const MEDIA_PLAN = [
  ['codecs', 'h264_aac_anim_1080p.mp4'], ['codecs', 'h264_8_2160p.mp4'], ['codecs', 'h264_10_1080p.mp4'],
  ['codecs', 'hevc_10_2160p.mp4'], ['codecs', 'hevc_8_1080p.mp4'],
  ['codecs', 'av1_10_1080p.mp4'], ['codecs', 'av1_10_2160p.mp4'],
  ['codecs', 'vp9_opus_anim_1080p.webm'], ['codecs', 'vp9_2160p.webm'],
  ['codecs', 'prores_proxy_1080p.mov'], ['codecs', 'dnxhr_lb_1080p.mov'], ['codecs', 'mpeg2_1080p.mpg'],
  ['codecs', 'cases/s_mjpeg.avi'], ['codecs', 'cases/s_xvid.avi'], ['codecs', 'cases/vp8_2s.webm'],
  ['hdr', 'hevc_10_pq_2160p.mp4'], ['hdr', 'hevc_10_hlg_2160p.mp4'], ['hdr', 'cases/hdr/h264_pq.mp4'],
  ['hdr', 'cases/hdr/dv5.mp4', true], ['hdr', 'cases/hdr/dv81.mp4', true], ['hdr', 'cases/hdr/dv84.mp4', true],
  ['containers', 'containers/h264_aac.avi'], ['containers', 'containers/h264_aac.flv'],
  ['containers', 'containers/h264_aac.m2ts'], ['containers', 'containers/h264_aac.mkv'],
  ['containers', 'containers/h264_aac.mov'], ['containers', 'containers/vp8_vorbis.webm'],
  ['containers', 'cases/fmt/dnxhr_pcm.mxf'], ['containers', 'cases/fmt/mpeg2_ac3.vob'],
  ['containers', 'cases/fmt/theora_vorbis.ogv'], ['containers', 'cases/fmt/wmv2_wma.wmv'],
  ['containers', 'cases/fmt/wmv2_wma.asf'],
  ['formats', 'cases/fmt/h264_444.mp4'], ['formats', 'cases/fmt/h264_high10.mp4'],
  ['formats', 'cases/fmt/h264_vfr.mkv'], ['formats', 'cases/fmt/mpeg2_interlaced.mpg'],
  ['formats', 'cases/fmt/odd_853x479.mkv'], ['formats', 'cases/fmt/h264_ac3_51.mkv'],
  ['formats', 'cases/fmt/h264_noaudio.mp4'], ['formats', 'cases/fmt/audio_only.mkv'],
  ['formats', 'cases/fmt/av1_opus.mkv'], ['formats', 'cases/fmt/hevc10_opus.mkv'],
  ['bitmap-subtitles', 'cases/bitmapsubs/bitmap_pgs.mkv'], ['bitmap-subtitles', 'cases/bitmapsubs/bitmap_dvd.mkv'],
  ['bitmap-subtitles', 'cases/bitmapsubs/bitmap_dvb.ts'], ['bitmap-subtitles', 'cases/bitmapsubs/bitmap_dvb.mts'],
  ['tracks-and-subtitles', 'cases/tracks_multi.mkv'],
  ['tracks-and-subtitles', 'tracks/tracks_vtt.webm', true], ['tracks-and-subtitles', 'tracks/tracks_lossless.mkv', true],
  ['tracks-and-subtitles', 'tracks/tracks_multi.mp4', true], ['tracks-and-subtitles', 'tracks/opengop_hevc.mkv', true],
  ['tracks-and-subtitles', 'tracks/opengop_h264.mkv', true],
  ['compare', 'cases/cmp/ref.mp4'], ['compare', 'cases/cmp/lowq.mp4'], ['compare', 'cases/cmp/offset3.mp4'],
  ['long-and-odd', 'cases/long_20s.mp4'], ['long-and-odd', 'cases/rotated.mp4'],
  ['long-and-odd', 'cases/h264_60fps.mkv'], ['long-and-odd', 'cases/vp9_60fps.mkv'],
  ['long-and-odd', 'cases/ntsc_2997.mkv'], ['long-and-odd', 'cases/truehd_51side.mkv'],
  ['long-and-odd', 'cases/flac_71_centre.mkv'], ['long-and-odd', 'cases/gapped_30fps.mkv'],
  ['long-and-odd', 'cases/start3600.mts'], ['long-and-odd', 'cases/audio_longer.mp4'],
  ['long-and-odd', 'cases/bars75_709.mp4'], ['long-and-odd', 'cases/damaged_h264.mkv'],
  ['long-and-odd', 'cases/trunc.mkv'], ['long-and-odd', 'cases/trunc_faststart.mp4'],
  ['long-and-odd', 'cases/step4k_hevc10.mp4'], ['long-and-odd', 'cases/multiview_h264.mp4', true],
];

const MEDIA_EXT_RE = /\.(mp4|mkv|mov|webm|avi|flv|m2ts|mts|ts|mpg|mpeg|mxf|vob|ogv|asf|wmv|m4v|3gp|ogg|flac|wav|mp3|aac|opus)$/i;
const DISABLED_CONFIG_RE = /^(off|0|false|none)$/i;

function expandLocalPath(raw, baseDir) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const trimmed = raw.trim();
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(baseDir, trimmed);
}

function loadLocalConfig(main, o, env = process.env) {
  const defaults = {
    path: '', extraFolders: [], extraFiles: [], ffmpeg: '',
    allMedia: false, includeStress: true, includeHeavy: true,
  };
  if (o.noLocal) return defaults;
  const envVal = (env.VPE_REVIEW_CONFIG || '').trim();
  if (envVal && DISABLED_CONFIG_RE.test(envVal)) return defaults;
  const cfgPath = envVal ? expandLocalPath(envVal, process.cwd()) : path.join(main, 'review.local.json');
  if (!isFile(cfgPath)) {
    if (envVal) fail(`VPE_REVIEW_CONFIG file not found: ${cfgPath}`);
    return defaults;
  }
  let raw;
  try { raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) {
    fail(`invalid JSON in ${cfgPath}: ${e.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`${cfgPath} must contain a JSON object`);
  const baseDir = path.dirname(cfgPath);
  const extraFolders = [];
  if (raw.extraFolders !== undefined) {
    if (!Array.isArray(raw.extraFolders)) fail(`${cfgPath}: extraFolders must be an array`);
    for (const entry of raw.extraFolders) {
      if (typeof entry === 'string') {
        const p = expandLocalPath(entry, baseDir);
        if (p) extraFolders.push({ name: path.basename(p) || p, path: p });
      } else if (entry && typeof entry === 'object' && typeof entry.path === 'string') {
        const p = expandLocalPath(entry.path, baseDir);
        if (p) extraFolders.push({ name: (entry.name && String(entry.name).trim()) || path.basename(p) || p, path: p });
      } else fail(`${cfgPath}: each extraFolders entry must be a path string or { name, path }`);
    }
  }
  const extraFiles = [];
  if (raw.extraFiles !== undefined) {
    if (!Array.isArray(raw.extraFiles)) fail(`${cfgPath}: extraFiles must be an array`);
    for (const entry of raw.extraFiles) {
      if (typeof entry !== 'string') fail(`${cfgPath}: each extraFiles entry must be a path string`);
      const p = expandLocalPath(entry, baseDir);
      if (p) extraFiles.push(p);
    }
  }
  const ffmpeg = typeof raw.ffmpeg === 'string' && raw.ffmpeg.trim() ? expandLocalPath(raw.ffmpeg, baseDir) : '';
  return {
    path: cfgPath,
    extraFolders,
    extraFiles,
    ffmpeg,
    allMedia: Boolean(raw.allMedia),
    includeStress: raw.includeStress !== false,
    includeHeavy: raw.includeHeavy !== false,
  };
}

function listMediaFilesInDir(dir) {
  if (!isDir(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && !d.name.startsWith('.') && MEDIA_EXT_RE.test(d.name))
    .map((d) => ({ name: d.name, file: path.join(dir, d.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function collectAllTestMedia(roots, seenPaths) {
  const seenRel = new Set();
  const out = [];
  const walk = (mediaRoot, relDir) => {
    const dir = relDir ? path.join(mediaRoot, relDir) : mediaRoot;
    if (!isDir(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const d of entries) {
      if (d.name.startsWith('.')) continue; // .stress and .heavy have their own groups; skip .making-*
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      if (d.isDirectory()) { walk(mediaRoot, rel); continue; }
      if (!d.isFile() || !MEDIA_EXT_RE.test(d.name) || seenRel.has(rel)) continue;
      seenRel.add(rel);
      const full = path.join(dir, d.name);
      if (seenPaths.has(path.normalize(full).toLowerCase())) continue;
      const group = relDir ? `all-media/${relDir}` : 'all-media/root';
      out.push([group, full, d.name]);
    }
  };
  for (const root of roots) walk(path.join(root, 'test', 'media'), '');
  return out;
}

function buildWorkspaceJson(openFolder, extraFolders) {
  const folders = [{ name: 'Review Clips', path: openFolder }, ...extraFolders.map((f) => ({ name: f.name, path: f.path }))];
  return `${JSON.stringify({ folders }, null, 2)}\n`;
}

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

const pad2 = (n) => String(n).padStart(2, '0');
function stamp(d = new Date()) {
  const date = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  return `${date}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

// Set by this launcher only: a value inherited from the parent shell must not leak into the run.
const OWN_ENV = ['ELECTRON_RUN_AS_NODE', 'VPE_SIMULATE_LINK', 'VPE_SIMULATE_REMOTE', 'VPE_FFMPEG_SEARCH'];

/** No VSCODE_* / ELECTRON_RUN_AS_NODE leaking in from a VS Code terminal. */
function cleanEnv(parent = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(parent)) {
    if (!/^VSCODE_/i.test(k) && !OWN_ENV.includes(k.toUpperCase())) env[k] = v;
  }
  return env;
}

/** mkdtemp: the stamp alone is not unique within the same second. */
function makeWorkDir(when = stamp()) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `vpe-review-${when}-`));
}

/** Off Windows ffmpeg sits in /usr/bin beside everything else, so that dir becomes a shim of symlinks to the rest. */
function hideFfmpeg(o, env, work, dryRun) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const dirs = (env[key] || '').split(path.delimiter).filter(Boolean);
  const hasFf = (d) => ['ffmpeg.exe', 'ffmpeg'].some((n) => isFile(path.join(d, n)));
  const dropped = dirs.filter(hasFf);
  say(dropped.length
    ? `  ffmpeg hidden: removed from PATH: ${dropped.join('; ')}` : '  ffmpeg hidden: none was on PATH');
  let n = 0;
  env[key] = dirs.map((d) => {
    if (!hasFf(d)) return d;
    if (IS_WIN) return null;
    const shim = path.join(work, 'path', String(n++));
    if (!dryRun) {
      fs.mkdirSync(shim, { recursive: true });
      for (const f of fs.readdirSync(d)) {
        if (f === 'ffmpeg' || f === 'ffprobe') continue;
        try { fs.symlinkSync(path.join(d, f), path.join(shim, f)); } catch {}
      }
    }
    return shim;
  }).filter(Boolean).join(path.delimiter);
  if (o.noFfmpeg) {
    say('  ffmpeg hidden: lookup in the usual install places off (VPE_FFMPEG_SEARCH=off)');
    env.VPE_FFMPEG_SEARCH = 'off';
  }
}

async function launch(o) {
  const toolRoot = path.resolve(__dirname, '..');
  const main = findMain(toolRoot);
  const localCfg = loadLocalConfig(main, o);
  const allMedia = o.allMedia || localCfg.allMedia;
  const ffmpegPath = o.ffmpeg || (!o.noFfmpeg && !o.noFfmpegOnPath ? localCfg.ffmpeg : '');
  const isVsix = isVsixPath(o.target);

  let vsix = '', buildDir = '', sha = '', short = '', version = '', describe = '', wt = '', hasBuild = false;
  if (isVsix) {
    if (!isFile(o.target)) fail(`no such .vsix: ${o.target}`);
    if (o.dev) fail('--dev needs source code (a git ref), not a .vsix');
    vsix = path.resolve(o.target);
    short = 'vsix'; sha = '(prebuilt package)'; describe = `package ${vsix}`;
    try { version = readVsixVersion(vsix); } catch { version = '(unknown)'; }
  } else {
    const rev = git(main, 'rev-parse', '--verify', '--quiet', `${o.target}^{commit}`);
    if (!rev.ok || !rev.out) fail(`'${o.target}' is neither a .vsix file nor a git ref in ${main}`);
    sha = rev.out;
    short = git(main, 'rev-parse', '--short=7', sha).out;
    describe = `${o.target} @ ${short}`;
    wt = worktreeOf(main, o.target);
    if (wt) {
      const dirtyCount = git(wt, 'status', '--porcelain').raw.split(/\r?\n/).filter(Boolean).length;
      if (o.dirty) {
        buildDir = wt; describe += ` (working copy of ${wt}, ${dirtyCount} uncommitted change(s))`;
      } else if (dirtyCount > 0) {
        note(`${wt} has ${dirtyCount} uncommitted change(s); building the COMMITTED state (${short}). `
          + 'Use --dirty to include them.');
      }
    } else if (o.dirty) note(`--dirty: no worktree has '${o.target}' checked out; using the committed state.`);
    if (buildDir) {
      sha = git(buildDir, 'rev-parse', 'HEAD').out;
      short = `${git(buildDir, 'rev-parse', '--short=7', 'HEAD').out}-dirty`;
      const pkg = JSON.parse(fs.readFileSync(path.join(buildDir, 'package.json'), 'utf8'));
      version = pkg.version;
      hasBuild = Boolean(pkg.scripts && pkg.scripts.build);
    } else {
      const pkg = JSON.parse(git(main, 'show', `${sha}:package.json`).raw);
      version = pkg.version;
      hasBuild = Boolean(pkg.scripts && pkg.scripts.build);
    }
  }

  let getCode = path.join(main, 'test', 'vscode', 'get_code.js');
  if (!isFile(getCode)) getCode = path.join(toolRoot, 'test', 'vscode', 'get_code.js');
  const vs = resolveVsCode(o, getCode);

  const findMedia = (rel) => {
    for (const root of [toolRoot, main]) {
      const p = path.join(root, 'test', 'media', ...rel.split('/'));
      if (fs.existsSync(p)) return p;
    }
    return '';
  };
  const items = [], missing = [];
  const seenPaths = new Set();
  const seenGroupNames = new Set();
  const addItem = (group, file, rawName) => {
    let name = rawName;
    let n = 2;
    while (seenGroupNames.has(`${group}\0${name.toLowerCase()}`)) {
      const ext = path.extname(rawName);
      name = `${path.basename(rawName, ext)}_${n++}${ext}`;
    }
    seenGroupNames.add(`${group}\0${name.toLowerCase()}`);
    seenPaths.add(path.normalize(file).toLowerCase());
    items.push([group, file, name]);
  };
  for (const [group, rel, optional] of MEDIA_PLAN) {
    const p = findMedia(rel);
    if (p) addItem(group, p, path.basename(rel));
    else if (!optional) missing.push(rel);
  }
  if (allMedia && !o.media) {
    for (const [group, file, name] of collectAllTestMedia([toolRoot, main], seenPaths)) addItem(group, file, name);
  }
  // Stress clips live in the main checkout (shared by every worktree).
  const stressWhat = {};
  const stressGen = [toolRoot, main].map((r) => path.join(r, 'test', 'media', 'make_stress_media.js')).find(isFile);
  const stressOut = path.join(main, 'test', 'media', '.stress');
  if ((o.stress || o.stressQuick) && o.media) note('--stress is ignored with --media (your own folder)');
  else if (o.stress || o.stressQuick) {
    const quick = !o.stress;
    if (!stressGen) fail('--stress: test/media/make_stress_media.js not found in this checkout');
    const genArgs = [stressGen, ...(quick ? ['--quick'] : []), '--out', stressOut];
    cmd(`node ${q(stressGen)}${quick ? ' --quick' : ''} --out ${q(stressOut)}`);
    if (!o.dryRun) {
      say('Making the stress clips that are missing (once; later runs reuse them) ...');
      const r = spawnSync(process.execPath, genArgs, { stdio: 'inherit', windowsHide: true });
      if (r.status !== 0) note('some stress clips could not be made (see above); the others are used');
    }
    for (const x of require(stressGen).list({ out: stressOut, quick })) {
      stressWhat[x.name] = x.what;
      if (o.dryRun || isFile(x.file)) addItem('stress', x.file, x.name); else missing.push(`stress/${x.name}`);
    }
  } else if (!o.media && localCfg.includeStress) {
    const stressDir = [
      path.join(main, 'test', 'media', '.stress', 'full'),
      path.join(main, 'test', 'media', '.stress', 'quick'),
      path.join(toolRoot, 'test', 'media', '.stress', 'full'),
      path.join(toolRoot, 'test', 'media', '.stress', 'quick'),
    ].find((d) => listMediaFilesInDir(d).length > 0);
    if (stressDir) {
      if (stressGen) {
        const quick = path.basename(stressDir) === 'quick';
        for (const x of require(stressGen).list({ out: path.dirname(stressDir), quick })) stressWhat[x.name] = x.what;
      }
      for (const f of listMediaFilesInDir(stressDir)) addItem('stress', f.file, f.name);
    }
  }
  if (!o.media && localCfg.includeHeavy) {
    const seenHeavy = new Set();
    for (const root of [main, toolRoot]) {
      for (const f of listMediaFilesInDir(path.join(root, 'test', 'media', '.heavy'))) {
        if (seenHeavy.has(f.name.toLowerCase())) continue;
        seenHeavy.add(f.name.toLowerCase());
        addItem('heavy', f.file, f.name);
      }
    }
  }
  const extraFolders = [];
  const seenExtraFolders = new Set();
  const addExtraFolder = (name, folderPath) => {
    const key = path.normalize(folderPath).toLowerCase();
    if (seenExtraFolders.has(key)) return;
    seenExtraFolders.add(key);
    extraFolders.push({ name, path: folderPath });
  };
  for (const f of localCfg.extraFolders) {
    if (isDir(f.path)) addExtraFolder(f.name, f.path);
    else note(`local config folder not found (skipped): ${f.path}`);
  }
  for (const p of localCfg.extraFiles) {
    if (isFile(p)) {
      if (!o.media) addItem('local', p, path.basename(p));
    } else note(`local config file not found (skipped): ${p}`);
  }
  for (const raw of o.extraMedia) {
    const p = expandLocalPath(raw, process.cwd());
    if (isDir(p)) addExtraFolder(path.basename(p) || p, p);
    else if (isFile(p)) {
      if (o.media) note(`--extra-media file is ignored with --media: ${raw}`);
      else addItem('local', p, path.basename(p));
    } else fail(`--extra-media path not found: ${raw}`);
  }
  const sidecarSrc = findMedia('cases/long_20s.mp4');
  const srt = [toolRoot, main].map((r) => path.join(r, 'test', 'subtitles', 'fixtures', 'overlap.srt'))
    .find(isFile) || '';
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
  const extra = { ...linkEnv(o.link), ...(o.legacyUi ? { VPE_UI: 'legacy' } : {}) };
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
  say(o.legacyUi ? '  player UI    : legacy (VPE_UI=legacy)' : '  player UI    : Svelte 5 (ui/, the default)');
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
  const buildArgs = ['--yes', '--prefer-offline', '@vscode/vsce', 'package', '-o', vsix];
  const buildCmd = `(cd ${q(buildDir)}) npx --yes --prefer-offline @vscode/vsce package -o ${q(vsix)}`;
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

/** True only once nothing of the process tree is left, so its profile can be deleted. */
async function stopVsCode(child, exited, timeoutMs = 10000) {
  if (!child) return true;
  const deadline = Date.now() + timeoutMs;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const gone = () => child.exitCode !== null || child.signalCode !== null;
  const groupAlive = () => {
    try { process.kill(-child.pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  };
  if (!gone()) {
    if (IS_WIN) {
      const rem = Math.max(100, deadline - Date.now());
      const r = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: rem });
      if (r.error || r.status !== 0) return false; // 128 ("not found") cannot confirm descendants exited
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') return false; }
    }
    await Promise.race([exited, sleep(Math.max(0, deadline - Date.now()))]);
    if (!gone()) return false;
  }
  while (!IS_WIN && groupAlive()) { // the child is its own process group leader (spawned detached)
    if (Date.now() >= deadline) return false;
    await sleep(50);
  }
  return true;
}

function defaultChecklist({
  o, describe, version, sha, vs, items, missing, sidecar, stressWhat = {}, extraFolders = [],
}) {
  let md = `# Review: ${describe}\n\nversion ${version}, commit ${sha}, VS Code ${vs.version}\n\n`;
  if (o.link !== 'off') {
    const vars = Object.entries(linkEnv(o.link)).map(([k, v]) => `${k}=${v}`).join(', ');
    md += `SSH link simulation: ${LINKS[o.link]} (${vars})\n\n`;
  }
  if (o.transcode) md += `Live transcode setting: ${o.transcode}\n\n`;
  if (extraFolders.length) {
    md += `## local folders\n${extraFolders.map((f) => `- ${f.name}: \`${f.path}\`\n`).join('')}\n`;
  }
  if (o.media) return `${md}Your own folder: ${o.media}\n`;
  md += 'This folder holds linked copies of test clips (deleted when the window closes). '
    + 'Open them and check they play:\n\n';
  for (const g of [...new Set(items.map((i) => i[0]))]) {
    const intro = g !== 'stress' ? '' : 'On a slow link (--link slow-ssh / very-slow-ssh): play, pause, jump away and '
      + 'back, step back and forward, scrub. The burned-in number is the frame (1-based) and its time: check it '
      + 'matches the bar.\n';
    const what = (name) => (stressWhat[name] ? `: ${stressWhat[name]}` : '');
    md += `## ${g}\n${intro}${items.filter((i) => i[0] === g).map((i) => `- [ ] ${i[2]}${what(i[2])}\n`).join('')}\n`;
  }
  if (sidecar) md += '## subtitles\n- [ ] long_20s.mp4 (with long_20s.en.srt next to it)\n\n';
  if (missing.length) md += `Not available here: ${missing.join(', ')}\n`;
  return md;
}

function mergeMenuArgs(original, picked) {
  const o = parseArgs(picked);
  for (const k of ['media', 'checklist', 'code', 'noWait', 'ffmpeg', 'noLocal']) o[k] = original[k];
  o.extraMedia = [...original.extraMedia];
  o.dryRun = o.dryRun || original.dryRun;
  return o;
}

/** --check: the build and the bundle the player would load, without a VS Code launch. */
function checkBuild(o, { main = findMain(path.resolve(__dirname, '..')), build = true } = {}) {
  if (isVsixPath(o.target)) fail('--check needs a git ref checked out in a worktree, not a .vsix');
  const dir = worktreeOf(main, o.target);
  if (!dir) fail(`--check: no worktree has '${o.target}' checked out (nothing is created); check it out first`);
  const lines = [`check: ${o.target} @ ${dir}`];
  if (build && !o.dryRun) {
    const r = spawnSync('npm run build', { cwd: dir, shell: true, stdio: 'inherit', windowsHide: true });
    if (r.status !== 0) fail(`npm run build failed in ${dir} (exit ${r.status})`);
  } else lines.push('check: build skipped (--dry-run)');
  const bundle = path.join(dir, 'media', 'dist', 'vpe-ui.js');
  const hasBundle = isFile(bundle);
  if (!o.legacyUi && !hasBundle) fail(`${bundle} is missing (npm --prefix ui ci; npm run build)`);
  lines.push(`player UI: ${o.legacyUi ? 'Classic' : 'Svelte 5'}${o.legacyUi ? '' : ' (media/dist/vpe-ui.js present)'}`);
  return { dir, ui: o.legacyUi ? 'classic' : 'svelte', hasBundle, lines };
}

async function cli(argv) {
  let o = parseArgs(argv);
  if (o.help) { say(USAGE); return; }
  if (o.check) { for (const l of checkBuild(o).lines) say(l); return; }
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
  readVsixVersion, LINKS, mergeMenuArgs, cleanEnv, makeWorkDir, stopVsCode, loadLocalConfig,
  collectAllTestMedia, buildWorkspaceJson, defaultChecklist, checkBuild,
  hasBuildScript, ensurePackageDeps, ensureWorktreeDeps, unlinkLinkedDirs,
};
