'use strict';
// node test/run.js unit --grep check_comments: tools/check-comments.js bans decision notes in comments (found by
// TypeScript's own scanner, so strings and regular expressions never count) and holds each file's comment lines to a
// ceiling that only goes down.

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { commentsOf, countCommentLines, decisionNotes, run } = require('../../tools/check-comments');

const dated = ['// Plain D is gone (maintainer, 2026-11-27).', 'export const d = 1;', ''].join('\n');
assert.equal(decisionNotes(dated, 'a.ts').length, 1, 'a (maintainer, date) comment is a decision note');
assert.equal(decisionNotes('/* Phase 4 cleanup */\nlet x;\n', 'a.js').length, 1);
assert.equal(decisionNotes('let x; // the default (per ADR 0007)\n', 'a.js').length, 1);
assert.equal(decisionNotes('<script>\n  // Wave 2 left this\n</script>\n<p>x</p>\n', 'a.svelte').length, 1);
assert.equal(decisionNotes('/* (maintainer, 2026-11-27) */\n.a { color: red; }\n', 'a.css').length, 1);

const strings = [
  "const note = '// (maintainer, 2026-11-27): the trap stays in a string';",
  'const tpl = `/* Phase 4 */ ${note} // Wave 2`;',
  'const re = /\\/\\/ \\(maintainer, 2026-11-27\\)/;',
  'const url = "http://example.test/*not-a-comment*/";',
  '// A seek into an open GOP can leave the decoder without its references (measured: 4K HEVC, ~300 ms).',
  'export { note, tpl, re, url };',
  '',
].join('\n');
assert.deepEqual(decisionNotes(strings, 'b.ts'), [], 'strings, templates and regexes never look like comments');
assert.equal(commentsOf(strings, 'b.ts').length, 1, 'only the real trap comment is a comment');
assert.equal(countCommentLines(strings, 'b.ts'), 1);

const directives = [
  '// SPDX-License-Identifier: MIT',
  '// eslint-disable-next-line no-console -- the CLI prints',
  '// @ts-expect-error a test double',
  '/** @type {number} */',
  'const n = 1;',
  '',
].join('\n');
assert.equal(countCommentLines(directives, 'c.js'), 1, 'directives and licence headers are not counted; JSDoc is');
assert.equal(countCommentLines('/* a\n   b */\n.a { background: url("x/*y*/z"); }\n', 'c.css'), 2);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-check-comments-'));
try {
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const lines = (n) => `${Array.from({ length: n }, (_, i) => `// trap ${i}`).join('\n')}\nexport const v = 1;\n`;
  const ratchetFile = path.join(root, 'ratchet.json');
  const ceilings = (obj) => fs.writeFileSync(ratchetFile, `${JSON.stringify(obj, null, 2)}\n`);
  const check = (opts = {}) => {
    let out = '';
    let err = '';
    const code = run({ root, ratchetFile, write: (t) => { out += t; }, error: (t) => { err += t; }, ...opts });
    return { code, out, err };
  };

  write('src/ts/a.ts', lines(3));
  ceilings({ 'src/ts/a.ts': 3 });
  assert.equal(check().code, 0);

  write('src/ts/a.ts', lines(4));
  let r = check();
  assert.equal(r.code, 1, 'raising a ratcheted file fails');
  assert.match(r.err, /src\/ts\/a\.ts: 4 comment lines > ceiling 3/);
  r = check({ update: true });
  assert.equal(r.code, 1, '--update never raises');
  assert.deepEqual(JSON.parse(fs.readFileSync(ratchetFile, 'utf8')), { 'src/ts/a.ts': 3 });

  write('src/ts/a.ts', lines(2));
  r = check();
  assert.equal(r.code, 0, 'lowering passes');
  assert.match(r.out, /--update to lower 1/);
  assert.equal(check({ update: true }).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(ratchetFile, 'utf8')), { 'src/ts/a.ts': 2 }, '--update lowers the ceiling');

  write('media/big.js', lines(11));
  r = check({ update: true });
  assert.equal(r.code, 1, 'an unlisted file over the limit fails and is never added');
  assert.match(r.err, /media\/big\.js: 11 comment lines > 10/);
  assert.deepEqual(JSON.parse(fs.readFileSync(ratchetFile, 'utf8')), { 'src/ts/a.ts': 2 });
  write('media/big.js', lines(10));
  assert.equal(check().code, 0);

  write('test/host/x_test.js', dated);
  r = check();
  assert.equal(r.code, 1, 'decision notes in tests fail too');
  assert.match(r.err, /test\/host\/x_test\.js:1: maintainer attribution/);
  write('test/host/x_test.js', strings);
  assert.equal(check().code, 0);

  fs.rmSync(path.join(root, 'src/ts/a.ts'));
  ceilings({ 'src/ts/a.ts': 2, 'src/ts/gone.ts': 1 });
  write('src/ts/b.ts', lines(1));
  assert.match(check().err, /gone \(run with --prune\)/);
  assert.equal(check({ prune: true }).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(ratchetFile, 'utf8')), {}, '--prune drops deleted files only');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

finish('check comments: ok');
