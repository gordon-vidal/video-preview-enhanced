'use strict';

const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const { BANNER, walk } = require('./host-js');

const read = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const isGenerated = (file) => fs.existsSync(file) && read(file).startsWith(BANNER);

/** @param {string} root @param {{ check?: boolean }} [options] @returns {string[]} problems */
function buildHost(root, { check = false } = {}) {
  const srcDir = path.join(root, 'src');
  const tsDir = path.join(srcDir, 'ts');
  const rel = (file) => path.relative(root, file).replace(/\\/g, '/');
  const sources = walk(tsDir, (name) => name.endsWith('.ts') && !name.endsWith('.d.ts'));
  // No bundling: each module compiles to its own file beside the hand-written ones, so imports between them resolve.
  const { outputFiles } = esbuild.buildSync({
    entryPoints: sources,
    outbase: tsDir,
    outdir: srcDir,
    write: false,
    platform: 'node',
    target: 'node18',
    format: 'cjs',
    banner: { js: BANNER },
  });
  const outputs = new Map(outputFiles.map((file) => [path.normalize(file.path), file.text]));
  const orphans = walk(srcDir, (name) => name.endsWith('.js'), (dir) => dir === tsDir)
    .filter((file) => !outputs.has(path.normalize(file)) && isGenerated(file));
  const problems = [];

  // Before writing: on a case-insensitive file system a case-only rename's orphan is the new output's file.
  for (const file of orphans) {
    if (check) problems.push(`${rel(file)} has no source in src/ts: run npm run build:host`);
    else fs.unlinkSync(file);
  }
  for (const [file, text] of outputs) {
    if (fs.existsSync(file) && !isGenerated(file)) {
      problems.push(`${rel(file)} is hand-written: delete it (and its line in tools/host-js-allowlist.txt) to port it to TypeScript`);
    } else if (check && (!fs.existsSync(file) || read(file) !== text)) {
      problems.push(`${rel(file)} is out of date: run npm run build:host`);
    } else if (!check) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  }
  return problems;
}

if (require.main === module) {
  const problems = buildHost(path.join(__dirname, '..'), { check: process.argv.includes('--check') });
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
}

module.exports = { buildHost };
