'use strict';
// Verifies config/eslint.config.cjs catches the intended bug classes (floating promises, non-exhaustive switches,
// plain-object dispatcher lookups) and errors on raw timers/listeners without { signal }.
// Under CI=true, typescript-estree infers singleRun=true and reads filePath from disk, ignoring lintText() buffers.
process.env.TSESTREE_SINGLE_RUN = 'false';

const { finish } = require('../lib/finish');
const assert = require('node:assert');
const path = require('node:path');
const { ESLint } = require('eslint');

const ROOT = path.resolve(__dirname, '..', '..');

async function lintSnippet(code, file = path.join('media', 'session', 'StartTarget.ts')) {
  const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: path.join(ROOT, 'config', 'eslint.config.cjs') });
  const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, file) });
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

  const voided = await ruleIds(`async function work() { return 1; } export function f() { void work(); }`);
  assert.ok(voided.includes('@typescript-eslint/no-floating-promises'), '`void promise` must error: fire-and-forget goes through fireAndLog');
  const thenable = 'interface Thenable<T> { then<R>(ok?: (v: T) => R, bad?: (e: unknown) => R): Thenable<R>; } declare const api: { update(): Thenable<void> };';
  assert.ok((await ruleIds(`${thenable} export function f() { api.update(); }`)).includes('@typescript-eslint/no-floating-promises'), 'a floating Thenable must error: VS Code APIs return Thenables, not Promises');
  assert.ok((await ruleIds(`${thenable} export function f() { void api.update(); }`)).includes('@typescript-eslint/no-floating-promises'), '`void thenable` must error: fire-and-forget goes through fireAndLog');
  assert.ok((await ruleIds(`export function f(g: () => void) { try { g(); } catch {} }`)).includes('no-empty'), 'an empty catch must error: teardown goes through bestEffort');
  assert.ok((await ruleIds(`export function f(g: () => void) { try { g(); } catch (e) {} }`)).includes('no-empty'), 'an empty catch with a binding must error');
  assert.deepStrictEqual(await ruleIds(`export function f(g: () => void): boolean { try { g(); return true; } catch { return false; } }`), [], 'a catch that decides is allowed');

  const hostIds = async (code) => (await lintSnippet(code, path.join('src', 'ts', 'machine-id.ts'))).map((m) => m.ruleId);
  assert.ok((await hostIds(`export function f() { console.log('x'); }`)).includes('no-console'), 'console.* in host code must error');
  assert.ok((await hostIds(`import { readFileSync } from 'fs'; export const x = readFileSync;`)).includes('no-restricted-imports'), "bare 'fs' import must error");
  assert.ok((await hostIds(`import { join } from 'path/posix'; export const x = join;`)).includes('no-restricted-imports'), "bare 'path/posix' import must error");
  assert.ok((await hostIds(`const fs = require('fs/promises'); export const x = fs;`)).includes('no-restricted-syntax'), "bare require('fs/promises') must error");
  assert.ok((await hostIds(`export function f() { process.exit(1); }`)).includes('no-restricted-syntax'), 'process.exit in host code must error');
  assert.ok((await hostIds(`export function f(x: unknown) { return x == 1; }`)).includes('eqeqeq'), 'loose == must error');
  assert.ok((await hostIds(`export function f(x: string | null) { return x!.length; }`)).includes('@typescript-eslint/no-non-null-assertion'), 'non-null assertion must error');
  assert.ok((await hostIds(`import { Server } from 'node:http'; export const x: Server | null = null;`)).includes('@typescript-eslint/consistent-type-imports'), 'type-only value import must error');
  const tallFile = `export const big = [${Array.from({ length: 1001 }, (_, n) => `${n},`).join(String.fromCharCode(10))}];`;
  assert.deepStrictEqual(await hostIds(tallFile), [], 'size is statements, not lines: one wrapped statement never trips it');
  const bigFile = Array.from({ length: 401 }, (_, n) => `export const v${n} = ${n};`).join(String.fromCharCode(10));
  assert.ok((await hostIds(bigFile)).includes('vpe/max-file-statements'), 'file over 400 statements must error');
  assert.deepStrictEqual(await hostIds(`import { readFileSync } from 'node:fs'; export function f(x: string | null) { return x == null ? '' : readFileSync(x, 'utf8'); }`), [], 'node: imports and == null are allowed');

  const lines = async (file, ...rows) => lintSnippet(rows.join(String.fromCharCode(10)), file);
  const banTsComment = (messages) => messages.some((m) => m.ruleId === '@typescript-eslint/ban-ts-comment' && m.severity === 2);
  assert.ok(banTsComment(await lines(undefined, '// @ts-ignore', 'export const a: number = 1;')), '@ts-ignore must error');
  assert.ok(banTsComment(await lines(undefined, '// @ts-expect-error', 'export const b: number = "x";')), '@ts-expect-error without a description must error');
  assert.deepStrictEqual(await lines(undefined, '// @ts-expect-error -- the fixture is deliberately mistyped', 'export const c: number = "x";'), [], '@ts-expect-error with a description is allowed');
  const unused = await lines(undefined, '// eslint-disable-next-line eqeqeq -- nothing here to suppress', 'export const d = 1;');
  assert.ok(unused.some((m) => /Unused eslint-disable directive/.test(m.message) && m.severity === 2), 'a stale eslint-disable must error');
  assert.deepStrictEqual(await lines(path.join('src', 'ts', 'machine-id.ts'), '// eslint-disable-next-line no-console -- demo of a live suppression', 'export function g() { console.log(1); }'), [], 'a directive that suppresses a live problem is allowed');

  finish('eslint guardrails: bug classes error, raw lifecycle errors, clean code passes');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
