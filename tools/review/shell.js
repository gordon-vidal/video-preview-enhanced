'use strict';
// The launcher's shell: logging, git and process runs, files, the clean environment, VS Code shutdown.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';

class ReviewError extends Error {}
const fail = (message) => { throw new ReviewError(message); };

const q = (s) => `"${s}"`;
const say = (s = '') => console.log(s);
const cmd = (s) => console.log(`CMD: ${s}`);
const note = (s) => console.log(`review: ${s}`);
const showLaunch = (args) => args.map((a) => {
  if (!a.startsWith('--')) return q(a);
  const eq = a.indexOf('=');
  return eq < 0 ? a : `${a.slice(0, eq + 1)}${q(a.slice(eq + 1))}`;
}).join(' ');

function gitWithEnv(env, cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, env });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), raw: r.stdout || '' };
}
const git = (cwd, ...args) => gitWithEnv(process.env, cwd, ...args);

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

module.exports = {
  IS_WIN, ReviewError, fail, q, say, cmd, note, showLaunch, git, gitWithEnv, run, runCode, which, isFile, isDir, linkOrCopy,
  stamp, cleanEnv, makeWorkDir, hideFfmpeg, stopVsCode,
};
