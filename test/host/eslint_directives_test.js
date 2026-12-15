'use strict';
process.env.TSESTREE_SINGLE_RUN = 'false';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ESLint, Linter } = require('eslint');
const tseslint = require('typescript-eslint');
const {
  SUPPRESSIONS_FILE, TEST_SHAPE_RULES, TRIPWIRE_ID, TRIPWIRE_RULES, complexityProcessor,
} = require('../../config/eslint-directives.cjs');
const { verifyTasks } = require('../../tools/verify-fast');

const ROOT = path.resolve(__dirname, '..', '..');
const CONFIG = path.join(ROOT, 'config', 'eslint.config.cjs');

const lintWith = (code) => new Linter({ cwd: ROOT }).verify(code, [{
  files: ['**/*.ts'],
  languageOptions: { parser: tseslint.parser },
  processor: complexityProcessor,
}], { filename: path.join(ROOT, 'm.ts') });

async function lintReal(code, file = path.join('ui', 'src', 'lib', 'directives-probe.ts')) {
  const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: CONFIG });
  const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, file) });
  return result.messages;
}

async function main() {
  const tripwireMessages = (code) => lintWith(code).filter((m) => m.ruleId === TRIPWIRE_ID);
  for (const rule of TRIPWIRE_RULES) {
    const tripwireEscapes = [
      `// eslint-disable-next-line ${rule}\nexport const a = 1;`,
      `// eslint-disable-next-line ${rule} -- generated table\nexport const a = 1;`,
      `export const a = 1; // eslint-disable-line ${rule}`,
      `/* eslint-disable ${rule} */\nexport const a = 1;`,
      `/* eslint-disable no-console, ${rule} */\nexport const a = 1;`,
      `/* eslint-disable no-console,${rule} */\nexport const a = 1;`,
      `/* eslint ${rule}: ["error", 100] */\nexport const a = 1;`,
      `/* eslint ${rule}:off */\nexport const a = 1;`,
      `/* eslint "${rule}": "off" */\nexport const a = 1;`,
      `/* eslint-enable ${rule} */\nexport const a = 1;`,
    ];
    for (const code of tripwireEscapes) {
      const [error] = tripwireMessages(code);
      assert.ok(error && error.severity === 2 && error.message.includes(`${rule} cannot be configured or disabled inline`), `inline ${rule} override must be rejected: ${code}`);
      assert.ok(error.message.includes(SUPPRESSIONS_FILE), `names ${SUPPRESSIONS_FILE}: ${error.message}`);
    }
  }
  assert.match(tripwireMessages('/* eslint-disable complexity, max-depth */\nexport const a = 1;')[0].message, /^complexity, max-depth cannot/, 'every named tripwire is listed');
  for (const allowed of [
    '// eslint-disable-next-line max-statements-per-line -- a trap note\nexport const a = 1;',
    '// eslint-disable-next-line no-console -- see complexity notes\nexport const a = 1;',
    '// complexity: keep this under max-depth\nexport const a = 1;',
    "export const s = '// eslint-disable-next-line complexity';\n",
  ]) assert.deepEqual(tripwireMessages(allowed), [], `not a tripwire override: ${allowed}`);

  for (const directive of ['/* eslint-disable */', '/* eslint-disable -- generated */', '// eslint-disable-next-line']) {
    const [error] = tripwireMessages(directive + '\nexport const a = 1;');
    assert.ok(error && error.severity === 2 && error.line === 1 && error.column === 1 && /blanket/.test(error.message));
  }

  const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: CONFIG });
  for (const root of ['src/ts', 'media/page', 'media/session', 'media/platform', 'media/playback', 'media/engine', 'media/ui', 'media/wire', 'ui/src', 'apps/web/src']) {
    const config = await eslint.calculateConfigForFile(path.join(ROOT, root, 'x.ts'));
    for (const rule of TRIPWIRE_RULES) assert.equal(config.rules[rule]?.[0], 2, `${root} must be under the ${rule} tripwire`);
  }
  const testConfig = await eslint.calculateConfigForFile(path.join(ROOT, 'test', 'vitest', 'x.test.ts'));
  assert.deepEqual(TRIPWIRE_RULES.filter((rule) => testConfig.rules[rule]), [], 'tests are not under the tripwires');
  const realTripwire = await lintReal(`// eslint-disable-next-line max-params\nexport function f(a: number, b: number, c: number, d: number, e: number): number { return a + b + c + d + e; }\n`);
  assert.ok(realTripwire.some((m) => m.ruleId === TRIPWIRE_ID && m.severity === 2), JSON.stringify(realTripwire));

  // Grandfathered sites only name real files, tripwire rules on source and test-shape rules on tests; land.js gates growing the list.
  const suppressions = JSON.parse(fs.readFileSync(path.join(ROOT, SUPPRESSIONS_FILE), 'utf8'));
  for (const [file, rules] of Object.entries(suppressions)) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `${SUPPRESSIONS_FILE}: ${file} does not exist; run eslint --prune-suppressions`);
    const grandfathered = /^(?:test\/vitest|ui\/test)\/.*\.test\.ts$/.test(file) ? TEST_SHAPE_RULES : TRIPWIRE_RULES;
    for (const [rule, { count }] of Object.entries(rules)) {
      assert.ok(grandfathered.includes(rule), `${SUPPRESSIONS_FILE}: ${file} suppresses ${rule}; only ${grandfathered.join(', ')} are grandfathered there`);
      assert.ok(Number.isInteger(count) && count > 0, `${SUPPRESSIONS_FILE}: ${file} ${rule} needs a positive integer count`);
    }
  }
  const eslintTask = verifyTasks(ROOT, { includeUiTest: false }).find((t) => t.name === 'eslint');
  assert.ok(eslintTask.args.join(' ').includes(`--suppressions-location ${SUPPRESSIONS_FILE}`), 'verify:fast (and npm run lint:ts) lints with the suppressions file');

  const policy = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'autonomy.json'), 'utf8'));
  assert.ok(policy.humanGate.ceilingFiles.includes(SUPPRESSIONS_FILE));
}

main().then(() => finish('eslint directive guards and suppressions'), (error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
