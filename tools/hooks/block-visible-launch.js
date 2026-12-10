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
// Programs whose arguments are text, never a command to run (a Start-Process in a commit message is no launch).
const TEXT_PROGRAMS = new Set(['git', 'npm', 'npx', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'echo', 'printf', 'cat',
  'select-string', 'findstr', 'node', 'python', 'python3', 'py', 'write-output', 'write-host', 'set-content',
  'add-content', 'out-file', 'tee']);
const FALLBACK_LAUNCH = /\b(Start-Process|saps|Invoke-Item)\b[^\n]*(https?:\/\/|\.html?\b|\b(code|msedge|chrome|firefox)(\.exe)?\b)/i;
const SHELL_WRAPPERS = new Set(['cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'sh', 'bash']);

function words(segment) {
  return (segment.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((w) => w.replace(/^["'`&(]+|["')`]+$/g, ''));
}

function base(word) {
  const name = word.split(/[\\/]/).pop().toLowerCase();
  return name.replace(/\.(exe|cmd|bat|ps1)$/, '');
}

const PS_CMDLET = /\b(?:Get|Set|New|Remove|Write|Start|Stop|Invoke|Select|Out|Add|Test|Copy|Move|Join|Where|ForEach|Format|Import|Export|Read|Wait|Clear|Measure|Sort|Tee)-[A-Za-z]+/i;

/** PowerShell escapes with a backtick: a backslash before ; | & or a newline is literal text there, not an escape. */
function isPowerShell(command, toolName) {
  return /^powershell$/i.test(String(toolName || '')) || PS_CMDLET.test(command);
}

function splitSegments(command, powershell = false) {
  const norm = command.replace(/\r\n/g, '\n');
  const segments = [];
  let cur = '';
  let quote = null;
  let inComment = false;
  let arithDepth = 0;
  /** @type {{ end: string, stripTabs: boolean }[]} */
  const pendingHeredocs = [];

  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (inComment) {
      if (ch === '\n') {
        inComment = false;
        segments.push({ text: cur, heredocBody: '' });
        cur = '';
      }
      continue;
    }
    if (quote) {
      if (!powershell && ch === '\\' && quote === '"' && i + 1 < norm.length) {
        cur += ch + norm[++i];
      } else {
        if (ch === quote) quote = null;
        cur += ch;
      }
      continue;
    }
    if (!powershell && ch === '\\' && i + 1 < norm.length) {
      const nx = norm[i + 1];
      if (nx === '\n') { cur += ' '; i++; continue; }
      if (/[|;&"'#$ \t<>()]/.test(nx)) { cur += ch + nx; i++; continue; }
    }
    if (ch === '@' && (norm[i + 1] === "'" || norm[i + 1] === '"') && norm[i + 2] === '\n') {
      // PowerShell here-string: text up to a closing quote+@ at the start of a line.
      const close = norm.indexOf('\n' + norm[i + 1] + '@', i + 3);
      const stop = close === -1 ? norm.length : close + 3;
      cur += norm.slice(i, stop);
      i = stop - 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '#' && (cur === '' || /\s$/.test(cur))) {
      inComment = true;
      continue;
    }
    if (ch === '$' && norm.slice(i, i + 3) === '$((') {
      arithDepth++;
      cur += '$((';
      i += 2;
      continue;
    }
    if (arithDepth > 0 && ch === ')' && norm[i + 1] === ')') {
      arithDepth--;
      cur += '))';
      i++;
      continue;
    }
    // Detect unquoted heredocs (<< or <<-), never <<< here-strings or arithmetic shifts.
    if (arithDepth === 0 && ch === '<' && norm[i + 1] === '<' && norm[i + 2] !== '<' && norm[i - 1] !== '<') {
      const m = norm.slice(i).match(/^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))/);
      if (m) {
        const end = m[2] || m[3] || m[4];
        pendingHeredocs.push({ end, stripTabs: m[1] === '-' });
        cur += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    if (ch === '\n') {
      if (pendingHeredocs.length) {
        const bodies = [];
        let pos = i + 1;
        for (const hd of pendingHeredocs) {
          while (pos <= norm.length) {
            const nl = norm.indexOf('\n', pos);
            const line = nl === -1 ? norm.slice(pos) : norm.slice(pos, nl);
            pos = nl === -1 ? norm.length + 1 : nl + 1;
            const checkLine = hd.stripTabs ? line.replace(/^\t+/, '') : line;
            if (checkLine === hd.end) break;
            bodies.push(line);
          }
        }
        pendingHeredocs.length = 0;
        // Close the segment after the heredoc ends so subsequent lines are parsed independently.
        segments.push({ text: cur, heredocBody: bodies.join('\n') });
        cur = '';
        i = pos - 1;
        continue;
      }
      segments.push({ text: cur, heredocBody: '' });
      cur = '';
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&') {
      if ((ch === '&' && norm[i + 1] === '&') || (ch === '|' && norm[i + 1] === '|')) i++;
      segments.push({ text: cur, heredocBody: '' });
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur) segments.push({ text: cur, heredocBody: '' });
  return segments;
}

function violation(command, toolName) {
  const segments = splitSegments(command, isPowerShell(command, toolName));
  for (const { text, heredocBody } of segments) {
    let w = words(text).filter((x) => x && !/^[A-Za-z_]\w*=/.test(x));
    const firstShell = w.length ? base(w[0]) : '';
    if (heredocBody && SHELL_WRAPPERS.has(firstShell)) {
      const inner = violation(heredocBody);
      if (inner) return inner;
    }
    if (w.length && w[0].toLowerCase() === 'command' && /^-[vV]$/.test(w[1] || '')) continue;
    while (w.length && (WRAPPERS.has(w[0].toLowerCase()) || /^[-/][A-Za-z]+$/.test(w[0]))) w = w.slice(1);
    if (w.length === 1 && /\s/.test(w[0])) w = words(w[0]);
    if (!w.length) continue;
    const prog = base(w[0]);
    const rest = w.slice(1).join(' ');
    if (prog === 'node') {
      const args = w.slice(1);
      const scriptIdx = args.findIndex((x) => !x.startsWith('-'));
      const preFlags = scriptIdx === -1 ? args : args.slice(0, scriptIdx);
      const script = scriptIdx === -1 ? '' : args[scriptIdx];
      const isSyntaxCheck = preFlags.some((x) => x === '--check' || x === '-c');
      if (!isSyntaxCheck && BARE_HOST_TEST.test(script)) return { bareTest: script };
    }
    if (prog === 'node' || prog === 'python' || prog === 'python3' || prog === 'py') {
      const scriptText = `${rest}\n${heredocBody}`;
      if (!/\bwebbrowser\b|\bopen\(\s*['"]https?:/i.test(scriptText)) continue;
      return `${prog} opening a browser`;
    }
    if (TEXT_PROGRAMS.has(prog)) continue;
    if (prog === 'gio' && (w[1] === 'open' || w[1] === 'launch')) return `gio ${w[1]}`;
    if (PROGRAMS.has(prog)) return prog;
    if (OPENERS.has(prog) && (URL_OR_HTML.test(rest) || PROGRAMS.has(base(w[1] || '')))) return prog + ' ' + rest.slice(0, 60);
    if (FALLBACK_LAUNCH.test(text)) return 'Start-Process / Invoke-Item on a URL, HTML file or browser';
  }
  return null;
}

/** @param {string} command @param {string} [toolName] @returns {string|null} why the command is blocked */
function violationReason(command, toolName) {
  const hit = violation(command, toolName);
  let reason = null;
  if (hit && hit.bareTest) {
    const name = hit.bareTest.split(/[\\/]/).pop().replace(/(_test)?\.js$/, '');
    reason =
      `Blocked (bare node ${hit.bareTest}): run host tests through the runner, which adds the timeout and stall ` +
      `kill: node test/run.js unit --grep ${name}`;
  } else if (hit) {
    reason =
      `Blocked (${hit}): agent runs must never open a visible VS Code window or a browser. ` +
      'Use the hidden-desktop runner (node test/run.js vscode, node test/vscode/screenshot.js) or Node tests; ' +
      'see AGENTS.md. If a human really wants this, they run it themselves.';
  }
  return reason;
}

/** Reads the hook payload (Claude Code or Antigravity) from stdin and answers block or allow. */
function runHook(decide) {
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
    const reason = decide(command, payload && payload.tool_name);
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
}

if (require.main === module) runHook(violationReason);

module.exports = { words, base, isPowerShell, splitSegments, WRAPPERS, SHELL_WRAPPERS, runHook };
