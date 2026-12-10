import { join, resolve } from 'node:path';
import { searchForWorkspaceRoot } from 'vite';
import { describe, expect, it } from 'vitest';
import { resolveConfig } from 'vitest/node';

const REPO = resolve(__dirname, '..', '..');

// Vitest's FileSystemModuleCache default: <vite workspace root>/node_modules/.vitest-cache. The root package.json
// declares `workspaces`, so the workspace root of ui/ is the repo root too.
async function fsModuleCacheDir(root: string, config: string): Promise<string> {
  const vite = await resolveConfig({ root, config });
  return resolve(
    vite.test?.fsModuleCachePath ?? join(searchForWorkspaceRoot(vite.root), 'node_modules', '.vitest-cache'),
  );
}

describe('Vitest fs module caches', () => {
  it('gives the root and the ui/ runs, which verify:fast starts in parallel, different cache directories', async () => {
    const dirs = await Promise.all([
      fsModuleCacheDir(REPO, join(REPO, 'config', 'vitest.config.mts')),
      fsModuleCacheDir(join(REPO, 'ui'), join(REPO, 'ui', 'vitest.config.ts')),
    ]);
    expect(dirs[0]).not.toBe(dirs[1]);
  });
});
