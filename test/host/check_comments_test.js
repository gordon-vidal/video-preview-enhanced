'use strict';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { commentsOf, decisionNotes, run } = require('../../tools/check-comments');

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

assert.deepEqual(decisionNotes('// eslint-disable-next-line no-console -- Phase 4\n', 'c.js'), []);
assert.deepEqual(decisionNotes('.a { background: url("x/* Phase 4 */y"); }', 'c.css'), []);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-check-comments-'));
try {
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const lines = (n) => `${Array.from({ length: n }, (_, i) => `// trap ${i}`).join('\n')}\nexport const v = 1;\n`;
  const check = () => {
    let err = '';
    const code = run({ root, error: (t) => { err += t; } });
    return { code, err };
  };

  write('media/trap.js', lines(11));
  assert.equal(check().code, 0, 'wrapping useful comments must not fail verification');
  write('test/host/x_test.js', dated);
  const r = check();
  assert.equal(r.code, 1, 'decision notes in tests fail too');
  assert.match(r.err, /test\/host\/x_test\.js:1: maintainer attribution/);
  write('test/host/x_test.js', strings);
  assert.equal(check().code, 0);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

finish('check comments: ok');
