'use strict';
// The layer rules in config/dependency-cruiser.cjs bite: a throwaway tree with one forbidden import per rule, by value and
// by type, fails exactly that rule, and the allowed imports next to them (neutral contract types) pass.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-depcruise-'));
after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  finish('dependency rules: all tests ran');
});

/** Files of the throwaway tree: each importer names the rule it should break (or none). */
const TREE = {
  'media/session/VsCodePagePlatform.ts': 'export class VsCodePagePlatform {}\n',
  'media/session/PageSession.ts': 'export class PageSession {}\n',
  'media/platform/vscode-engine-host.ts': 'export class VsCodeEngineHost {}\n',
  'media/platform/engine-host.ts': 'export interface EngineHost { x: number }\nexport const NONE = 0;\n',
  'media/platform/index.ts': "export { VsCodeEngineHost } from './vscode-engine-host';\n",
  'media/page/UnifiedPage.ts': 'export class UnifiedPage {}\n',
  'media/ui/Shell.ts': 'export class Shell {}\n',
  'media/ui/bad-session-impl.ts': "import { VsCodePagePlatform } from '../session/VsCodePagePlatform';\nexport const a = VsCodePagePlatform;\n",
  'media/ui/bad-platform-impl.ts': "import { VsCodeEngineHost } from '../platform/vscode-engine-host';\nexport const b = VsCodeEngineHost;\n",
  'media/ui/bad-platform-barrel.ts': "import { VsCodeEngineHost } from '../platform';\nexport const c = VsCodeEngineHost;\n",
  'media/ui/bad-root.ts': "import { UnifiedPage } from '../page/UnifiedPage';\nexport const d = UnifiedPage;\n",
  'media/ui/good.ts': "import type { PageSession } from '../session/PageSession';\nimport { Shell } from './Shell';\n"
    + 'export const e = (s: PageSession): Shell => (s ? new Shell() : new Shell());\n',
  'media/session/bad-view.ts': "import { Shell } from '../ui/Shell';\nexport const f = Shell;\n",
  'media/session/bad-root.ts': "import { UnifiedPage } from '../page/UnifiedPage';\nexport const g = UnifiedPage;\n",
  'media/platform/bad-root.ts': "import { UnifiedPage } from '../page/UnifiedPage';\nexport const h = UnifiedPage;\n",
  'media/engine/bad-platform.ts': "import { NONE } from '../platform/engine-host';\nexport const p = NONE;\n",
  'media/engine/bad-core.ts': "import { readFileSync } from 'fs';\nexport const q = readFileSync;\n",
  'media/engine/good.ts': "import type { Cancel } from '../session/lifetime';\nexport type R = Cancel;\n",
  'media/session/lifetime.ts': 'export type Cancel = () => void;\n',
  'media/session/contracts.ts': 'export interface ISessionController { x: number }\n',
  'media/ui/bad-root-type.ts': "import type { UnifiedPage } from '../page/UnifiedPage';\nexport type J = UnifiedPage;\n",
  'media/ui/bad-platform-barrel-type.ts': "import type { VsCodeEngineHost } from '../platform';\n"
    + 'export type K = VsCodeEngineHost;\n',
  'media/ui/bad-session-impl-type.ts': "import type { VsCodePagePlatform } from '../session/VsCodePagePlatform';\n"
    + 'export type L = VsCodePagePlatform;\n',
  'media/session/bad-root-type.ts': "import type { UnifiedPage } from '../page/UnifiedPage';\nexport type M = UnifiedPage;\n",
  'media/session/index.ts': "export { VsCodePagePlatform } from './VsCodePagePlatform';\n",
  'media/ui/bad-session-barrel-type.ts': "import type { VsCodePagePlatform } from '../session';\n"
    + 'export type O = VsCodePagePlatform;\n',
  'media/ui/good-types.ts': "import type { ISessionController } from '../session/contracts';\n"
    + "import type { EngineHost } from '../platform/engine-host';\nexport type N = [ISessionController, EngineHost];\n",
  'media/page/good.ts': "import { VsCodePagePlatform } from '../session/VsCodePagePlatform';\n"
    + "import { VsCodeEngineHost } from '../platform';\nimport { Shell } from '../ui/Shell';\n"
    + 'export const i = [VsCodePagePlatform, VsCodeEngineHost, Shell];\n',
};

for (const [file, text] of Object.entries(TREE)) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, module: 'esnext' } }));

/** Each broken rule, as `from -> rule`, of the real rule set over the throwaway tree. */
async function violations() {
  const { cruise } = await import('dependency-cruiser');
  const ruleSet = require(path.join(ROOT, 'config', 'dependency-cruiser.cjs'));
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const result = await cruise(['media'], { ...ruleSet.options, ruleSet, validate: true });
    return result.output.summary.violations.map((v) => `${v.from} -> ${v.rule.name}`).sort();
  } finally {
    process.chdir(cwd);
  }
}

test('each layer rule fails its own forbidden import and nothing else', async () => {
  const got = await violations();
  const want = [
    'media/engine/bad-core.ts -> engine-core-pure-imports',
    'media/engine/bad-core.ts -> no-media-node-builtins',
    'media/engine/bad-platform.ts -> engine-core-pure-imports',
    'media/platform/bad-root.ts -> cores-no-composition-root',
    'media/platform/bad-root.ts -> platform-core-pure-imports',
    'media/session/bad-root.ts -> cores-no-composition-root',
    'media/session/bad-root-type.ts -> cores-no-composition-root',
    'media/session/bad-root-type.ts -> session-core-pure-imports',
    'media/session/bad-root.ts -> session-core-pure-imports',
    'media/session/bad-view.ts -> session-core-pure-imports',
    'media/ui/bad-platform-barrel-type.ts -> views-no-vscode-host-impl',
    'media/ui/bad-platform-barrel.ts -> views-no-vscode-host-impl',
    'media/ui/bad-platform-impl.ts -> views-no-vscode-host-impl',
    'media/ui/bad-root-type.ts -> views-no-composition-root',
    'media/ui/bad-root.ts -> views-no-composition-root',
    'media/ui/bad-session-barrel-type.ts -> views-no-vscode-host-impl',
    'media/ui/bad-session-impl-type.ts -> views-no-vscode-host-impl',
    'media/ui/bad-session-impl.ts -> views-no-vscode-host-impl',
    'media/ui/bad-session-impl.ts -> views-session-types-only',
  ];
  assert.deepEqual(got, want.sort());
});
