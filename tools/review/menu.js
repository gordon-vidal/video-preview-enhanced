'use strict';
// The interactive terminal menu: its state, keys, rendering and the flags it turns into.
const { LINKS, TRANSCODES, isVsixPath } = require('./args');

const UI_ROWS = [
  { id: 'target', label: 'Target' },
  { id: 'mode', label: 'Mode', options: ['Dev host (fast)', 'Installed VSIX'] },
  { id: 'dirty', label: 'Working copy', options: ['Committed', 'Dirty (uncommitted)'] },
  { id: 'code', label: 'VS Code', options: ['Pinned portable', 'Installed code'] },
  { id: 'link', label: 'SSH / Link sim', options: Object.values(LINKS) },
  { id: 'transcode', label: 'Live transcode', options: ['Auto (default)', 'Always', 'Off'] },
  { id: 'ffmpeg', label: 'FFmpeg', options: ['Normal', 'Hide on PATH', 'No ffmpeg at all'] },
  { id: 'firstRun', label: 'Setup guide', options: ['Closed', 'Open on start (first run)'] },
  { id: 'allMedia', label: 'Test media', options: ['Varied core', 'All test/media/'] },
  { id: 'stress', label: 'Stress clips', options: ['Auto (if present)', 'Quick (~2.5 GB, made once)', 'Full (~10 GB, made once)'] },
  { id: 'keep', label: 'Keep temp profile', options: ['No', 'Yes'] },
];
const LAUNCH_ROW = UI_ROWS.length;
const LINK_IDS = Object.keys(LINKS);

function createUiState({ branches = [], platform = process.platform, args = null } = {}) {
  const a = args;
  return {
    row: 0,
    edit: null,
    target: a ? a.target : 'main',
    targets: ['main', 'HEAD', ...branches.filter((b) => b !== 'main' && b !== 'HEAD')],
    v: {
      mode: a && !a.dev ? 1 : 0,
      dirty: a && a.dirty ? 1 : 0,
      code: (a && a.installed) || platform !== 'win32' ? 1 : 0,
      link: a ? LINK_IDS.indexOf(a.link) : 0,
      transcode: a && a.transcode ? TRANSCODES.indexOf(a.transcode) : 0,
      ffmpeg: a && a.noFfmpeg ? 2 : a && a.noFfmpegOnPath ? 1 : 0,
      firstRun: a && a.firstRun ? 1 : 0,
      allMedia: a && a.allMedia ? 1 : 0,
      stress: a && a.stress ? 2 : a && a.stressQuick ? 1 : 0,
      keep: a && a.keep ? 1 : 0,
    },
  };
}

function cycle(index, step, length) { return (index + step + length) % length; }

function applyKey(state, key) {
  const s = { ...state, v: { ...state.v } };
  const done = (action = null) => ({ state: s, action });

  if (key === 'ctrl-c') return done('quit');
  if (s.edit !== null) {
    if (key === 'enter') { if (s.edit.trim()) s.target = s.edit.trim(); s.edit = null; }
    else if (key === 'esc') s.edit = null;
    else if (key === 'backspace') s.edit = s.edit.slice(0, -1);
    else if (key.length === 1 && key >= ' ') s.edit += key;
    return done();
  }

  const change = (step) => {
    const row = UI_ROWS[s.row];
    if (!row) return;
    if (row.id === 'target') {
      const at = s.targets.indexOf(s.target);
      s.target = s.targets[cycle(at < 0 && step < 0 ? 0 : at, step, s.targets.length)];
    } else s.v[row.id] = cycle(s.v[row.id], step, row.options.length);
  };
  switch (key) {
    case 'up': s.row = cycle(s.row, -1, LAUNCH_ROW + 1); break;
    case 'down': s.row = cycle(s.row, 1, LAUNCH_ROW + 1); break;
    case 'left': change(-1); break;
    case 'right': case ' ': change(1); break;
    case 'e': case 'E': s.row = 0; s.edit = ''; break;
    case 'enter':
      if (s.row === LAUNCH_ROW) return done('launch');
      if (s.row === 0) s.edit = ''; else change(1);
      break;
    case 'd': case 'D': return done('dry');
    case 'q': case 'Q': case 'esc': case 'ctrl-c': return done('quit');
    default: break;
  }
  return done();
}

function stateToArgs(state) {
  const args = [state.target];
  const vsix = isVsixPath(state.target);
  if (!vsix && state.v.mode === 0) args.push('--dev');
  if (!vsix && state.v.dirty === 1) args.push('--dirty');
  if (state.v.code === 1) args.push('--installed');
  if (state.v.link > 0) args.push('--link', LINK_IDS[state.v.link]);
  if (state.v.transcode > 0) args.push('--transcode', TRANSCODES[state.v.transcode]);
  if (state.v.ffmpeg === 1) args.push('--no-ffmpeg-on-path');
  if (state.v.ffmpeg === 2) args.push('--no-ffmpeg');
  if (state.v.firstRun === 1) args.push('--first-run');
  if (state.v.allMedia === 1) args.push('--all-media');
  if (state.v.stress === 1) args.push('--stress-quick');
  if (state.v.stress === 2) args.push('--stress');
  if (state.v.keep === 1) args.push('--keep');
  return args;
}

const showArgs = (args) => args.map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(' ');

function renderUi(state) {
  const vsix = isVsixPath(state.target);
  const lines = [
    'Review launcher',
    'Up/Down move   Left/Right or Space change   Enter edit/launch   D dry-run   Q quit',
    '',
  ];
  UI_ROWS.forEach((row, i) => {
    let value;
    if (row.id === 'target') value = state.edit !== null ? `${state.edit}_` : state.target;
    else value = `< ${row.options[state.v[row.id]]} >`;
    if (vsix && (row.id === 'mode' || row.id === 'dirty')) value += '  (not used for a .vsix)';
    lines.push(`${state.row === i ? '>' : ' '} ${row.label.padEnd(18)}${value}`);
  });
  lines.push(`${state.row === LAUNCH_ROW ? '>' : ' '} [ Launch ]`, '');
  lines.push(state.edit !== null
    ? 'Type a git ref or the path of a .vsix.  Enter = ok   Esc = cancel'
    : 'On Target: Left/Right picks a branch, E or Enter types a ref or .vsix path.');
  lines.push(`Command: node tools/review.js ${showArgs(stateToArgs(state))}`);
  return lines.join('\n');
}

const KEYS = {
  '\x1b[A': 'up', '\x1b[B': 'down', '\x1b[C': 'right', '\x1b[D': 'left',
  '\x1bOA': 'up', '\x1bOB': 'down', '\x1bOC': 'right', '\x1bOD': 'left',
  '\r': 'enter', '\n': 'enter', '\x1b': 'esc', '\x7f': 'backspace', '\b': 'backspace', '\x03': 'ctrl-c',
};

function parseKeys(chunk) {
  const tokens = chunk.match(/\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Z]|\x1b|[\s\S]/gu) || [];
  return tokens.map((t) => KEYS[t] || ([...t].length === 1 ? t : 'unknown'));
}

function runUi(initial) {
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    let state = initial;
    const draw = () => stdout.write(`\x1b[2J\x1b[H${renderUi(state)}\n`);
    const finish = (value) => {
      stdin.removeListener('data', onData); stdin.setRawMode(false); stdin.pause();
      stdout.write('\n');
      resolve(value);
    };
    function onData(chunk) {
      for (const key of parseKeys(String(chunk))) {
        const r = applyKey(state, key);
        state = r.state;
        if (r.action === 'quit') return finish(null);
        if (r.action === 'launch') return finish(stateToArgs(state));
        if (r.action === 'dry') return finish([...stateToArgs(state), '--dry-run']);
      }
      draw();
      return undefined;
    }
    stdin.setEncoding('utf8'); stdin.setRawMode(true); stdin.resume(); stdin.on('data', onData);
    draw();
  });
}

module.exports = { createUiState, applyKey, stateToArgs, renderUi, parseKeys, runUi };
