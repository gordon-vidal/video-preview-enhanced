'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { writePage, W, HP, WIN } = require('./page');
const { openPage } = require('./edge');

const LINK = 'vscode://gordon-vidal.video-preview-enhanced/open?frame=142&amp;file=/work/render.mp4';
const TERM = '<div class="h"><span>TERMINAL</span></div>' +
  '<div><span class="p">$</span> python render.py</div>' +
  '<div><span class="g">&#x2714;</span> Wrote render.mp4. Flicker starts at frame 142:</div>' +
  '<div>  <a id="deeplink">' + LINK + '</a></div>';

const EVERYDAY = [
  {
    name: 'subtitles',
    label: 'Subtitles <small>SRT, WebVTT, ASS, embedded</small>',
    script: `
      st.scenario('subtitles'); st.ui.dispatch('seek', 30); st.play(true);
      st.mouse = { x: -100, y: -100 }; st.at(0.6, () => st.play(false));`,
    crop: { x: 0.047, y: 0.1, w: 0.66, h: 0.9 },
  },
  {
    name: 'rail',
    label: 'Folder rail <small>with Autoplay</small>',
    script: `
      st.scenario('single-rail'); st.ui.dispatch('seek', 60);
      st.mouse = { x: -100, y: -100 };`,
    crop: { x: 0.45, y: 0.1, w: 0.55, h: 0.72 },
  },
  {
    name: 'deeplink',
    label: 'Links to an exact frame',
    term: TERM,
    script: `
      st.scenario('single'); st.rename('render.mp4', 'render.mp4 — work');
      st.ui.dispatch('seek', 141); st.play(false); st.$('time').click(); st.$('time').click();
      st.at(0.3, () => { st.mouse = st.el('#deeplink', 0.55, 0.6); });`,
    crop: { x: 0.047, y: 0.3, w: 0.67, h: 0.7 },
  },
];

async function renderPanel(cache, seq, p) {
  const script = "(() => { const st = __stage; st.setupClips(); st.$('latencySel').value = '0';" + p.script + '})();';
  const file = writePage({ cache, name: 'still-' + p.name, seq, fps: 15, term: p.term, scripts: [script] });
  const page = await openPage(file, { width: W, height: HP, profile: path.join(cache, 'browser-profile') });
  try {
    await page.waitFor('!!(window.__stage && __stage.ready())');
    for (let i = 0; i < 15; i++) await page.evaluate('__stage.step(1 / 15)');
    await new Promise((r) => setTimeout(r, 1000));
    const c = p.crop;
    const clip = { x: WIN.x + WIN.w * c.x, y: WIN.y + WIN.h * c.y, width: WIN.w * c.w, height: WIN.h * c.h, scale: 1 };
    const out = path.join(cache, 'still-' + p.name + '.png');
    fs.writeFileSync(out, await page.capture(clip));
    return { label: p.label, file: out, aspect: clip.width / clip.height };
  } finally {
    await page.close();
  }
}

function cropReal(cache, name, c) {
  const src = path.join(cache, 'real', name + '.png');
  const out = path.join(cache, 'still-' + name + '.png');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-vf', `crop=iw*${c.w}:ih*${c.h}:iw*${c.x}:ih*${c.y}`, out]);
  const [w, h] = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', out], { encoding: 'utf8' }).trim().split(',').map(Number);
  return { file: out, aspect: w / h };
}

/** Labelled panels side by side, in the same type and colours as the GIF captions. */
async function composite(cache, name, shots, out) {
  const PANEL_H = 420, GAP = 18, PAD = 22, LABEL = 58;
  const widths = shots.map((s) => Math.round(PANEL_H * s.aspect));
  const totalW = widths.reduce((a, b) => a + b, 0) + GAP * (shots.length - 1) + PAD * 2;
  const totalH = PAD * 2 + LABEL + PANEL_H;
  const html = '<!doctype html><html><head><meta charset="utf-8"><style>' +
    'html,body{margin:0;background:#11141b;font-family:"Segoe UI",system-ui,sans-serif;color:#fff}' +
    '.row{display:flex;gap:' + GAP + 'px;padding:' + PAD + 'px}.p{display:flex;flex-direction:column}' +
    '.l{height:' + LABEL + 'px;font:700 28px/1 "Segoe UI",system-ui,sans-serif;display:flex;align-items:center}' +
    '.l small{font-weight:600;font-size:21px;color:rgba(255,255,255,.65);margin-left:8px}' +
    'img{height:' + PANEL_H + 'px;border-radius:10px;border:1px solid #3a3a3a;display:block}' +
    '</style></head><body><div class="row">' +
    shots.map((s, i) => '<div class="p"><div class="l">' + s.label + '</div><img style="width:' + widths[i] + 'px" src="' +
      path.basename(s.file) + '"></div>').join('') + '</div></body></html>';
  const file = path.join(cache, name + '.html');
  fs.writeFileSync(file, html);
  const page = await openPage(file, { width: totalW, height: totalH, dpr: 1, profile: path.join(cache, 'browser-profile') });
  try {
    await page.waitFor('[...document.images].every((i) => i.complete && i.naturalWidth > 0)');
    const png = path.join(cache, name + '.png');
    fs.writeFileSync(png, await page.capture({ x: 0, y: 0, width: totalW, height: totalH, scale: 1 }));
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', png, '-q:v', '3', out], { stdio: 'inherit' });
  } finally {
    await page.close();
  }
  console.log(`${name}: ${out} ${(fs.statSync(out).size / 1e3).toFixed(0)} kB`);
}

async function renderEveryday({ cache, seq, out }) {
  const shots = [];
  for (const p of EVERYDAY) shots.push(await renderPanel(cache, seq, p));
  await composite(cache, 'everyday', shots, out);
}

async function renderProTools({ cache, out }) {
  const shots = [
    { label: 'Scopes <small>waveform, parade and more</small>', ...cropReal(cache, 'scopes', { x: 0.45, y: 0.3, w: 0.55, h: 0.6 }) },
    { label: 'Codec X-ray <small>I, P, B frames, size and bitrate</small>', ...cropReal(cache, 'xray', { x: 0, y: 0.6, w: 0.62, h: 0.355 }) },
  ];
  await composite(cache, 'pro-tools', shots, out);
}

module.exports = { renderEveryday, renderProTools };
