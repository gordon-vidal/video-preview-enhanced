'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { HiddenCode, OUT, sleep, pathWithoutFfmpeg } = require('./hidden');

const state = path.join(OUT, 'hidden-serve.json');
const request = path.join(OUT, 'hidden-serve-request.json');
const idleMs = 120000;

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function write(file, value) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value));
  fs.renameSync(file + '.tmp', file);
}

async function acquire(code) {
  write(request, { client: process.pid, code });
  const previous = read(state);
  if (alive(previous?.owner) && previous.code.exe === code.exe && alive(previous.pid)) {
    return HiddenCode.attach(previous);
  }
  if (alive(previous?.owner)) await stop();
  write(request, { client: process.pid, code });
  const child = spawn(process.execPath, [__filename], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  for (const deadline = Date.now() + 60000; Date.now() < deadline && alive(child.pid);) {
    const current = read(state);
    if (current?.owner === child.pid) return HiddenCode.attach(current);
    await sleep(150);
  }
  throw new Error('hidden VS Code serve process did not become ready');
}

async function stop() {
  const owner = read(state)?.owner;
  if (!alive(owner)) return;
  write(request, { stop: true });
  for (const deadline = Date.now() + 15000; alive(owner) && Date.now() < deadline;) await sleep(150);
  if (alive(owner)) throw new Error('hidden VS Code serve process did not stop');
}

async function serve() {
  const { code } = read(request);
  const vs = new HiddenCode({ code, tag: 'vpe3-serve', trustedInput: true, env: { PATH: pathWithoutFfmpeg() } });
  try {
    await vs.start();
    await vs.waitLog(/activated: module load/, { timeout: 45000 });
    write(state, { owner: process.pid, code, pid: vs.pid, desktop: vs.desktop, user: vs.user,
      dir: vs.dir, ext: vs.ext, work: vs.work, log: vs.log, envMain: vs.envMain, envCli: vs.envCli });
    let last = Date.now();
    while (alive(vs.pid)) {
      const lease = read(request);
      if (lease?.stop) break;
      if (alive(lease?.client)) last = Date.now();
      if (Date.now() - last >= idleMs) break;
      await sleep(250);
    }
  } finally {
    if (read(state)?.owner === process.pid) fs.rmSync(state, { force: true });
    await vs.stop();
  }
}

if (require.main === module) serve().catch(() => { process.exitCode = 1; });
module.exports = { acquire, stop };
