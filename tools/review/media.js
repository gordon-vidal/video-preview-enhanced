'use strict';
// The review clips: the curated plan, all of test/media/, stress and heavy clips, and review.local.json extras.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { fail, q, say, cmd, note, isFile, isDir } = require('./shell');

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

/** Every clip of the review folder, in launch order: notes and refusals print as they are met. */
function gatherMedia(o, { toolRoot, main, localCfg, allMedia }) {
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
  return { items, missing, stressWhat, extraFolders, sidecarSrc, srt };
}

module.exports = {
  MEDIA_PLAN, loadLocalConfig, collectAllTestMedia, buildWorkspaceJson, gatherMedia,
};
