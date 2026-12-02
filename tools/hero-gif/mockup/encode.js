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
 * GIF for the README: 10 fps, 720 px, then lossy gifsicle. Measured on the hero: 16.5 MB without the lossy pass, 7.6 MB with it.
 * @param {string[]} input ffmpeg input arguments
 * @param {string} out
 * @param {{ fps?: number, width?: number, colors?: number, lossy?: number, filters?: string }} [o]
 */
function encodeGif(input, out, { fps = 10, width = 720, colors = 160, lossy = 120, filters = '' } = {}) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...input, '-filter_complex',
    `[0]${filters}fps=${fps},scale=${width}:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=${colors}:stats_mode=diff[p];` +
    '[b][p]paletteuse=dither=none:diff_mode=rectangle', out], { stdio: 'inherit' });
  if (lossy) gifsicle(['-O3', `--lossy=${lossy}`, '-b', out]);
  return fs.statSync(out).size;
}

function encodeMp4(input, out, width = 960) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...input, '-vf', `scale=${width}:-2:flags=lanczos,format=yuv420p`, '-c:v', 'libx264', '-crf', '20',
    '-preset', 'slow', '-movflags', '+faststart', out], { stdio: 'inherit' });
  return fs.statSync(out).size;
}

module.exports = { encodeGif, encodeMp4 };
