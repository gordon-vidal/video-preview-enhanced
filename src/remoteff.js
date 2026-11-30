'use strict';
// Unpack only ffmpeg/ffprobe by exact member name; extracted files must be plain files inside the build folder.

const fs = require('fs');
const path = require('path');
const os = require('os');
const setup = require('./setup');
const hardware = require('./hardware');
const { run } = require('./ffmpeg');

const OFFER_KEY = 'videoPreviewEnhanced.remoteFfmpegOffer';
const MANAGED_KEY = 'videoPreviewEnhanced.managedFfmpeg';
const ARCHES = { x64: 'x64', arm64: 'arm64' };

function supported(platform = process.platform, arch = process.arch) {
  return platform === 'linux' && !!ARCHES[arch];
}

// globalState is shared by the local and every remote extension host (kept on the client): key remote entries by host.
function remoteKey(remoteName, hostname = os.hostname()) {
  return `${remoteName || 'local'}:${hostname}`;
}

function managedKey(remoteName, hostname) {
  return remoteName ? `${MANAGED_KEY}@${remoteKey(remoteName, hostname)}` : MANAGED_KEY;
}

function shouldOffer(ctx) {
  if (!ctx.remote || ctx.remote === 'wsl' || !ctx.trusted || !ctx.streamOn || ctx.builtinOnly) return false;
  if (ctx.toolsInstalled || ctx.pending || !supported(ctx.platform, ctx.arch)) return false;
  if (ctx.askedThisSession && ctx.askedThisSession.has(ctx.key)) return false;
  const s = ctx.state && ctx.state[ctx.key];
  return !(s && s.never);
}

const OFFER_DOWNLOAD = 'Download ffmpeg';
const OFFER_LATER = 'Not now';
const OFFER_NEVER = "Don't Show Again";

function offerText({ host, mb }) {
  return `Video Preview works best in this remote window with ffmpeg on ${host}: Live transcode streams 4K, HDR, HEVC, AV1 ` +
    `and ProRes as light H.264, using its GPU when available. Download portable ffmpeg (~${mb} MB, no admin) into the extension's folder on ${host}?`;
}

function afterOffer(state, key, answer, now = Date.now()) {
  const next = { ...(state || {}) };
  next[key] = { at: now, answer: answer === OFFER_DOWNLOAD ? 'download' : answer === OFFER_NEVER ? 'never' : 'later', never: answer === OFFER_NEVER };
  const keys = Object.keys(next).sort((a, b) => (next[b].at || 0) - (next[a].at || 0));
  for (const k of keys.slice(20)) delete next[k];
  return next;
}

function tarCmd() {
  // Windows (tests only): the system bsdtar; Git's GNU tar reads "C:" as a remote host.
  return process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
}

function safeMember(name) {
  if (!name || name.length > 1024 || /[\0-\x1f\\*?[\]]/.test(name)) return false;
  if (name.startsWith('/') || /^[a-z]:/i.test(name)) return false;
  return !name.split('/').some((p) => p === '..');
}

function pickMember(names, base) {
  return names.filter((n) => !n.endsWith('/') && path.posix.basename(n) === base)
    .sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length)[0] || null;
}

async function extractTools(archive, dir, signal, opts = {}) {
  const runFn = opts.run || run;
  const want = opts.names || ['ffmpeg', 'ffprobe'];
  const tar = opts.tar || tarCmd();
  const list = await runFn(tar, ['-tf', archive], 10 * 60 * 1000, signal);
  if (list.code !== 0) throw new Error(`could not read ${path.basename(archive)}: ${(list.stderr || '').trim() || `exit ${list.code}`}${/xz/i.test(list.stderr || '') ? ' (is xz installed on this host?)' : ''}`);
  const names = (list.stdout || '').split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean);
  const members = want.map((b) => pickMember(names, b));
  members.forEach((m, i) => { if (!m) throw new Error(`the archive did not contain ${want[i]}`); });
  for (const m of members) if (!safeMember(m)) throw new Error(`unsafe path in the archive: ${JSON.stringify(m.slice(0, 200))}`);
  const x = await runFn(tar, ['-xf', archive, '-C', dir, '--no-same-owner', '--', ...members], 10 * 60 * 1000, signal);
  if (x.code !== 0) throw new Error(`could not unpack ${path.basename(archive)}: ${(x.stderr || '').trim() || `exit ${x.code}`}`);
  const realDir = await fs.promises.realpath(dir);
  const out = {};
  for (const [i, m] of members.entries()) {
    const p = path.join(dir, ...m.split('/'));
    let st;
    try { st = await fs.promises.lstat(p); } catch { throw new Error(`${want[i]} was not unpacked`); }
    if (!st.isFile()) throw new Error(`${m} in the archive is not a plain file`);
    const real = await fs.promises.realpath(p);
    if (!real.startsWith(realDir + path.sep)) throw new Error(`${m} would land outside the build folder`);
    out[want[i]] = p;
  }
  return out;
}

async function chooseRemoteBuild(arch = process.arch, opts = {}) {
  if (!ARCHES[arch]) throw new Error(`no ffmpeg download for Linux ${arch}`);
  // The NVIDIA driver picks the release line: an n9.0 build needs driver 610+ for NVENC.
  const detect = opts.detect || (process.platform === 'linux' ? hardware.detect : null);
  let hw = null;
  try { hw = detect ? await detect() : null; } catch { hw = null; }
  return setup.chooseBuild({
    os: 'linux', arch, gpus: (hw && hw.gpus) || [], vaapi: !!(hw && hw.vaapi), nvidiaDriver: (hw && hw.nvidiaDriver) || null,
  }, opts.base ? { base: opts.base } : {});
}

function installRemoteBuild(build, storageDir, onProgress, signal, opts = {}) {
  return setup.installBuild(build, storageDir, onProgress, signal, {
    extract: (archive, dir, sig) => extractTools(archive, dir, sig, opts),
  });
}

module.exports = {
  OFFER_KEY, MANAGED_KEY, OFFER_DOWNLOAD, OFFER_LATER, OFFER_NEVER,
  supported, remoteKey, managedKey, shouldOffer, offerText, afterOffer,
  safeMember, pickMember, extractTools, chooseRemoteBuild, installRemoteBuild,
};
