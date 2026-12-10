#!/usr/bin/env node
'use strict';
// Fails on broken relative Markdown links and anchors in tracked *.md files. Backticked repo paths and commands are
// tools/check-doc-refs.js.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const slug = (h) => h.toLowerCase().replace(/<[^>]+>/g, '').replace(/[`*_~]/g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s/g, '-');

/** @param {string} root @returns {string[]} */
function trackedMarkdown(root) {
  return execFileSync('git', ['ls-files', '-z', '*.md'], { cwd: root }).toString('utf8').split('\0').filter(Boolean)
    .filter((f) => !f.startsWith('test/media/') && !f.startsWith('.claude/worktrees/'));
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
    });
  }
  return problems;
}

if (require.main === module) {
  const root = path.join(__dirname, '..');
  const files = trackedMarkdown(root);
  const problems = checkLinks(root, files);
  if (problems.length) {
    console.error(`Broken Markdown links (${problems.length}):\n${problems.join('\n')}`);
    process.exit(1);
  }
  console.log(`link check: ${files.length} Markdown files ok`);
}

module.exports = { checkLinks };
