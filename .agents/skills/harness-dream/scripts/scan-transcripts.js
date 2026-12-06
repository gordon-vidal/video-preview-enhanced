#!/usr/bin/env node
'use strict';
// Read-only 3-provider transcript scanner (Claude Code, Codex, Antigravity) for harness-dream.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const INLINE_SCRIPT_RE = /\b(node\s+(-e|-\s*<<)|python3?\s+(-c|-\s*<<|-))/i;
const SKILL_PATH_RE = /skills[\\/]([a-z0-9-]+)[\\/]SKILL\.md/i;

function safeJson(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function walkJsonl(dir, maxDepth, matchFn) {
  const out = [];
  function visit(cur, depth) {
    if (depth > maxDepth || !fs.existsSync(cur)) return;
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === '.git') continue;
        visit(full, depth + 1);
      } else if (e.isFile() && e.name.endsWith('.jsonl') && matchFn(full, e.name)) {
        try {
          const st = fs.statSync(full);
          out.push({ path: full, mtime: st.mtimeMs, size: st.size });
        } catch {}
      }
    }
  }
  visit(dir, 0);
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

function emptySession(provider, id) {
  return {
    provider,
    id,
    toolCalls: 0,
    toolErrors: 0,
    hookBlocks: 0,
    inlineScripts: 0,
    skills: new Set(),
    matchedRepo: false,
  };
}

function parseClaude(filePath, repoRe) {
  const s = emptySession('claude', path.basename(filePath, '.jsonl').slice(0, 8));
  s.matchedRepo = repoRe.test(filePath);
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    const d = safeJson(line);
    if (!d || !d.message) continue;
    const content = d.message.content;
    if (d.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (!b || b.type !== 'tool_use') continue;
        s.toolCalls++;
        const inp = b.input || {};
        const raw = JSON.stringify(inp);
        const sm = raw.match(SKILL_PATH_RE);
        if (sm) s.skills.add(sm[1]);
        if (b.name === 'Skill' && inp.skill) s.skills.add(String(inp.skill));
        if ((b.name === 'Bash' || b.name === 'PowerShell') && inp.command && INLINE_SCRIPT_RE.test(String(inp.command))) {
          s.inlineScripts++;
        }
      }
    } else if (d.type === 'user' && Array.isArray(content)) {
      for (const b of content) {
        if (!b || b.type !== 'tool_result' || !b.is_error) continue;
        s.toolErrors++;
        const txt = typeof b.content === 'string' ? b.content : JSON.stringify(b.content || '');
        if (/PreToolUse|block-visible-launch|Blocked \(/i.test(txt)) s.hookBlocks++;
      }
    }
  }
  return s;
}

function parseCodex(filePath, repoRe) {
  const s = emptySession('codex', path.basename(filePath, '.jsonl').slice(-12));
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    const d = safeJson(line);
    if (!d) continue;
    if (d.type === 'session_meta' && d.payload && d.payload.cwd && repoRe.test(String(d.payload.cwd))) {
      s.matchedRepo = true;
    }
    const p = d.payload || d;
    if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      s.toolCalls++;
      const raw = String(p.arguments || p.input || '');
      const sm = raw.match(SKILL_PATH_RE);
      if (sm) s.skills.add(sm[1]);
      if ((p.name === 'exec_command' || p.name === 'shell_command') && INLINE_SCRIPT_RE.test(raw)) {
        s.inlineScripts++;
      }
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      const out = String(p.output || '');
      if (/Exit code: [1-9]|Process exited with code [1-9]|"exit_code":[1-9]/i.test(out)) s.toolErrors++;
      if (/block-visible-launch|Blocked \(/i.test(out)) s.hookBlocks++;
    }
  }
  return s;
}

function parseAntigravity(filePath, repoRe) {
  const brainDir = path.basename(path.dirname(path.dirname(path.dirname(filePath))));
  const s = emptySession('antigravity', brainDir.slice(0, 8));
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    const d = safeJson(line);
    if (!d) continue;
    if (!s.matchedRepo && typeof d.content === 'string' && repoRe.test(d.content)) s.matchedRepo = true;
    if (d.type === 'PLANNER_RESPONSE' && Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        s.toolCalls++;
        const raw = JSON.stringify(tc || {});
        if (!s.matchedRepo && repoRe.test(raw)) s.matchedRepo = true;
        const sm = raw.match(SKILL_PATH_RE);
        if (sm) s.skills.add(sm[1]);
        if (INLINE_SCRIPT_RE.test(raw)) s.inlineScripts++;
      }
    } else if (d.type === 'GENERIC' && typeof d.content === 'string') {
      if (/Command exited with code [1-9]|Encountered error in tool execution/i.test(d.content)) s.toolErrors++;
      if (/block-visible-launch|Blocked \(/i.test(d.content)) s.hookBlocks++;
    }
  }
  return s;
}

function median(nums) {
  if (!nums.length) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function summarize(sessions) {
  const byProvider = {};
  const skills = {};
  for (const s of sessions) {
    const p = (byProvider[s.provider] ||= {
      sessions: 0,
      toolCalls: [],
      totalTools: 0,
      totalErrors: 0,
      hookBlocks: 0,
      inlineScripts: 0,
      over100: 0,
    });
    p.sessions++;
    p.toolCalls.push(s.toolCalls);
    p.totalTools += s.toolCalls;
    p.totalErrors += s.toolErrors;
    p.hookBlocks += s.hookBlocks;
    p.inlineScripts += s.inlineScripts;
    if (s.toolCalls > 100) p.over100++;
    for (const sk of s.skills) skills[sk] = (skills[sk] || 0) + 1;
  }
  const providers = {};
  for (const [k, v] of Object.entries(byProvider)) {
    providers[k] = {
      sessions: v.sessions,
      medianTools: median(v.toolCalls),
      maxTools: v.toolCalls.length ? Math.max(...v.toolCalls) : 0,
      over100Tools: v.over100,
      totalTools: v.totalTools,
      errorRatePct: v.totalTools ? +((100 * v.totalErrors) / v.totalTools).toFixed(1) : 0,
      hookBlocks: v.hookBlocks,
      inlineScripts: v.inlineScripts,
    };
  }
  const heaviest = [...sessions]
    .sort((a, b) => b.toolCalls - a.toolCalls)
    .slice(0, 5)
    .map((s) => ({
      provider: s.provider,
      id: s.id,
      toolCalls: s.toolCalls,
      toolErrors: s.toolErrors,
      hookBlocks: s.hookBlocks,
      inlineScripts: s.inlineScripts,
    }));
  return { totalSessions: sessions.length, providers, skills, heaviest };
}

function scan({ home = os.homedir(), repo = path.basename(process.cwd()), days = 14, limit = 40 } = {}) {
  const cutoff = Date.now() - days * 86400 * 1000;
  const repoRe = new RegExp(repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const sessions = [];

  const claudeDir = path.join(home, '.claude', 'projects');
  const claudeFiles = walkJsonl(claudeDir, 2, (fp) => repoRe.test(path.basename(path.dirname(fp))))
    .filter((f) => f.mtime >= cutoff)
    .slice(0, limit);
  for (const f of claudeFiles) sessions.push(parseClaude(f.path, repoRe));

  const codexDir = path.join(home, '.codex', 'sessions');
  const codexFiles = walkJsonl(codexDir, 5, () => true)
    .filter((f) => f.mtime >= cutoff)
    .slice(0, limit * 2);
  let codexKept = 0;
  for (const f of codexFiles) {
    if (codexKept >= limit) break;
    const s = parseCodex(f.path, repoRe);
    if (s.matchedRepo) {
      sessions.push(s);
      codexKept++;
    }
  }

  const agyDir = path.join(home, '.t3', 'userdata', 'providers', 'antigravity');
  const agyFiles = walkJsonl(agyDir, 6, (fp, name) => name === 'transcript.jsonl' && fp.includes('brain'))
    .filter((f) => f.mtime >= cutoff)
    .slice(0, limit * 2);
  let agyKept = 0;
  for (const f of agyFiles) {
    if (agyKept >= limit) break;
    const s = parseAntigravity(f.path, repoRe);
    if (s.matchedRepo) {
      sessions.push(s);
      agyKept++;
    }
  }

  return summarize(sessions);
}

function formatText(report, opts) {
  const lines = [`Harness Transcript Scan (repo=${opts.repo}, last ${opts.days}d, total=${report.totalSessions} sessions)`, ''];
  lines.push('Provider     | Sessions | Med tools | Max tools | >100 tools | Err % | Hook blocks | Inline scripts');
  lines.push('-------------|----------|-----------|-----------|------------|-------|-------------|---------------');
  for (const [name, p] of Object.entries(report.providers)) {
    lines.push(
      `${name.padEnd(12)} | ${String(p.sessions).padStart(8)} | ${String(p.medianTools).padStart(9)} | ` +
      `${String(p.maxTools).padStart(9)} | ${String(p.over100Tools).padStart(10)} | ` +
      `${String(p.errorRatePct).padStart(5)} | ${String(p.hookBlocks).padStart(11)} | ${String(p.inlineScripts).padStart(14)}`,
    );
  }
  const skillList = Object.entries(report.skills).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}(${v})`).join(', ');
  lines.push('', `Skills loaded: ${skillList || '(none)'}`);
  if (report.heaviest.length) {
    lines.push('', 'Heaviest sessions:');
    for (const h of report.heaviest) {
      lines.push(`  [${h.provider}] ${h.id}: ${h.toolCalls} tools, ${h.toolErrors} errs, ${h.hookBlocks} hook blocks, ${h.inlineScripts} inline scripts`);
    }
  }
  return lines.join('\n') + '\n';
}

function parseArgs(argv) {
  const opts = { repo: path.basename(process.cwd()), days: 14, limit: 40, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if (a === '--days' && argv[i + 1]) opts.days = Number(argv[++i]) || 14;
    else if (a === '--limit' && argv[i + 1]) opts.limit = Number(argv[++i]) || 40;
  }
  return opts;
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const report = scan(opts);
  process.stdout.write(opts.json ? JSON.stringify(report, null, 2) + '\n' : formatText(report, opts));
}

module.exports = { formatText, parseAntigravity, parseClaude, parseCodex, scan, summarize };
