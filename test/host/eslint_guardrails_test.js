'use strict';
// Verifies eslint.config.cjs catches the intended bug classes (floating promises, non-exhaustive switches,
// plain-object dispatcher lookups) and errors on raw timers/listeners without { signal }.
// Under CI=true, typescript-estree infers singleRun=true and reads filePath from disk, ignoring lintText() buffers.
process.env.TSESTREE_SINGLE_RUN = 'false';

const { finish } = require('../lib/finish');
const assert = require('node:assert');
const path = require('node:path');
const { ESLint } = require('eslint');

const ROOT = path.resolve(__dirname, '..', '..');

async function lintSnippet(code) {
  const eslint = new ESLint({ cwd: ROOT });
  const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, 'media', 'session', 'StartTarget.ts') });
  return result.messages;
}

async function main() {
  const bad = await lintSnippet(`
    type Kind = 'a' | 'b';
    async function work() { return 1; }
    export function demo(kind: Kind, handlers: Record<string, () => void>, el: EventTarget) {
      work();
      switch (kind) { case 'a': break; }
      handlers[kind]?.();
      setTimeout(() => {}, 10);
      el.addEventListener('click', () => {});
    }
  `);
  const rules = new Map(bad.map((m) => [m.ruleId, m.severity]));
  assert.strictEqual(rules.get('@typescript-eslint/no-floating-promises'), 2, 'floating promise must error');
  assert.strictEqual(rules.get('@typescript-eslint/switch-exhaustiveness-check'), 2, 'non-exhaustive switch must error');
  assert.strictEqual(rules.get('no-restricted-syntax'), 2, 'plain-object dispatcher lookup must error');
  assert.strictEqual(rules.get('vpe/no-unscoped-lifecycle'), 2, 'raw timer/listener must error');

  const clean = await lintSnippet(`
    type Kind = 'a' | 'b';
    async function work() { return 1; }
    export async function demo(kind: Kind, el: EventTarget, ac: AbortController) {
      await work();
      switch (kind) { case 'a': break; case 'b': break; }
      el.addEventListener('click', () => {}, { signal: ac.signal });
    }
  `);
  assert.deepStrictEqual(clean, [], `clean snippet should have zero diagnostics: ${JSON.stringify(clean)}`);

  const ruleIds = async (code) => (await lintSnippet(code)).map((m) => m.ruleId);
  assert.ok((await ruleIds(`const cp = require('child_process'); export const x = cp;`)).includes('no-restricted-syntax'), "require('child_process') must error");
  assert.ok((await ruleIds(`const cp = require('node:child_process'); export const x = cp;`)).includes('no-restricted-syntax'), "require('node:child_process') must error");
  assert.deepStrictEqual(await ruleIds(`export function f(signal: AbortSignal) { signal.addEventListener('abort', () => {}); }`), [], 'AbortSignal receiver is exempt');
  assert.deepStrictEqual(await ruleIds(`export function f(ac: AbortController) { ac.signal.addEventListener('abort', () => {}); }`), [], '.signal receiver is exempt');
  assert.ok((await ruleIds(`export function f() { document.addEventListener('abort', () => {}); }`)).includes('vpe/no-unscoped-lifecycle'), "document 'abort' listener is not exempt");

  finish('eslint guardrails: bug classes error, raw lifecycle errors, clean code passes');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
