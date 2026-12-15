'use strict';
// Verifies the test-shape gates in config/eslint.config.cjs (docs/TESTING.md "Test shape and quality"): Vitest files in
// test/vitest and ui/test fail on `any`, focused or skipped tests, real timers, conditional or standalone expects, too
// many expects, empty tests and bad titles; no inline directive may silence those rules; grandfathered sites hold.
process.env.TSESTREE_SINGLE_RUN = 'false';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ESLint } = require('eslint');
const { SUPPRESSIONS_FILE, TEST_SHAPE_ID, TEST_SHAPE_RULES } = require('../../config/eslint-directives.cjs');
const { verifyTasks } = require('../../tools/verify-fast');

const ROOT = path.resolve(__dirname, '..', '..');
const CONFIG = path.join(ROOT, 'config', 'eslint.config.cjs');
const NL = String.fromCharCode(10);
// Real paths: typed linting only parses files a tsconfig includes, and lintText() swaps in the probe's text.
const PROBES = [path.join('test', 'vitest', 'probe.test.ts'), path.join('ui', 'test', 'signal.test.ts')];
const IMPORTS = `import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';${NL}`;

const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: CONFIG });
async function lint(code, file) {
  const [result] = await eslint.lintText(`${IMPORTS}${code}`, { filePath: path.join(ROOT, file) });
  return result.messages;
}
const expects = (n) => Array.from({ length: n }, (_, i) => `expect(${i}).toBe(${i});`).join(' ');

const CLEAN = `
interface Clock { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }
const clock: Clock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
};
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
describe('clock', () => {
  it('fires a scheduled callback once its delay has passed', () => {
    const fn = vi.fn();
    clock.setTimeout(fn, 10);
    vi.advanceTimersByTime(10);
    expect(fn).toHaveBeenCalledOnce();
  });
  it.each([1, 2])('keeps %i as itself', (n) => { ${expects(7)} expect(n).toBe(n); });
});
`;

const BAD = [
  ['@typescript-eslint/no-explicit-any', `it('reads an untyped value', () => { const x: any = 1; expect(x).toBe(1); });`],
  ['@vitest/no-focused-tests', `it.only('runs alone', () => { expect(1).toBe(1); });`],
  ['@vitest/no-focused-tests', `describe.only('suite', () => { it('runs', () => { expect(1).toBe(1); }); });`],
  ['@vitest/no-disabled-tests', `it.skip('is parked', () => { expect(1).toBe(1); });`],
  ['@vitest/no-disabled-tests', `describe.skip('suite', () => { it('runs', () => { expect(1).toBe(1); }); });`],
  ['no-restricted-syntax', `it('sleeps', async () => { await new Promise((r) => setTimeout(r, 10)); expect(1).toBe(1); });`],
  ['no-restricted-syntax', `it('polls', () => { const h = globalThis.setInterval(() => {}, 5); clearInterval(h); expect(h).toBeDefined(); });`],
  ['no-restricted-syntax', `const sleep = { wait: (r: () => void) => new Promise(() => setTimeout(r, 50)) }; it('waits', () => { expect(sleep).toBeTypeOf('object'); });`],
  ['no-restricted-syntax', `import { setTimeout as delay } from 'node:timers/promises';${NL}it('sleeps', async () => { await delay(5); expect(1).toBe(1); });`],
  ['@vitest/no-conditional-expect', `it('checks when it feels like it', () => { const x = Number('1'); if (x > 0) { expect(x).toBe(1); } });`],
  ['@vitest/no-conditional-expect', `it('checks in a catch', async () => { try { await Promise.reject(new Error('x')); } catch (e) { expect(e).toBeInstanceOf(Error); } });`],
  ['@vitest/max-expects', `it('checks everything at once', () => { ${expects(9)} });`],
  ['@vitest/expect-expect', `it('does nothing observable', () => { const x = 1 + 1; void x; });`],
  ['@vitest/valid-title', `it('', () => { expect(1).toBe(1); });`],
  ['@vitest/no-standalone-expect', `describe('suite', () => { expect(1).toBe(1); it('runs', () => { expect(1).toBe(1); }); });`],
];

async function badShapesError() {
  for (const file of PROBES) {
    assert.deepEqual(await lint(CLEAN, file), [], `${file}: the TESTING.md exemplar shape passes`);
    for (const [rule, code] of BAD) {
      const errors = (await lint(code, file)).filter((m) => m.ruleId === rule && m.severity === 2);
      assert.equal(errors.length, 1, `${file}: ${rule} must error once on: ${code}`);
    }
  }
}

async function inlineOverridesRejected() {
  const file = PROBES[0];
  const skipped = `it.skip('is parked', () => { expect(1).toBe(1); });`;
  const rejected = async (code) => (await lint(code, file)).filter((m) => m.ruleId === TEST_SHAPE_ID && m.severity === 2);
  const [silenced] = await rejected(`// eslint-disable-next-line @vitest/no-disabled-tests -- parked until the fix lands${NL}${skipped}`);
  assert.ok(silenced, 'an inline @vitest/no-disabled-tests disable must be rejected');
  assert.ok(silenced.message.startsWith('@vitest/no-disabled-tests cannot be configured or disabled inline'), silenced.message);
  assert.ok(silenced.message.includes(SUPPRESSIONS_FILE), `the rejection must name ${SUPPRESSIONS_FILE}: ${silenced.message}`);
  for (const rule of TEST_SHAPE_RULES) {
    for (const directive of [`// eslint-disable-next-line ${rule}`, `/* eslint-disable ${rule} */`, `/* eslint ${rule}: off */`, `/* eslint-disable no-console, ${rule} -- why */`]) {
      const [error] = await rejected(`${directive}${NL}${skipped}`);
      assert.ok(error && error.message.startsWith(`${rule} cannot be configured or disabled inline`), `${directive} must be rejected`);
    }
  }
  for (const blanket of ['/* eslint-disable */', '// eslint-disable-next-line', `${skipped} // eslint-disable-line -- parked`]) {
    const [error] = await rejected(`${blanket}${NL}${skipped}`);
    assert.ok(error && /^A blanket eslint-disable/.test(error.message), `${blanket} must be rejected`);
  }
  assert.deepEqual(await rejected(`// eslint-disable-next-line no-restricted-syntax-extra${NL}it('runs', () => { expect(1).toBe(1); });`), [],
    'a rule whose name only starts with a guarded one is not a test-shape override');
}

async function scopedToVitestFiles() {
  const shape = (config) => TEST_SHAPE_RULES.filter((rule) => rule.startsWith('@vitest/')).filter((rule) => config.rules[rule]);
  for (const file of PROBES) {
    const config = await eslint.calculateConfigForFile(path.join(ROOT, file));
    assert.equal(config.rules['@typescript-eslint/no-explicit-any'][0], 2, `${file}: no-explicit-any is an error`);
    assert.equal(shape(config).length, TEST_SHAPE_RULES.filter((rule) => rule.startsWith('@vitest/')).length, `${file}: every @vitest rule is on`);
  }
  for (const other of ['test/vitest/ustar.ts', 'src/ts/process-runner.ts', 'media/session/PageSession.ts']) {
    assert.deepEqual(shape(await eslint.calculateConfigForFile(path.join(ROOT, other))), [], `${other}: not a Vitest test file`);
  }
  const task = verifyTasks(ROOT, { includeUiTest: false }).find((t) => t.name === 'eslint');
  for (const root of ['test/vitest', 'ui/test']) assert.ok(task.args.includes(root), `verify:fast (and npm run lint:ts) lints ${root}`);
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
  assert.equal(scripts['lint:ts'], 'node tools/verify-fast.js --only eslint', 'npm run lint:ts runs the verify:fast eslint task, not its own list');
}

async function grandfatheredSitesHold() {
  const suppressions = JSON.parse(fs.readFileSync(path.join(ROOT, SUPPRESSIONS_FILE), 'utf8'));
  const [file, rules] = Object.entries(suppressions).find(([f, r]) => f.startsWith('ui/test/') && r['no-restricted-syntax']);
  const suppressed = new ESLint({ cwd: ROOT, overrideConfigFile: CONFIG, applySuppressions: true, suppressionsLocation: SUPPRESSIONS_FILE });
  const lintAs = async (code) => (await suppressed.lintText(code, { filePath: path.join(ROOT, file) }))[0];
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const kept = await lintAs(source);
  assert.deepEqual(kept.messages, [], `${file}: its ${rules['no-restricted-syntax'].count} listed timer sites are grandfathered`);
  assert.ok(kept.suppressedMessages.some((m) => m.ruleId === 'no-restricted-syntax'), `${file}: the listed sites are suppressed, not gone`);
  const grown = await lintAs(`${source}${NL}it('sleeps once more', async () => { await new Promise((r) => setTimeout(r, 1)); expect(1).toBe(1); });${NL}`);
  assert.ok(grown.messages.some((m) => m.ruleId === 'no-restricted-syntax' && m.severity === 2), `${file}: one more real timer must error`);
}

async function main() {
  await badShapesError();
  await inlineOverridesRejected();
  await scopedToVitestFiles();
  await grandfatheredSitesHold();
  finish('test-shape gates: bad Vitest shapes error, no inline override, scoped to *.test.ts, grandfathered sites hold');
}

main().catch((error) => {
  process.stderr.write(`${error.stack}${NL}`);
  process.exitCode = 1;
});
