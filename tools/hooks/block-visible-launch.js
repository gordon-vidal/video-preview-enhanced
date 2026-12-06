#!/usr/bin/env node
'use strict';
// The hidden-desktop runner must stay allowed: its command's first word is `node` (test/vscode/hidden_launch.py).
// Exit 2 + stderr = block (the message goes back to the agent); exit 0 = no opinion.
// Also blocks a bare `node test/host/<file>`: it skips the runner's timeout and stall kill (docs/TESTING.md).

const PROGRAMS = new Set([
  'code', 'code-insiders', 'codium', 'cursor', 'windsurf', 'msedge', 'chrome', 'google-chrome', 'chromium',
  'chromium-browser', 'firefox', 'brave', 'brave-browser', 'opera', 'vivaldi', 'iexplore', 'explorer',
  'xdg-open', 'sensible-browser', 'x-www-browser', 'open', 'wslview', 'review',
]);
const OPENERS = new Set(['start', 'start-process', 'saps', 'invoke-item', 'ii']);
const URL_OR_HTML = /(https?:\/\/|file:\/\/|\.html?\b)/i;
const BARE_HOST_TEST = /(^|[\\/])test[\\/]host[\\/]/i;
const WRAPPERS = new Set(['cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'sh', 'bash', 'env',
  'sudo', 'command', 'call', 'nohup', 'wsl', 'wsl.exe']);

function words(segment) {
  return (segment.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((w) => w.replace(/^["'`&(]+|["')`]+$/g, ''));
}

function base(word) {
  const name = word.split(/[\\/]/).pop().toLowerCase();
  return name.replace(/\.(exe|cmd|bat|ps1)$/, '');
}

function splitSegments(command) {
  const segments = [];
  let cur = '';
  let quote = null;
  let heredocEnd = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (heredocEnd !== null) {
      const nl = command.indexOf('\n', i);
      const line = nl === -1 ? command.slice(i) : command.slice(i, nl);
      cur += '\n' + line;
      if (line.trim() === heredocEnd) heredocEnd = null;
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        cur += ch + command[++i];
      } else {
        if (ch === quote) quote = null;
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\n') {
      // Keep heredoc body attached to its originating command so script lines are not parsed as shell commands.
      const hm = cur.match(/<<-?\s*['"]?([A-Za-z_]\w*)['"]?/);
      if (hm) {
        heredocEnd = hm[1];
        continue;
      }
      segments.push(cur);
      cur = '';
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&') {
      if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) i++;
      segments.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur) segments.push(cur);
  return segments;
}

function violation(command) {
  const segments = splitSegments(command);
  for (const seg of segments) {
    let w = words(seg).filter((x) => x && !/^[A-Za-z_]\w*=/.test(x));
    while (w.length && (WRAPPERS.has(w[0].toLowerCase()) || /^[-/][A-Za-z]+$/.test(w[0]))) w = w.slice(1);
    if (w.length === 1 && /\s/.test(w[0])) w = words(w[0]);
    if (!w.length) continue;
    const prog = base(w[0]);
    const rest = w.slice(1).join(' ');
    if (prog === 'node') {
      const isSyntaxCheck = w.slice(1).some((x) => x === '--check' || x === '-c');
      const script = w.slice(1).find((x) => !x.startsWith('-')) || '';
      if (!isSyntaxCheck && BARE_HOST_TEST.test(script)) return { bareTest: script };
    }
    if (prog === 'node' || prog === 'python' || prog === 'python3' || prog === 'py') {
      if (!/\bwebbrowser\b|\bopen\(\s*['"]https?:/i.test(rest)) continue;
      return `${prog} opening a browser`;
    }
    if (prog === 'git' || prog === 'npm' || prog === 'npx') continue;
    if (prog === 'gio' && (w[1] === 'open' || w[1] === 'launch')) return `gio ${w[1]}`;
    if (PROGRAMS.has(prog)) return prog;
    if (OPENERS.has(prog) && (URL_OR_HTML.test(rest) || PROGRAMS.has(base(w[1] || '')))) return prog + ' ' + rest.slice(0, 60);
  }
  if (/\b(Start-Process|saps|Invoke-Item)\b[^\n]*(https?:\/\/|\.html?\b|\b(code|msedge|chrome|firefox)(\.exe)?\b)/i.test(command)) {
    return 'Start-Process / Invoke-Item on a URL, HTML file or browser';
  }
  return null;
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  let payload;
  try { payload = JSON.parse(input); } catch { process.exit(0); }
  const isAntigravity = Boolean(payload && payload.toolCall);
  const command = isAntigravity
    ? String((payload.toolCall.args || {}).CommandLine || (payload.toolCall.args || {}).command || '')
    : String(((payload && payload.tool_input) || {}).command || '');
  const hit = violation(command);
  let reason = null;
  if (hit && hit.bareTest) {
    const name = hit.bareTest.split(/[\\/]/).pop().replace(/(_test)?\.js$/, '');
    reason =
      `Blocked (bare node ${hit.bareTest}): run host tests through the runner, which adds the timeout and stall ` +
      `kill: node test/run.js unit --grep ${name}`;
  } else if (hit) {
    reason =
      `Blocked (${hit}): agent runs must never open a visible VS Code window or a browser. ` +
      'Use the hidden-desktop runner (node test/vscode/run.js, node test/vscode/screenshot.js) or Node tests; ' +
      'see AGENTS.md. If a human really wants this, they run it themselves.';
  }
  if (isAntigravity) {
    process.stdout.write(JSON.stringify(reason ? { decision: 'deny', reason } : { decision: 'allow' }) + '\n');
    process.exit(0);
  }
  if (reason) {
    process.stderr.write(reason + '\n');
    process.exit(2);
  }
  process.exit(0);
});
