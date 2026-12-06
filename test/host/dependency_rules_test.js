'use strict';
// The layer rules in .dependency-cruiser.cjs bite: a throwaway tree with one forbidden import per rule fails exactly
// that rule, and the allowed imports next to them pass.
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
  const ruleSet = require(path.join(ROOT, '.dependency-cruiser.cjs'));
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const result = await cruise(['media'], { ruleSet, validate: true, doNotFollow: ruleSet.options.doNotFollow });
    return result.output.summary.violations.map((v) => `${v.from} -> ${v.rule.name}`).sort();
  } finally {
    process.chdir(cwd);
  }
}

test('each layer rule fails its own forbidden import and nothing else', async () => {
  const got = await violations();
  const want = [
    'media/platform/bad-root.ts -> cores-no-composition-root',
    'media/platform/bad-root.ts -> platform-core-pure-imports',
    'media/session/bad-root.ts -> cores-no-composition-root',
    'media/session/bad-root.ts -> session-core-pure-imports',
    'media/session/bad-view.ts -> session-core-pure-imports',
    'media/ui/bad-platform-barrel.ts -> views-no-vscode-host-impl',
    'media/ui/bad-platform-impl.ts -> views-no-vscode-host-impl',
    'media/ui/bad-root.ts -> views-no-composition-root',
    'media/ui/bad-session-impl.ts -> views-no-vscode-host-impl',
    'media/ui/bad-session-impl.ts -> views-session-types-only',
  ];
  assert.deepEqual(got, want);
});
