import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const MOCK = fileURLToPath(new URL('../host/mock_vscode.js', import.meta.url));
const run = promisify(execFile);

/** A host test process: loads the extension through the mock, leaves a build in its storage and prints the folder. */
async function hostTestProcess(): Promise<string> {
  const script = [
    `const { load } = require(${JSON.stringify(MOCK)});`,
    'const fs = require("node:fs"); const path = require("node:path");',
    'const h = load();',
    'const dir = h.context.globalStorageUri.fsPath;',
    'fs.mkdirSync(path.join(dir, "ffmpeg-builds", "b1"), { recursive: true });',
    'fs.writeFileSync(path.join(dir, "ffmpeg-builds", "b1", "ffmpeg"), "x");',
    'process.stdout.write(dir);',
    'h.dispose();',
    'process.exit(0);',
  ].join('\n');
  const { stdout } = await run(process.execPath, ['-e', script], { windowsHide: true });
  return stdout;
}

describe('mock vscode extension storage', () => {
  it('gives two test processes running at once different storage folders under the OS temp folder', async () => {
    const [a, b] = await Promise.all([hostTestProcess(), hostTestProcess()]);
    expect(a).not.toBe(b);
    expect(path.dirname(a ?? '')).toBe(os.tmpdir());
    expect(path.dirname(b ?? '')).toBe(os.tmpdir());
  });

  it('removes the storage folder and the builds in it when the test process exits', async () => {
    const dir = await hostTestProcess();
    expect(path.isAbsolute(dir ?? '')).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
  });
});
