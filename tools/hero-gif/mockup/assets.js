'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const CACHE = path.join(__dirname, '..', '.cache');
const TOS_URL = 'https://download.blender.org/demo/movies/ToS/tears_of_steel_1080p.mov.zip';
const START = 268;
const STILL_W = 2000, STILL_H = 1280;

const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a], { stdio: 'inherit' });

function source() {
  const given = process.env.HERO_TOS;
  if (given) {
    if (!fs.existsSync(given)) throw new Error('HERO_TOS does not exist: ' + given);
    return given;
  }
  const mov = path.join(CACHE, 'tears_of_steel_1080p.mov');
  if (fs.existsSync(mov)) return mov;
  const zip = mov + '.zip';
  console.log('Downloading Tears of Steel (1080p, about 540 MB) from download.blender.org ...');
  execFileSync('curl', ['-L', '--fail', '-o', zip, TOS_URL], { stdio: 'inherit' });
  if (process.platform === 'win32') execFileSync(path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', CACHE], { stdio: 'inherit' });
  else execFileSync('unzip', ['-o', zip, '-d', CACHE], { stdio: 'inherit' });
  fs.rmSync(zip, { force: true });
  return mov;
}

function sequences(src) {
  const dir = path.join(CACHE, 'seq');
  const jobs = {
    c0: ['-ss', START, '-t', 15.5, '-i', src, '-an', '-vf', 'scale=1152:480', '-q:v', 4],
    c1b: null,
    c2: ['-ss', START, '-t', 6, '-i', src, '-an', '-vf', 'scale=1152:480,eq=saturation=1.35:contrast=1.08,colorbalance=rs=0.10:bs=-0.10', '-q:v', 4],
    c3: ['-ss', START - 0.125, '-t', 6, '-i', src, '-an', '-vf', 'scale=1152:480,eq=gamma=0.85:saturation=0.7', '-q:v', 4],
  };
  for (const [c, args] of Object.entries(jobs)) {
    const out = path.join(dir, c);
    if (fs.existsSync(path.join(out, '0001.jpg'))) continue;
    fs.mkdirSync(out, { recursive: true });
    if (c === 'c1b') {
      const low = path.join(CACHE, 'low.mp4');
      ff('-ss', START, '-t', 6, '-i', src, '-an', '-vf', 'scale=1152:480', '-c:v', 'libx264', '-b:v', '150k', '-maxrate', '170k', '-bufsize', '170k', '-preset', 'veryfast', low);
      ff('-i', low, '-q:v', 4, path.join(out, '%04d.jpg'));
    } else {
      ff(...args.map(String), path.join(out, '%04d.jpg'));
    }
  }
  const seq = {};
  ['c0', 'c1b', 'c2', 'c3'].forEach((c, i) => { seq['clip-' + i] = [c, fs.readdirSync(path.join(dir, c)).length]; });
  return seq;
}

function realShots(src) {
  const dir = path.join(CACHE, 'real');
  fs.mkdirSync(dir, { recursive: true });
  const clip = path.join(dir, 'tears_of_steel.mp4');
  if (!fs.existsSync(clip)) ff('-ss', String(START - 9), '-t', '20', '-i', src, '-an', '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', clip);
  const shots = { scopes: { key: 'w', shift: false, waitMs: 2500 }, xray: { key: 'X', shift: true, waitMs: 4000 } };
  for (const [name, k] of Object.entries(shots)) {
    const jpg = path.join(dir, name + '.jpg');
    if (fs.existsSync(jpg)) continue;
    const png = path.join(dir, name + '.png');
    const args = [path.join(ROOT, 'test', 'vscode', 'screenshot.js'), png, clip, '--wait', '15',
      '--act', JSON.stringify({ action: 'seek', t: 6, waitMs: 1500 }),
      '--act', JSON.stringify({ action: 'key', key: k.key, ...(k.shift ? { shift: true } : {}), waitMs: k.waitMs })];
    if (process.env.HERO_CODE) args.push('--code', process.env.HERO_CODE);
    console.log('Screenshot of the real player in hidden VS Code:', name);
    execFileSync(process.execPath, args, { stdio: 'inherit', cwd: ROOT });
    ff('-i', png, '-vf', `scale=${STILL_W}:${STILL_H}`, '-q:v', '2', jpg);
  }
}

/** Builds (once) everything the mockup pages load, under tools/hero-gif/.cache. */
function ensureAssets({ real = true } = {}) {
  fs.mkdirSync(CACHE, { recursive: true });
  const needSrc = ['c0', 'c1b', 'c2', 'c3'].some((c) => !fs.existsSync(path.join(CACHE, 'seq', c, '0001.jpg'))) ||
    (real && !(fs.existsSync(path.join(CACHE, 'real', 'scopes.jpg')) && fs.existsSync(path.join(CACHE, 'real', 'xray.jpg'))));
  const src = needSrc ? source() : '';
  const seq = sequences(src);
  if (real) realShots(src);
  return { cache: CACHE, seq };
}

module.exports = { ensureAssets, CACHE, ROOT };
