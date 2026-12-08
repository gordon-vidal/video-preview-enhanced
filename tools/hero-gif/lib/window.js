'use strict';
const fs = require('fs');
const path = require('path');

const W = 1000, H = 640;
const WIN = { x: 30, y: 22, w: 940, h: 596 };
const ACT = 44, TB = 30, SB = 22;

const ICONS = [
  '<svg class="on" viewBox="0 0 24 24"><path d="M14 3H6v18h12V7z M14 3v4h4"/></svg>',
  '<svg viewBox="0 0 24 24"><circle cx="10" cy="10" r="6"/><path d="M14.5 14.5L20 20"/></svg>',
  '<svg viewBox="0 0 24 24"><circle cx="7" cy="5" r="2"/><circle cx="7" cy="19" r="2"/><circle cx="17" cy="8" r="2"/><path d="M7 7v10M17 10c0 4-10 3-10 7"/></svg>',
  '<svg viewBox="0 0 24 24"><path d="M7 4l12 8-12 8z"/></svg>',
  '<svg viewBox="0 0 24 24"><path d="M4 4h7v7H4zM4 13h7v7h-7zM13 13h7v7h-7zM14 3.5l5.5 5.5"/></svg>',
].join('');

const CURSOR = '<svg id="cursor" viewBox="0 0 15 23" xmlns="http://www.w3.org/2000/svg"><path d="M0 0V18.5L4.3 14.4L7.2 21L10.4 19.6L7.6 13.3H13.3Z" ' +
  'fill="#111" stroke="#fff" stroke-width="1.3" stroke-linejoin="round"/></svg>';

/** The VS Code Dark Modern values the webview's own --vscode-* variables resolve to, so the player looks as it does in VS Code. */
const DARK_MODERN = {
  foreground: '#cccccc', descriptionForeground: '#9d9d9d', focusBorder: '#0078d4', 'panel-border': '#2b2b2b', 'widget-shadow': '#0000005c',
  'font-family': '"Segoe UI", system-ui, sans-serif', 'font-size': '13px', 'editor-background': '#1f1f1f', 'editor-font-family': 'Consolas, "Courier New", monospace',
  'textLink-foreground': '#4daafc', 'toolbar-hoverBackground': '#5a5d5e50', 'list-hoverBackground': '#2a2d2e',
  'menu-background': '#1f1f1f', 'menu-foreground': '#cccccc', 'menu-border': '#454545', 'menu-separatorBackground': '#454545',
  'editorWidget-background': '#202020', 'editorWidget-border': '#454545', 'editorHoverWidget-background': '#202020', 'editorHoverWidget-border': '#454545',
  'notifications-background': '#1f1f1f', 'notifications-foreground': '#cccccc',
  'button-background': '#0078d4', 'button-foreground': '#ffffff', 'button-hoverBackground': '#026ec1', 'button-border': '#ffffff12',
  'input-background': '#313131', 'input-foreground': '#cccccc', 'input-border': '#3c3c3c', 'inputValidation-errorBorder': '#be1100',
  'keybindingLabel-background': '#8080802b', 'keybindingLabel-foreground': '#cccccc', 'keybindingLabel-border': '#33333399', 'keybindingLabel-bottomBorder': '#44444499',
  'statusBarItem-errorBackground': '#c72e0f', 'statusBarItem-errorForeground': '#ffffff', 'editorWarning-foreground': '#cca700',
  'charts-blue': '#3794ff', 'charts-green': '#89d185', 'charts-red': '#f14c4c', 'charts-yellow': '#cca700',
};

/** Runs in every frame before the page scripts: the iframe's document gets the Dark Modern variables (a constructable sheet, which the webview's nonce-only CSP lets through). */
const THEME_SCRIPT = `(() => {
  if (window === window.top) return;
  const vars = ${JSON.stringify(DARK_MODERN)};
  const css = ':root{' + Object.entries(vars).map(([k, v]) => '--vscode-' + k + ':' + v).join(';') + '}' +
    'body{font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);color:var(--vscode-foreground)}';
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
})();`;

const explorer = ({ root, dirs = [], files = [] }) => '<div class="h">EXPLORER</div><div class="sec">&#x2304; ' + root + '</div>' +
  dirs.map((d) => '<div class="it">&#x203A; ' + d + '</div>').join('') +
  files.map((f) => '<div class="it" data-f="' + f + '"><span class="d"></span>' + f + '</div>').join('');

/**
 * The page around the player: a drawn VS Code window (title bar, activity bar, Explorer, terminal, status bar) with the real player in an iframe.
 * @param {{ src: string, side?: { root: string, dirs?: string[], files?: string[] } | null, term?: string, title: string, remote?: string, status?: string[] }} o
 */
function geometry({ side = null, term = '' } = {}) {
  const TERM = term ? 168 : 0, SIDE = side ? 230 : 0;
  const x = WIN.x + 1 + ACT + SIDE, y = WIN.y + 1 + TB;
  return { editor: { x, y, w: WIN.w - ACT - SIDE - 2, h: WIN.h - TB - SB - TERM - 2 }, term: { x, y: y + WIN.h - TB - SB - TERM - 2, w: WIN.w - ACT - SIDE - 2, h: TERM }, win: WIN };
}

function stageHtml({ src, side = null, term = '', title, remote = '', status = [] }) {
  const TERM = term ? 168 : 0;
  const SIDE = side ? 230 : 0;
  const PW = WIN.w - ACT - SIDE - 2, PH = WIN.h - TB - SB - TERM - 2;
  const vars = { W, H, WX: WIN.x, WY: WIN.y, WW: WIN.w, WH: WIN.h, TB, SB, ACT, SIDE, TERM, PW, PH, CAPL: side ? ACT + SIDE : 0 };
  const css = fs.readFileSync(path.join(__dirname, 'stage.css'), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k]));
  const js = fs.readFileSync(path.join(__dirname, 'stage-client.js'), 'utf8');
  const chrome = '<div id="ttl"><div class="cc">' + title + '</div><div class="ctl"><span>&#x2014;</span><span>&#x2610;</span><span>&#x2715;</span></div></div>' +
    '<div id="act">' + ICONS + '</div>' + (side ? '<div id="side">' + explorer(side) + '</div>' : '') +
    '<div id="editor"><iframe id="vp" src="' + src + '" allow="autoplay"></iframe></div>' + (term ? '<div id="term">' + term + '</div>' : '') +
    '<div id="stb">' + (remote ? '<span class="r">&#x276F;&#x276E;&nbsp; SSH: ' + remote + '</span>' : '<span class="r">&#x276F;&#x276E;</span>') +
    '<span class="sp"></span>' + status.map((s) => '<span class="i">' + s + '</span>').join('') + '</div>';
  return '<!doctype html><html><head><meta charset="utf-8"><style>' + css + '</style></head><body><div id="win">' + chrome + '</div>' +
    '<div id="fx">' + CURSOR + '</div><div id="hud"><div id="shot"><img></div><div id="flash"></div><div id="end"></div><div id="cap"></div></div>' +
    '<script>' + js + '</script></body></html>';
}

module.exports = { stageHtml, geometry, THEME_SCRIPT, W, H, WIN, ACT, TB, SB };
