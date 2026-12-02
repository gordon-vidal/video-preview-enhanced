'use strict';
const fs = require('fs');
const path = require('path');
const { buildMockupHtml } = require('../../mockup/render.js');

const W = 1000, H = 640, HP = H + 120;
const WIN = { x: 30, y: 22, w: 940, h: 596 }, ACT = 44, TB = 30, SB = 22;

const ICONS = [
  '<svg class="on" viewBox="0 0 24 24"><path d="M14 3H6v18h12V7z M14 3v4h4"/></svg>',
  '<svg viewBox="0 0 24 24"><circle cx="10" cy="10" r="6"/><path d="M14.5 14.5L20 20"/></svg>',
  '<svg viewBox="0 0 24 24"><circle cx="7" cy="5" r="2"/><circle cx="7" cy="19" r="2"/><circle cx="17" cy="8" r="2"/><path d="M7 7v10M17 10c0 4-10 3-10 7"/></svg>',
  '<svg viewBox="0 0 24 24"><path d="M7 4l12 8-12 8z"/></svg>',
  '<svg viewBox="0 0 24 24"><path d="M4 4h7v7H4zM4 13h7v7H4zM13 13h7v7h-7zM14 3.5l5.5 5.5"/></svg>',
].join('');

const CURSOR = '<svg id="hero-cursor" viewBox="0 0 15 23" xmlns="http://www.w3.org/2000/svg"><path d="M0 0V18.5L4.3 14.4L7.2 21L10.4 19.6L7.6 13.3H13.3Z" ' +
  'fill="#111" stroke="#fff" stroke-width="1.3" stroke-linejoin="round"/></svg>';

const NAMES = { 'clip-0': 'tears_of_steel.mp4', 'clip-1': 'tos_150k.mp4', 'clip-2': 'tos_grade_b.mp4', 'clip-3': 'tos_take2.mkv' };

/**
 * Writes a mockup page (real player UI over a fake engine, inside a VS Code window) into the asset cache.
 * @param {{ cache: string, name: string, scripts: string[], seq: Record<string, [string, number]>, fps: number, term?: string, side?: string }} o
 */
function writePage({ cache, name, scripts, seq, fps, term = '', side = '' }) {
  const TERM = term ? 168 : 0;
  const SIDE = side ? 230 : 0;
  const PW = WIN.w - ACT - SIDE, PH = WIN.h - TB - SB - TERM;
  const vars = { W, H, HP, WX: WIN.x, WY: WIN.y, WW: WIN.w, WH: WIN.h, TB, SB, ACT, SIDE, TERM, PW, PH, CAPL: side ? ACT + SIDE : 0 };
  const css = fs.readFileSync(path.join(__dirname, 'stage.css'), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k]));
  const chrome = '<div id="ttl"><div class="cc"></div><div class="ctl"><span>&#x2014;</span><span>&#x2610;</span><span>&#x2715;</span></div></div>' +
    '<div id="act">' + ICONS + '</div>' + (side ? '<div id="side">' + side + '</div>' : '') + '<div id="slot"></div>' + (term ? '<div id="term">' + term + '</div>' : '') +
    '<div id="stb"><span class="r">&#x276F;&#x276E;</span><span class="sp"></span><span class="i">1920 &#xD7; 800</span><span class="i">24 fps</span></div>';
  const cfg = { W, H, HP, WIN, SEQ: seq, NAMES, FPS: fps, CHROME: chrome, CURSOR };
  const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
  const tag = (js) => '<script>' + js.replace(/<\/script/gi, '<\\/script') + '</script>';
  let html = buildMockupHtml({ scenario: 'single', theme: 'dark', height: PH });
  html = html.replace('<head>', '<head>' + tag(read('clock.js')))
    .replace('</head>', '<style>' + css + '</style></head>')
    .replace('</body>', tag('window.__heroCfg = ' + JSON.stringify(cfg) + ';') + tag(read('stage.js')) + scripts.map(tag).join('') + '</body>');
  const file = path.join(cache, name + '.html');
  fs.writeFileSync(file, html);
  return file;
}

module.exports = { writePage, W, H, HP, WIN };
