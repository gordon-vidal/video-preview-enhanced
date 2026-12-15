'use strict';
// node test/run.js unit --grep personal_data: tools/check-personal-data.js holds internal codenames only as SHA-256
// hashes, still catches them (any case, whole word, identifier part, file name) and reads extra private words from
// the git-ignored .private-context/personal-patterns.json. The fixtures spell the codenames from char codes so this
// file stays clean for the very guard it tests.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { codenameHits, findProblems, loadLocalPatterns, sha256, wordsOf } = require('../../tools/check-personal-data');

const spell = (...codes) => String.fromCharCode(...codes);
const oldName = spell(102, 114, 97, 109, 101, 119, 105, 115, 101);
const reviewer = spell(97, 115, 116, 114, 97);
const none = { words: new Set(), patterns: [] };
const cap = (w) => w[0].toUpperCase() + w.slice(1);

const guardSource = fs.readFileSync(path.join(__dirname, '..', '..', 'tools', 'check-personal-data.js'), 'utf8').toLowerCase();
for (const w of [oldName, reviewer]) {
  assert.ok(!guardSource.includes(w), 'the guard never spells a codename out');
  assert.match(sha256(w), /^[0-9a-f]{64}$/);
  assert.ok(guardSource.includes(sha256(w)), 'the guard lists the codename hash');
}

for (const w of [oldName, reviewer]) {
  for (const text of [w, w.toUpperCase(), cap(w), `the ${cap(w)} project`, `${w}-review`, `${w}_x`, `src/${w}/a.ts`, `get${cap(w)}Name()`, `${cap(w)}#1`, `${w}1b`]) {
    assert.equal(codenameHits(text, none).length, 1, `caught: ${text}`);
  }
  assert.deepEqual(codenameHits(`${w}x ${w}ous x${w}`, none), [], 'a longer word is not the codename');
  assert.ok(!codenameHits(w, none).join().includes(w), 'a hit never prints the codename');
}
assert.deepEqual(codenameHits('Video Preview Enhanced, a normal line: const astral = 1;', none), []);
assert.deepEqual(wordsOf('fooBar-baz'), ['foobar', 'foo', 'bar', 'baz']);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-personal-data-'));
try {
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), text);
  };
  const git = (...args) => execFileSync('git', args, { cwd: tmp, stdio: 'ignore' });
  git('init', '-q');
  for (const name of ['notes.md', 'AGENTS.md', '.gitignore', '.vscodeignore', 'tools/check-personal-data.js', 'test/host/personal_data_test.js']) write(name, 'plain text\n');
  git('add', '-A');
  assert.deepEqual(findProblems(tmp).problems, []);

  write('leak.md', `old name: ${cap(oldName)}\nfine line\n${reviewer.toUpperCase()} says hi // personal-data-ok\n`);
  write(`docs/${reviewer}-notes.md`, 'x\n');
  git('add', '-A');
  const found = findProblems(tmp).problems;
  assert.equal(found.filter((p) => p.startsWith('leak.md:1:')).length, 1);
  assert.equal(found.filter((p) => p.startsWith('leak.md:3:')).length, 0, 'the marker allows a line');
  assert.equal(found.filter((p) => p.includes('in the file name')).length, 1, 'a codename in a path is caught');
  assert.ok(!found.join('\n').toLowerCase().includes(oldName), 'the report never prints the codename');

  const at = (user, host) => [user, host].join('@');
  const mail = at('jane.doe', 'corp-mail.net');
  write('urls.md', [
    `ssh://${at('deploy', 'build.host.net')}/srv/clips`,
    `open https://${at('viewer:secret', 'media.host.org')}:8443/v.mp4 in the player`,
    `write to ${mail}`,
    `https://site.org/share?to=${mail}`,
    `see https://site.org/a and ${mail}`,
    `{"url":"https://github.com","email":"${mail}"}`,
    `[docs](https://site.org)${mail}`,
    `https://site.org,${mail}`,
    `<https://site.org>${mail}`,
  ].join('\n'));
  git('add', 'urls.md');
  assert.deepEqual(findProblems(tmp).problems.filter((p) => p.startsWith('urls.md:')), [
    `urls.md:3: e-mail address "${mail}"`,
    `urls.md:4: e-mail address "${mail}"`,
    `urls.md:5: e-mail address "${mail}"`,
    `urls.md:6: e-mail address "${mail}"`,
    `urls.md:7: e-mail address "${mail}"`,
    `urls.md:8: e-mail address "${mail}"`,
    `urls.md:9: e-mail address "${mail}"`,
  ], 'URL userinfo (scheme://user@host) is not an e-mail address; an address anywhere else still is');

  assert.deepEqual(loadLocalPatterns(tmp), none, 'no local file, no extras');
  write('.private-context/personal-patterns.json', JSON.stringify({ words: ['Zebracorn'], patterns: ['proj-\\d{3}'] }));
  const local = loadLocalPatterns(tmp);
  assert.ok(local.words.has('zebracorn'));
  assert.equal(codenameHits('see ZebraCorn', local).length, 1);
  assert.equal(codenameHits('ticket PROJ-123 open', local).length, 1);
  assert.deepEqual(codenameHits('ticket proj-12', local), []);
  write('doc.md', 'zebracorn\n');
  git('add', 'doc.md');
  assert.ok(findProblems(tmp).problems.some((p) => p.startsWith('doc.md:1: local private word')));

  write('.private-context/personal-patterns.json', '{ not json');
  assert.deepEqual(loadLocalPatterns(tmp), none, 'a broken local file is ignored');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish('check-personal-data: codenames are hashed, still caught in text and paths, local patterns load');
