'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

/** @typedef {{ name: string, args: string[], cwd?: string }} Task */
/** @typedef {{ name: string, ok: boolean, ms: number, output: string }} TaskResult */
/** @typedef {(task: Task) => Promise<TaskResult>} TaskRunner */

/** @param {number} [cpus] */
function defaultConcurrency(cpus = os.cpus().length) {
  return Math.max(2, Math.min(6, cpus));
}

/** A package's bin script, run with `node` so neither a shell nor Windows `.cmd` shims are involved. */
function binScript(pkg, bin, root = ROOT) {
  const dir = path.join(root, 'node_modules', pkg);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const rel = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin && manifest.bin[bin];
  if (!rel) throw new Error(`${pkg} has no bin named ${bin}`);
  return path.join(dir, rel);
}

/** @param {Task} task @param {string} [cwd] @returns {Promise<TaskResult>} */
function runNode(task, cwd = ROOT) {
  const start = Date.now();
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let settled = false;
    /** @param {boolean} ok */
    const settle = (ok) => {
      if (settled) return;
      settled = true;
      resolve({ name: task.name, ok, ms: Date.now() - start, output: Buffer.concat(chunks).toString('utf8') });
    };
    const child = spawn(process.execPath, task.args, { cwd: task.cwd || cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    child.on('error', (err) => {
      chunks.push(Buffer.from(`${err.message}\n`));
      settle(false);
    });
    child.on('close', (code) => settle(code === 0));
  });
}

/**
 * Runs every task, never stopping at the first failure; results keep the order of `tasks`.
 * @param {Task[]} tasks @param {{ concurrency?: number, run?: TaskRunner }} [options] @returns {Promise<TaskResult[]>}
 */
async function runAll(tasks, { concurrency = defaultConcurrency(), run = (task) => runNode(task) } = {}) {
  /** @type {TaskResult[]} */
  const results = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const index = next++;
      const task = tasks[index];
      try {
        results[index] = await run(task);
      } catch (err) {
        results[index] = { name: task.name, ok: false, ms: 0, output: `${err && err.message ? err.message : err}\n` };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, tasks.length)) }, worker));
  return results;
}

/**
 * Prints one line per task, the full output of each failure and the wall time; returns the exit code.
 * @param {string} title @param {TaskResult[]} results @param {number} wallMs @param {(text: string) => void} write
 */
function report(title, results, wallMs, write) {
  const failed = results.filter((result) => !result.ok);
  for (const result of failed) {
    write(`\n---- ${result.name} failed ----\n${result.output.trimEnd()}\n`);
  }
  const width = Math.max(...results.map((result) => result.name.length), 0);
  write(`\n${title}\n`);
  for (const result of results) {
    write(`  ${result.ok ? 'ok  ' : 'FAIL'}  ${result.name.padEnd(width)}  ${String(result.ms).padStart(6)} ms\n`);
  }
  const verdict = failed.length ? `${failed.length} of ${results.length} failed` : `all ${results.length} passed`;
  write(`${verdict} in ${wallMs} ms wall time\n`);
  return failed.length ? 1 : 0;
}

module.exports = { binScript, defaultConcurrency, report, runAll, runNode };
