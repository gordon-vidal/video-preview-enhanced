#!/usr/bin/env node
'use strict';
// Fails on broken relative Markdown links in tracked *.md files, and on backticked repo paths (`src/...`,
// `tools/...`, ...) in AGENTS.md and project skills that no longer exist, so a rename cannot leave agents stale.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const slug = (h) => h.toLowerCase().replace(/<[^>]+>/g, '').replace(/[`*_~]/g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s/g, '-');
const PATH_ROOTS = ['src', 'media', 'tools', 'config', 'docs', 'test', 'policy', 'ui', 'build'];
const BACKTICK_PATH = new RegExp(`\`((?:${PATH_ROOTS.join('|')})/[^\`\\s]*)\``, 'g');
const isPathChecked = (f) => f === 'AGENTS.md' || (f.startsWith('.agents/skills/') && f.endsWith('.md'));

/** @param {string} root @returns {string[]} */
function trackedMarkdown(root) {
  return execFileSync('git', ['ls-files', '-z', '*.md'], { cwd: root }).toString('utf8').split('\0').filter(Boolean)
    .filter((f) => !f.startsWith('test/media/') && !f.startsWith('.claude/worktrees/'));
}

/** @param {string} root @param {string[]} paths @returns {Set<string>} the git-ignored (generated) ones */
function gitIgnored(root, paths) {
  if (!paths.length) return new Set();
  try {
    const out = execFileSync('git', ['check-ignore', '--no-index', '--stdin', '-z'], { cwd: root, input: paths.join('\0') + '\0', stdio: ['pipe', 'pipe', 'ignore'] });
    return new Set(out.toString('utf8').split('\0').filter(Boolean));
  } catch {
    return new Set();
  }
}

/** @param {string} text @param {(line: string, lineNo: number) => void} visit lines outside fenced code blocks */
function eachProseLine(text, visit) {
  let fence = false;
  text.split(/\r?\n/).forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; return; }
    if (!fence) visit(line, i + 1);
  });
}

/** @param {string} root @param {string[]} files repo-relative Markdown files @returns {string[]} problems */
function checkLinks(root, files) {
  const anchorCache = new Map();
  const anchors = (file) => {
    if (!anchorCache.has(file)) {
      const set = new Set();
      eachProseLine(fs.readFileSync(file, 'utf8'), (line) => {
        const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
        if (m) set.add(slug(m[1]));
      });
      anchorCache.set(file, set);
    }
    return anchorCache.get(file);
  };

  const problems = [];
  const missingPaths = [];
  for (const f of files) {
    eachProseLine(fs.readFileSync(path.join(root, f), 'utf8'), (line, n) => {
      const text = line.replace(/`[^`]*`/g, '');
      for (const m of text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
        const target = m[1];
        if (/^(https?:|mailto:|vscode:|command:|data:|\/\/)/i.test(target)) continue;
        const [rel, hash] = target.split('#');
        const abs = rel ? path.resolve(root, path.dirname(f), decodeURI(rel)) : path.join(root, f);
        if (rel && !fs.existsSync(abs)) { problems.push(`${f}:${n}: missing file ${target}`); continue; }
        if (hash && abs.endsWith('.md') && fs.statSync(abs).isFile() && !anchors(abs).has(hash.toLowerCase()))
          problems.push(`${f}:${n}: missing anchor ${target}`);
      }
      if (!isPathChecked(f)) return;
      for (const m of line.matchAll(BACKTICK_PATH)) {
        const ref = m[1].replace(/#.*$/, '').replace(/:\d+(?::\d+)?$/, '');
        if (/[*<>{}$]/.test(ref)) continue;
        if (!fs.existsSync(path.join(root, ref))) missingPaths.push({ where: `${f}:${n}`, ref });
      }
    });
  }
  const generated = gitIgnored(root, missingPaths.map((p) => p.ref));
  for (const { where, ref } of missingPaths) if (!generated.has(ref)) problems.push(`${where}: missing path \`${ref}\``);
  return problems;
}

if (require.main === module) {
  const root = path.join(__dirname, '..');
  const files = trackedMarkdown(root);
  const problems = checkLinks(root, files);
  if (problems.length) {
    console.error(`Broken Markdown links or paths (${problems.length}):\n${problems.join('\n')}`);
    process.exit(1);
  }
  console.log(`link check: ${files.length} Markdown files ok`);
}

module.exports = { checkLinks };
