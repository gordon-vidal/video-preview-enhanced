'use strict';
const fs = require('fs');
const { execFileSync, execSync, spawnSync } = require('child_process');

function gifsicle(args) {
  const local = spawnSync('gifsicle', ['--version'], { stdio: 'ignore', shell: false });
  if (local.status === 0) return execFileSync('gifsicle', args, { stdio: 'inherit' });
  const quoted = ['--yes', 'gifsicle@5.3.0', ...args].map((a) => '"' + a.replace(/"/g, '') + '"').join(' ');
  return execSync('npx ' + quoted, { stdio: 'inherit' });
}

/**
 * Frames captured at irregular wall-clock times become an even `fps` sequence (nearest captured frame) in a concat list.
 * @param {{ t: number, file: string }[]} frames
 * @param {number} fps
 * @param {string} listFile
 * @returns {number} output frame count
 */
function resample(frames, fps, listFile) {
  const end = frames[frames.length - 1].t;
  const n = Math.floor((end / 1000) * fps);
  const lines = [];
  let j = 0;
  for (let i = 0; i < n; i++) {
    const t = (i / fps) * 1000;
    while (j + 1 < frames.length && Math.abs(frames[j + 1].t - t) <= Math.abs(frames[j].t - t)) j++;
    lines.push(`file '${frames[j].file.replace(/\\/g, '/')}'`, `duration ${(1 / fps).toFixed(5)}`);
  }
  lines.push(lines[lines.length - 2]);
  fs.writeFileSync(listFile, lines.join('\n') + '\n');
  return n;
}

/**
 * GIF for the README: even fps, 720 px, one palette per clip, then lossy gifsicle (about half the size).
 * @param {string[]} input ffmpeg input arguments
 * @param {string} out
 * @param {{ fps?: number, width?: number, colors?: number, lossy?: number }} [o]
 */
function encodeGif(input, out, { fps = 12, width = 720, colors = 160, lossy = 120 } = {}) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...input, '-filter_complex',
    `[0]fps=${fps},scale=${width}:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=${colors}:stats_mode=diff[p];` +
    '[b][p]paletteuse=dither=none:diff_mode=rectangle', out], { stdio: 'inherit' });
  if (lossy) gifsicle(['-O3', `--lossy=${lossy}`, '-b', out]);
  return fs.statSync(out).size;
}

function encodeMp4(input, out, width = 960) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...input, '-vf', `scale=${width}:-2:flags=lanczos,format=yuv420p`, '-c:v', 'libx264', '-crf', '20',
    '-preset', 'slow', '-movflags', '+faststart', out], { stdio: 'inherit' });
  return fs.statSync(out).size;
}

/** 12 evenly spaced keyframes of a clip as one contact sheet PNG. */
function contactSheet(video, out, seconds) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', video, '-vf', `fps=${(12 / Math.max(1, seconds)).toFixed(4)},scale=480:-2,tile=4x3:padding=4:margin=4`, '-frames:v', '1', out], { stdio: 'inherit' });
}

module.exports = { encodeGif, encodeMp4, resample, contactSheet };
