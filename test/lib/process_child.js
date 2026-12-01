'use strict';
// A misbehaving child for the process runner tests: node process_child.js <mode> <pid file>.
const fs = require('fs');
const { spawn } = require('child_process');

const [mode, pidFile] = process.argv.slice(2);
const forever = () => setInterval(() => {}, 1000);
const ignoreTerm = () => process.on('SIGTERM', () => {});
// Windows: libuv's job object kills a node child's children with it; break away like a non-node parent would.
const grandchild = () => spawn(process.execPath, [__filename, 'ignore-term', `${pidFile}.grandchild`],
  { stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform === 'win32', windowsHide: true });

if (pidFile) fs.writeFileSync(`${pidFile}.tmp`, String(process.pid));
const ready = () => { if (pidFile) fs.renameSync(`${pidFile}.tmp`, pidFile); };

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
    ignoreTerm();
    forever();
    ready();
    break;
  case 'grandchild-exit':
    grandchild().on('spawn', () => { ready(); process.stdout.write('parent done'); process.exit(0); });
    break;
  case 'grandchild-hang':
    ignoreTerm();
    forever();
    grandchild().on('spawn', ready);
    break;
  case 'flood':
    process.stdout.write('x'.repeat(1 << 20));
    forever();
    break;
  default:
    throw new Error(`unknown mode ${mode}`);
}
