'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const CACHE = path.join(__dirname, '..', '.cache');
const MEDIA = path.join(CACHE, 'media');
const TOS_URL = 'https://download.blender.org/demo/movies/ToS/tears_of_steel_1080p.mov.zip';
const START = 259;
const LENGTH = 25;

const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a.map(String)], { stdio: 'inherit' });

/** The official 1080p release (about 540 MB), from HERO_TOS or downloaded once into the git-ignored cache. */
function source() {
  const given = process.env.HERO_TOS;
  if (given) {
    if (!fs.existsSync(given)) throw new Error('HERO_TOS does not exist: ' + given);
    return given;
  }
  const mov = path.join(CACHE, 'tears_of_steel_1080p.mov');
  if (fs.existsSync(mov)) return mov;
  fs.mkdirSync(CACHE, { recursive: true });
  const zip = mov + '.zip';
  console.log('Downloading Tears of Steel (1080p, about 540 MB) from download.blender.org ...');
  execFileSync('curl', ['-L', '--fail', '-o', zip, TOS_URL], { stdio: 'inherit' });
  if (process.platform === 'win32') execFileSync(path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', CACHE], { stdio: 'inherit' });
  else execFileSync('unzip', ['-o', zip, '-d', CACHE], { stdio: 'inherit' });
  fs.rmSync(zip, { force: true });
  return mov;
}

const SRT = [
  '1', '00:00:01,000 --> 00:00:04,500', 'Subtitles on the picture:', 'SRT, WebVTT, ASS and embedded tracks', '',
  '2', '00:00:04,800 --> 00:00:10,000', 'Switch the track or the look', 'from the CC button', '',
].join('\n');

const sub = (...p) => path.join(MEDIA, ...p);
/**
 * Folders the real extension host opens. Every clip is the same 25 s excerpt (4:19-4:44) without its sound, regraded or
 * re-encoded where a variant is needed. Built once under tools/hero-gif/.cache.
 */
const JOBS = [
  ['tears-of-steel/tears_of_steel.mkv', (s, o) => ff('-ss', START, '-t', LENGTH, '-i', s, '-an', '-c:v', 'libx264', '-crf', 21, '-preset', 'slow', '-g', 24, '-pix_fmt', 'yuv420p', o)],
  ['tears-of-steel/tos_150k.mp4', (s, o) => ff('-ss', START, '-t', LENGTH, '-i', s, '-an', '-c:v', 'libx264', '-b:v', '150k', '-maxrate', '170k', '-bufsize', '170k', '-preset', 'veryfast', '-g', 48, '-pix_fmt', 'yuv420p', o)],
  ['tears-of-steel/tos_grade_b.mp4', (s, o) => ff('-ss', START, '-t', LENGTH, '-i', s, '-an', '-vf', 'eq=saturation=1.35:contrast=1.08,colorbalance=rs=0.10:bs=-0.10', '-c:v', 'libx264', '-crf', 22, '-preset', 'veryfast', '-g', 24, '-pix_fmt', 'yuv420p', o)],
  ['tears-of-steel/tos_take2.mkv', (s, o) => ff('-ss', START - 0.125, '-t', LENGTH, '-i', s, '-an', '-vf', 'eq=gamma=0.85:saturation=0.7', '-c:v', 'libx264', '-crf', 22, '-preset', 'veryfast', '-g', 24, '-pix_fmt', 'yuv420p', o)],
  ['dailies/tears_of_steel_4k.mov', (s, o) => ff('-ss', START, '-t', 14, '-i', s, '-an', '-vf', 'scale=3840:1600:flags=lanczos', '-c:v', 'libx265', '-crf', 24, '-preset', 'veryfast', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', o)],
  ['work/render.mp4', (s, o) => ff('-ss', START, '-t', LENGTH, '-i', s, '-an', '-c:v', 'libx264', '-crf', 21, '-preset', 'slow', '-g', 24, '-pix_fmt', 'yuv420p', '-movflags', '+faststart', o)],
  ['subtitled/tears_of_steel.mkv', (s, o) => {
    const srt = path.join(CACHE, 'captions.srt');
    fs.writeFileSync(srt, SRT);
    ff('-ss', START, '-t', LENGTH, '-i', s, '-i', srt, '-map', '0:v', '-map', '1:s', '-an', '-c:v', 'libx264', '-crf', 21, '-preset', 'slow', '-g', 24, '-pix_fmt', 'yuv420p',
      '-c:s', 'srt', '-metadata:s:s:0', 'language=eng', '-metadata:s:s:0', 'title=English', o);
  }],
];

/** Builds (once) every clip the stage opens and returns the folders. */
function ensureMedia() {
  const missing = JOBS.filter(([rel]) => !fs.existsSync(sub(rel)));
  let src = '';
  for (const [rel, make] of missing) {
    src = src || source();
    fs.mkdirSync(path.dirname(sub(rel)), { recursive: true });
    console.log('Encoding', rel);
    make(src, sub(rel));
  }
  return {
    hero: sub('tears-of-steel'), remote: sub('dailies'), work: sub('work'), subtitled: sub('subtitled'),
    file: (dir, name) => path.join(dir, name),
  };
}

module.exports = { ensureMedia, ROOT, CACHE };
