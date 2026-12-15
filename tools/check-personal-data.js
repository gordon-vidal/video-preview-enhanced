#!/usr/bin/env node
'use strict';
// A line containing the marker "personal-data-ok" is allowed on purpose.
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..');
const LOCAL_PATTERNS = '.private-context/personal-patterns.json';
const PLACEHOLDER = /^(<.*>|\.\.\.|%.*%|\$.*|\{.*\}|user|users|username|you|me|name|yourname|your-name|example|runner|runneradmin|public|default|vscode|node|ubuntu|root|linuxbrew|x|foo|bar|u|web_user)$/i;
const checks = [
  { what: 'Windows home path', re: /[A-Za-z]:[\\/]+Users[\\/]+([^\\/\s"'`)<>*:]+)/g },
  { what: 'Unix home path', re: /(?:^|[\s"'`(=:])\/(?:home|Users)\/([^/\s"'`)<>*:]+)/g },
];
// `allow`: exact tracked files (the run fails when one is no longer tracked) or folder prefixes ending in "/".
const PRIVATE_REFS = [
  { what: 'reference to private notes (use a public doc under docs/ or drop it)', re: /docs\/(?:notes|review)\//g,
    allow: ['AGENTS.md', 'tools/check-personal-data.js'] },
  { what: 'reference to .private-context/ outside the files that guard it', re: /\.private-context\b/g,
    allow: ['AGENTS.md', '.gitignore', '.vscodeignore', '.agents/skills/', 'tools/check-personal-data.js', 'test/host/personal_data_test.js'] },
];
const allowed = (allow, f) => allow.some((a) => (a.endsWith('/') ? f.startsWith(a) : f === a));
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const EMAIL_OK = /(@users\.noreply\.github\.com|noreply@|@example\.(com|org|net)$|@localhost)/i;
// Text up to an address that is URL userinfo: scheme://[user:]password@host (RFC 3986 userinfo chars only, excluding punctuation like quotes/commas/brackets).
const URL_USERINFO = /[a-z][a-z0-9+.-]*:\/\/[A-Za-z0-9._~%!$&*+=:-]*$/i;
const CODENAME_HASHES = new Set([
  '23815cea4c270ac7eb2bc6c1197bc3300f2245f991abc043333b78e88c5d0b01',
  '693b286515bd1dd00865e7b60e4e53556537bbe4b1cc90ab608d94eb7c56fdc6',
]);
const SKIP = /\.(png|jpe?g|gif|webp|ico|mp4|mkv|mov|avi|webm|wmv|flv|mxf|mpg|ogv|vob|wasm|woff2?|ttf|vsix|zip|gz|xz|bin|sub|idx|sup|sbv)$|(^|\/)package-lock\.json$|^media\/libav-vpe\//i;

const sha256 = (word) => crypto.createHash('sha256').update(word).digest('hex');

// Whole words and the camelCase parts of identifiers; the guard stores hashes so it never spells a codename out.
function wordsOf(text) {
  const out = [];
  for (const [token] of text.matchAll(/[A-Za-z0-9]+/g)) {
    out.push(token.toLowerCase());
    const parts = token.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|d+/g) || [];
    if (parts.length > 1) for (const p of parts) out.push(p.toLowerCase());
  }
  return out;
}

/** @param {string} root @returns {{words: Set<string>, patterns: RegExp[]}} extras from the git-ignored local file (words, regex sources) */
function loadLocalPatterns(root) {
  const none = { words: new Set(), patterns: [] };
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(path.join(root, LOCAL_PATTERNS), 'utf8')); } catch { return none; }
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : []);
  return {
    words: new Set(list(parsed.words).map((w) => w.toLowerCase())),
    patterns: list(parsed.patterns).map((p) => new RegExp(p, 'gi')),
  };
}

/** @param {string} text @param {{words: Set<string>, patterns: RegExp[]}} local @returns {string[]} what each hit is, without the matched text */
function codenameHits(text, local) {
  const hits = [];
  for (const w of wordsOf(text)) {
    const digest = sha256(w);
    if (CODENAME_HASHES.has(digest)) hits.push(`internal codename (sha256 ${digest.slice(0, 8)})`);
    else if (local.words.has(w)) hits.push('local private word');
  }
  for (const re of local.patterns) if (text.match(re)) hits.push('local private pattern');
  return hits;
}

/** @param {string} root @returns {{problems: string[], fileCount: number}} */
function findProblems(root) {
  const local = loadLocalPatterns(root);
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 1 << 26 })
    .toString('utf8').split('\0').filter(Boolean);
  const files = tracked.filter((f) => !SKIP.test(f));
  const problems = [];
  const trackedSet = new Set(tracked);
  for (const { allow } of PRIVATE_REFS) {
    for (const a of allow) if (!a.endsWith('/') && !trackedSet.has(a)) problems.push(`allowlist names an untracked file: ${a}`);
  }
  for (const f of files) {
    for (const what of codenameHits(f, local)) problems.push(`${f}: ${what} in the file name`);
    let text;
    try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    if (text.includes('\0')) continue;
    text.split(/\r?\n/).forEach((line, i) => {
      if (line.includes('personal-data-ok')) return;
      for (const { what, re } of checks) {
        for (const m of line.matchAll(re)) if (!PLACEHOLDER.test(m[1])) problems.push(`${f}:${i + 1}: ${what} "${m[0].trim()}"`);
      }
      for (const { what, re, allow } of PRIVATE_REFS) {
        if (!allowed(allow, f)) for (const m of line.matchAll(re)) problems.push(`${f}:${i + 1}: ${what} "${m[0]}"`);
      }
      for (const m of line.matchAll(EMAIL)) if (!EMAIL_OK.test(m[0]) && !URL_USERINFO.test(line.slice(0, m.index))) problems.push(`${f}:${i + 1}: e-mail address "${m[0]}"`);
      for (const what of codenameHits(line, local)) problems.push(`${f}:${i + 1}: ${what}`);
    });
  }
  return { problems, fileCount: files.length };
}

if (require.main === module) {
  const { problems, fileCount } = findProblems(REPO_ROOT);
  if (problems.length) {
    console.error(`Personal data in tracked files (${problems.length}):\n${problems.join('\n')}`);
    console.error('Use a placeholder (<user>, you@example.com) or remove it. AGENTS.md: "Rules".');
    process.exit(1);
  }
  console.log(`personal-data check: ${fileCount} files clean`);
}

module.exports = { codenameHits, findProblems, loadLocalPatterns, sha256, wordsOf };
