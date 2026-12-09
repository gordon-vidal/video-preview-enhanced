'use strict';
// node test/run.js unit --grep link_skills_hooks: npm ci points core.hooksPath at .githooks only when it is unset.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { configureHooksPath } = require('../../tools/link-skills');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-link-hooks-'));
const emptyConfig = path.join(tmp, 'empty.gitconfig');
fs.writeFileSync(emptyConfig, '');
const saved = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };
process.env.GIT_CONFIG_GLOBAL = emptyConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
const hooksPath = (cwd) => { try { return git(cwd, 'config', '--local', '--get', 'core.hooksPath'); } catch { return ''; } };

function makeRepo(name, { hooks = true } = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  git(dir, 'init', '--quiet');
  if (hooks) fs.mkdirSync(path.join(dir, '.githooks'));
  return dir;
}

try {
  const unset = makeRepo('unset');
  assert.strictEqual(hooksPath(unset), '');
  assert.strictEqual(configureHooksPath(unset), 'set');
  assert.strictEqual(hooksPath(unset), '.githooks');
  assert.strictEqual(configureHooksPath(unset), 'ok', 'a second run is a no-op');

  const already = makeRepo('already');
  git(already, 'config', 'core.hooksPath', './.githooks');
  assert.strictEqual(configureHooksPath(already), 'ok');
  assert.strictEqual(hooksPath(already), './.githooks');

  const custom = makeRepo('custom');
  git(custom, 'config', 'core.hooksPath', '.my-hooks');
  assert.strictEqual(configureHooksPath(custom), 'kept-custom');
  assert.strictEqual(hooksPath(custom), '.my-hooks', 'an explicit custom hooks path is never overridden');

  const globalCustom = makeRepo('global-custom');
  fs.writeFileSync(emptyConfig, '[core]\n\thooksPath = /somewhere/else\n');
  assert.strictEqual(configureHooksPath(globalCustom), 'kept-custom', 'a hooks path from global config counts as chosen');
  assert.strictEqual(hooksPath(globalCustom), '');
  fs.writeFileSync(emptyConfig, '');

  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(path.join(plain, '.githooks'), { recursive: true });
  assert.strictEqual(configureHooksPath(plain), 'not-git', 'a folder outside any repository is left alone');

  const nested = path.join(unset, 'nested');
  fs.mkdirSync(path.join(nested, '.githooks'), { recursive: true });
  git(unset, 'config', '--unset', 'core.hooksPath');
  assert.strictEqual(configureHooksPath(nested), 'not-git', 'a folder inside another repository never configures that repository');
  assert.strictEqual(hooksPath(unset), '');

  const noHooks = makeRepo('no-hooks', { hooks: false });
  assert.strictEqual(configureHooksPath(noHooks), 'no-hooks');
  assert.strictEqual(hooksPath(noHooks), '');

  assert.strictEqual(configureHooksPath(unset, { git: path.join(tmp, 'no-such-git') }), 'no-git', 'a missing git binary is a no-op');
  assert.strictEqual(hooksPath(unset), '');
} finally {
  for (const [key, value] of [['GIT_CONFIG_GLOBAL', saved.global], ['GIT_CONFIG_NOSYSTEM', saved.system]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish('link-skills hooks: core.hooksPath set when unset, kept when custom, no-op outside a repo or without git');
