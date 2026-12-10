import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

describe('TypeScript toolchain', () => {
  // Two top-level packages declare a tsc bin (@typescript/native and the TS 6 API's @typescript/old); npm picks one.
  it('runs TypeScript 7 as the tsc that npm scripts and Vitest typecheck call', () => {
    const bin = join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
    const run = spawnSync(`"${bin}" -v`, { cwd: ROOT, encoding: 'utf8', shell: true, windowsHide: true });
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toMatch(/^Version 7\.\d+\.\d+/);
  });

  // typescript@7.0 exports only its version, so dependency-cruiser silently stops parsing .ts imports.
  it('keeps require("typescript") off TypeScript 7.0, which has no compiler API', () => {
    const ts = createRequire(join(ROOT, 'package.json'))('typescript') as { version: string; createProgram?: unknown };
    expect(typeof ts.createProgram).toBe('function');
    expect(ts.version).not.toMatch(/^7\.0\./);
  });
});
