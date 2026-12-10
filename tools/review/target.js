'use strict';
// What is reviewed and with which VS Code: the main checkout, the target's worktree, a .vsix, the --check build.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { isVsixPath } = require('./args');
const { IS_WIN, fail, note, git, runCode, which, isFile, cleanEnv } = require('./shell');

const TOOL_ROOT = path.resolve(__dirname, '..', '..');

function zipEntries(buf) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip file');
  const entries = [];
  let p = buf.readUInt32LE(end + 16);
  for (let n = buf.readUInt16LE(end + 10); n > 0; n--) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    entries.push({
      name: buf.toString('utf8', p + 46, p + 46 + nameLen), method: buf.readUInt16LE(p + 10),
      size: buf.readUInt32LE(p + 20), local: buf.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function zipRead(buf, e) {
  const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
  const data = buf.subarray(start, start + e.size);
  return e.method === 8 ? zlib.inflateRawSync(data) : data;
}

function readVsixVersion(file) {
  const buf = fs.readFileSync(file);
  const e = zipEntries(buf).find((x) => x.name === 'extension/package.json');
  if (!e) throw new Error('no extension/package.json');
  return JSON.parse(zipRead(buf, e).toString('utf8')).version;
}

const VSIX_REQUIRED = ['extension/package.json', 'extension/dist/extension.js', 'extension/media/dist/vpe-ui.js'];

/** --package-only: the entries a working extension cannot do without, and the version it was built from. */
function inspectVsix(file, expectedVersion) {
  const buf = fs.readFileSync(file);
  const entries = zipEntries(buf);
  const names = new Set(entries.map((e) => e.name));
  const problems = VSIX_REQUIRED.filter((n) => !names.has(n)).map((n) => `missing ${n}`);
  let version = '';
  if (names.has('extension/package.json')) {
    version = JSON.parse(zipRead(buf, entries.find((e) => e.name === 'extension/package.json')).toString('utf8')).version;
    if (version !== expectedVersion) problems.push(`extension/package.json version ${version}, expected ${expectedVersion}`);
  }
  return { ok: problems.length === 0, problems, version, files: entries.length, bytes: buf.length };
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

/** --check: the build and the bundle the player would load, without a VS Code launch. */
function checkBuild(o, { main = findMain(TOOL_ROOT), build = true } = {}) {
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
  if (!hasBundle) fail(`${bundle} is missing (npm --prefix ui ci; npm run build)`);
  lines.push('player UI: Svelte 5 (media/dist/vpe-ui.js present)');
  return { dir, ui: 'svelte', hasBundle, lines };
}

/** What a review runs: a .vsix, the committed ref, or the worktree that has it checked out (--dirty). */
function resolveTarget(o, main) {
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
  return { isVsix, vsix, buildDir, sha, short, version, describe, wt, hasBuild };
}

module.exports = { TOOL_ROOT, VSIX_REQUIRED, readVsixVersion, inspectVsix, findMain, resolveVsCode, resolveTarget, checkBuild };
