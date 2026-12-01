'use strict';
// A misbehaving child for the process runner tests: node process_child.js <mode> <pid file>.
// With a pid file it writes "<pid> <counter>" to <pid file>.beat while it lives (a stable file means it is gone,
// which a reused PID cannot fake), and "<pid> <time>" to <pid file> once ready.
const fs = require('fs');
const { spawn } = require('child_process');

const [mode, pidFile] = process.argv.slice(2);
if (mode === 'ignore-term' || mode === 'grandchild-hang') process.on('SIGTERM', () => {});
let beats = 0;
const beat = () => { if (pidFile) fs.writeFileSync(`${pidFile}.beat`, `${process.pid} ${++beats}`); };
beat();
const forever = () => setInterval(beat, 100);
const ready = () => {
  if (!pidFile) return;
  fs.writeFileSync(`${pidFile}.tmp`, `${process.pid} ${Date.now()}`);
  fs.renameSync(`${pidFile}.tmp`, pidFile);
};
// Windows: libuv's job object kills a node child's children with it; break away like a non-node parent would.
function grandchild(then) {
  const file = `${pidFile}.grandchild`;
  spawn(process.execPath, [__filename, 'ignore-term', file],
    { stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform === 'win32', windowsHide: true });
  const wait = setInterval(() => { if (fs.existsSync(file)) { clearInterval(wait); then(); } }, 20);
}

switch (mode) {
  case 'echo':
    process.stdout.write('out ✓');
    process.stderr.write('err');
    process.exitCode = 3;
    break;
  case 'stdin':
    process.stdin.on('data', () => {});
    process.stdin.on('end', () => process.exit(0));
    ready();
    break;
  case 'ignore-term':
    forever();
    ready();
    break;
  case 'grandchild-exit':
    grandchild(() => { ready(); process.stdout.write('parent done'); process.exit(0); });
    break;
  case 'grandchild-hang':
    forever();
    grandchild(ready);
    break;
  case 'flood':
    process.stdout.write('x'.repeat(1 << 20));
    forever();
    break;
  default:
    throw new Error(`unknown mode ${mode}`);
}
