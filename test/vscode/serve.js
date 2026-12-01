'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { HiddenCode, ROOT, OUT, sleep, pathWithoutFfmpeg, NO_SEARCH } = require('./hidden');
const { registerWarmOwner } = require('../lib/vscode_lock');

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

function canAttach(warm, workspace) {
  if (path.normalize(warm.workspace).toLowerCase() !== path.normalize(workspace).toLowerCase()) return false;
  const previous = read(state);
  return previous?.owner === warm.pid && alive(previous.pid) && !read(request)?.stop;
}

async function acquire(code, {
  readState = () => read(state), writeLease = (lease) => write(request, lease),
  isAlive = alive, attach = (profile) => HiddenCode.attach(profile), start = startOwner,
} = {}) {
  const previous = readState();
  if (isAlive(previous?.owner) && previous.code.exe === code.exe && isAlive(previous.pid)) {
    const token = randomUUID();
    writeLease({ client: process.pid, owner: previous.owner, token });
    for (const deadline = Date.now() + 5000; Date.now() < deadline && isAlive(previous.owner);) {
      const current = readState();
      if (current?.owner === previous.owner && current.token === token && isAlive(current.pid)) {
        return attach(current);
      }
      await sleep(100);
    }
  }
  return start(code, previous?.owner);
}

async function startOwner(code, owner) {
  await stop({ pid: owner, request });
  const lease = { client: process.pid, code, token: randomUUID(), deadline: Date.now() + 60000 };
  write(request, lease);
  const child = spawn(process.execPath, [__filename], { detached: true, stdio: 'ignore', windowsHide: true });
  const exited = new Promise((resolve) => {
    child.once('exit', resolve);
    child.once('error', resolve);
  });
  child.unref();
  try {
    registerWarmOwner(child.pid, request, ROOT, code.exe);
    write(request, { ...lease, owner: child.pid });
    while (Date.now() < lease.deadline && alive(child.pid)) {
      const current = read(state);
      if (current?.owner === child.pid && current.token === lease.token) return HiddenCode.attach(current);
      await sleep(150);
    }
    throw new Error('hidden VS Code serve process did not become ready');
  } catch (error) {
    child.ref();
    await stop({ pid: child.pid, request });
    await exited;
    throw error;
  }
}

async function stop(warm = { pid: read(state)?.owner, request }) {
  if (!alive(warm.pid)) return;
  write(warm.request, { stop: true });
  for (const deadline = Date.now() + 15000; alive(warm.pid) && Date.now() < deadline;) await sleep(150);
  if (alive(warm.pid)) throw new Error('hidden VS Code serve process did not stop');
}

async function serve() {
  let lease = read(request);
  while (lease && !lease.owner && !lease.stop && alive(lease.client) && Date.now() < lease.deadline) {
    await sleep(50);
    lease = read(request);
  }
  if (lease?.owner !== process.pid || Date.now() >= lease.deadline) return;
  const { code, deadline } = lease;
  const vs = new HiddenCode({ code, tag: 'vpe3-serve', trustedInput: true, env: { PATH: pathWithoutFfmpeg(), ...NO_SEARCH } });
  let startup;
  try {
    const ready = (async () => {
      await vs.start([], Math.max(1, deadline - Date.now()));
      await vs.waitLog(/activated: module load/, { timeout: Math.max(1, deadline - Date.now()) });
    })();
    const cancelled = new Promise((_, reject) => {
      startup = setInterval(() => {
        const current = read(request);
        if (Date.now() >= deadline || current?.stop || current?.owner !== process.pid || !alive(current?.client)) {
          reject(new Error('hidden VS Code startup cancelled'));
        }
      }, 100);
    });
    await Promise.race([ready, cancelled]);
    clearInterval(startup);
    if (Date.now() >= deadline || read(request)?.owner !== process.pid) return;
    const profile = { owner: process.pid, code, pid: vs.pid, desktop: vs.desktop, user: vs.user,
      dir: vs.dir, ext: vs.ext, work: vs.work, log: vs.log, envMain: vs.envMain, envCli: vs.envCli };
    let token = lease.token;
    write(state, { ...profile, token });
    let last = Date.now();
    while (alive(vs.pid)) {
      const current = read(request);
      if (current?.stop) break;
      if (current?.owner === process.pid && alive(current.client)) {
        last = Date.now();
        if (current.token !== token) {
          token = current.token;
          write(state, { ...profile, token });
        }
      }
      if (Date.now() - last >= idleMs) break;
      await sleep(250);
    }
  } finally {
    clearInterval(startup);
    await vs.stop();
    if (read(state)?.owner === process.pid) fs.rmSync(state, { force: true });
  }
}

if (require.main === module) serve().catch(() => { process.exitCode = 1; });
module.exports = { acquire, canAttach, stop };
