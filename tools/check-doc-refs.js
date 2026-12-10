#!/usr/bin/env node
'use strict';
// Fails when AGENTS.md, a project skill or a doc under docs/ names a repo path, an `npm run` script or a
// `node <file>` command that no longer exists, so a rename cannot leave agents and readers stale.
//   node tools/check-doc-refs.js
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOTS = ['src', 'media', 'ui', 'apps', 'tools', 'test', 'config', 'policy', 'docs', '.agents', '.github', '.githooks', 'build'];
const ROOT_ALT = ROOTS.map((r) => r.replace('.', '\\.')).join('|');
const SPAN_PATH = new RegExp(`^(?:\\./)?((?:${ROOT_ALT})/\\S*)$`);
const NODE_CMD = new RegExp(`(?:^|[\\s;&|(])node\\s+(?:\\./)?((?:${ROOT_ALT})/[^\\s\`'"]*)`, 'g');
const NPM_CMD = /(?:^|[\s;&|(])npm((?:\s+--prefix(?:=|\s+)\S+)?)\s+(?:run(?:-script)?\s+([^\s`'"]+)|(test|start)(?![\w:-]))((?:\s+[^\s;&|`]+)*)/g;
const SHELL_FENCE = /^(?:|bash|sh|shell|zsh|console|powershell|pwsh|ps1|ps|cmd|bat)$/i;
const PLACEHOLDER = /[*?<>{}[\]$|]|\.\.\.|(?:^|\/)(?:X+|N{2,})(?=[./-]|$)/;
const TRAILING = /[.,;:)!]+$/;

/** @param {string} f repo-relative @returns {boolean} */
const isScanned = (f) => f.endsWith('.md') && (f === 'AGENTS.md' || f.startsWith('.agents/skills/') || f.startsWith('docs/'));

/** @param {string} root @returns {string[]} tracked Markdown files the check owns */
function docFiles(root) {
  return execFileSync('git', ['ls-files', '-z', '--', 'AGENTS.md', '.agents/skills', 'docs'], { cwd: root })
    .toString('utf8').split('\0').filter(isScanned);
}

/**
 * An accepted, superseded or deprecated ADR records the tree as it was when the maintainer signed it off; only a
 * `Proposed` one still describes files that must exist.
 * @param {string} f @param {string} text @returns {boolean}
 */
function isFrozenRecord(f, text) {
  if (!/^docs\/adr\/\d{4}-[^/]+\.md$/.test(f)) return false;
  const status = /^\s*-\s*\*\*Status:\*\*\s*(\S+)/m.exec(text);
  return !status || !/^Proposed/i.test(status[1]);
}

/** @param {string} raw @returns {string | null} the repo path a reference names, or null when it is a placeholder */
function cleanPath(raw) {
  const ref = raw.replace(/#.*$/, '').replace(TRAILING, '').replace(/:\d+(?:[:-]\d+)?$/, '').replace(TRAILING, '');
  if (!ref || PLACEHOLDER.test(ref)) return null;
  return ref;
}

/**
 * @typedef {{ where: string, kind: 'path' | 'script' | 'npm', ref: string, detail?: string }} Ref
 * @param {string} f @param {string} text @returns {Ref[]} references found in one document
 */
function refsIn(f, text) {
  /** @type {Ref[]} */
  const refs = [];
  /** @param {string} where @param {string} code */
  const commands = (where, code) => {
    for (const m of code.matchAll(NODE_CMD)) {
      const ref = cleanPath(m[1]);
      if (ref) refs.push({ where, kind: 'script', ref });
    }
    for (const m of code.matchAll(NPM_CMD)) {
      const script = (m[2] || m[3]).replace(TRAILING, '');
      if (!script || script.startsWith('-') || PLACEHOLDER.test(script)) continue;
      const prefix = /--prefix(?:=|\s+)(\S+)/.exec(`${m[1]} ${m[4]}`);
      refs.push({ where, kind: 'npm', ref: script, detail: prefix ? prefix[1].replace(/^\.\//, '').replace(/\/$/, '') : '' });
    }
  };
  /** @type {{ marker: string, shell: boolean } | null} */
  let fence = null;
  text.split(/\r?\n/).forEach((line, i) => {
    const where = `${f}:${i + 1}`;
    const marker = /^\s*(```+|~~~+)\s*([\w-]*)/.exec(line);
    if (marker && !fence) {
      fence = { marker: marker[1], shell: SHELL_FENCE.test(marker[2]) };
      return;
    }
    if (marker && fence && marker[1].startsWith(fence.marker) && !marker[2]) {
      fence = null;
      return;
    }
    if (fence) {
      if (fence.shell) commands(where, line);
      return;
    }
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const span = m[1].trim();
      const asPath = SPAN_PATH.exec(span);
      if (asPath) {
        const ref = cleanPath(asPath[1]);
        if (ref) refs.push({ where, kind: 'path', ref });
      } else {
        commands(where, span);
      }
    }
  });
  return refs;
}

/** @param {string} root @param {string[]} paths @returns {Set<string>} the git-ignored (generated) ones */
function gitIgnored(root, paths) {
  if (!paths.length) return new Set();
  try {
    const out = execFileSync('git', ['check-ignore', '--no-index', '--stdin', '-z'],
      { cwd: root, input: `${paths.join('\0')}\0`, stdio: ['pipe', 'pipe', 'ignore'] });
    return new Set(out.toString('utf8').split('\0').filter(Boolean));
  } catch {
    return new Set();
  }
}

/** @param {string} root @param {string[]} files repo-relative Markdown files @returns {string[]} problems */
function checkDocRefs(root, files) {
  /** @type {Map<string, Set<string> | null>} */
  const scriptsByDir = new Map();
  /** @param {string} dir @returns {Set<string> | null} */
  const scripts = (dir) => {
    if (!scriptsByDir.has(dir)) {
      const file = path.join(root, dir, 'package.json');
      scriptsByDir.set(dir, fs.existsSync(file) ? new Set(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).scripts || {})) : null);
    }
    return scriptsByDir.get(dir) ?? null;
  };

  /** @type {{ where: string, line: string, ref?: string }[]} */
  const problems = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    if (isFrozenRecord(f, text)) continue;
    for (const { where, kind, ref, detail } of refsIn(f, text)) {
      if (kind === 'npm') {
        const dir = detail || '.';
        const known = scripts(dir);
        const pkg = dir === '.' ? 'package.json' : `${dir}/package.json`;
        if (!known) problems.push({ where, line: `${where}: missing ${pkg} for \`npm run ${ref}\`` });
        else if (!known.has(ref)) problems.push({ where, line: `${where}: missing npm script \`${ref}\` in ${pkg}` });
      } else if (!fs.existsSync(path.join(root, ref))) {
        const what = kind === 'script' ? `script \`node ${ref}\`` : `path \`${ref}\``;
        problems.push({ where, line: `${where}: missing ${what}`, ref });
      }
    }
  }
  const generated = gitIgnored(root, [...new Set(problems.flatMap((p) => (p.ref ? [p.ref] : [])))]);
  return problems.filter((p) => !p.ref || !generated.has(p.ref)).map((p) => p.line);
}

if (require.main === module) {
  const root = path.join(__dirname, '..');
  const files = docFiles(root);
  const problems = checkDocRefs(root, files);
  if (problems.length) {
    console.error(`Stale doc references (${problems.length}); fix the doc or the name:\n${problems.join('\n')}`);
    process.exit(1);
  }
  console.log(`doc refs: ${files.length} Markdown files ok`);
}

module.exports = { checkDocRefs, docFiles, refsIn };
