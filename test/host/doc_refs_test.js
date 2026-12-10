'use strict';
// node test/run.js unit --grep doc_refs: a backticked repo path, an `npm run` script or a `node <file>` command named in
// AGENTS.md, a skill or docs/ that does not exist fails with file:line; placeholders, globs, URLs, generated
// (git-ignored) paths and signed-off ADRs pass; the real repo passes.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkDocRefs, docFiles } = require('../../tools/check-doc-refs');

const ROOT = path.resolve(__dirname, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-doc-refs-'));
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
  fs.writeFileSync(path.join(tmp, rel), text);
};

try {
  execFileSync('git', ['init', '-q'], { cwd: tmp });
  write('package.json', JSON.stringify({ scripts: { build: 'x', 'verify:fast': 'x', test: 'x' } }));
  write('ui/package.json', JSON.stringify({ scripts: { check: 'x', test: 'x' } }));
  write('.gitignore', 'media/dist/\n');
  write('src/ts/decide.ts', '');
  write('tools/land.js', '');
  write('test/run.js', '');
  write('.agents/skills/demo/SKILL.md', '');

  write('AGENTS.md', [
    'Decoder choice lives in `src/ts/decide.ts:12`, `src/ts/decide.ts#L4`, `./src/ts/` and `.agents/skills/demo/SKILL.md`.',
    'Land with `node tools/land.js <branch>` after `npm run verify:fast -- --only check-links`.',
    'Run `npm test`, `npm --prefix ui run check`, `npm run check --prefix ui` and `npm --prefix ui test`.',
    'Template `docs/adr/NNNN-<short-topic>.md`, licences `media/libav-vpe/LICENSE-*`, compiled `src/<name>.js`,',
    'example `tools/X.js`, elided `test/.../case.js`, scripts `npm run <script>`, built `media/dist/page-entry.js`.',
    'Not a repo path: `https://example.com/src/gone.js`, `vpe/src/gone.js`, `npm ci`, `node --version`.',
    '```bash',
    'npm run build',
    'node test/run.js unit --grep doc_refs',
    '```',
    '```js',
    "require('tools/not-shell.js'); // npm run not-a-shell-fence",
    '```',
    '```bash',
    'cat src/only-commands-count-in-fences.js',
    '```',
  ].join('\n'));
  write('docs/adr/0001-old.md', '- **Status:** Accepted (2026-01-01)\n\nMoved `src/gone.js`; ran `npm run gone`.\n');
  write('docs/adr/README.md', 'Template: `NNNN-<short-topic>.md`.\n');
  const files = ['AGENTS.md', '.agents/skills/demo/SKILL.md', 'docs/adr/0001-old.md', 'docs/adr/README.md'];
  assert.deepStrictEqual(checkDocRefs(tmp, files), []);

  write('.agents/skills/demo/SKILL.md', [
    'Decoder choice lives in `src/decide.js:12`.',
    'Run `node tools/nope.js --fix`, `npm run nonexistent` and `npm --prefix ui run lint`.',
    '```powershell',
    'npm --prefix apps/web run dev',
    'node test/gone.js',
    '```',
  ].join('\n'));
  write('docs/adr/0002-draft.md', '- **Status:** Proposed\n\nAdd `.github/workflows/gone.yml`.\n');
  assert.deepStrictEqual(checkDocRefs(tmp, [...files, 'docs/adr/0002-draft.md']), [
    '.agents/skills/demo/SKILL.md:1: missing path `src/decide.js`',
    '.agents/skills/demo/SKILL.md:2: missing script `node tools/nope.js`',
    '.agents/skills/demo/SKILL.md:2: missing npm script `nonexistent` in package.json',
    '.agents/skills/demo/SKILL.md:2: missing npm script `lint` in ui/package.json',
    '.agents/skills/demo/SKILL.md:4: missing apps/web/package.json for `npm run dev`',
    '.agents/skills/demo/SKILL.md:5: missing script `node test/gone.js`',
    'docs/adr/0002-draft.md:3: missing path `.github/workflows/gone.yml`',
  ]);

  const real = docFiles(ROOT);
  assert.ok(real.includes('AGENTS.md') && real.some((f) => f.startsWith('.agents/skills/')) && real.some((f) => f.startsWith('docs/adr/')));
  const t0 = Date.now();
  assert.deepStrictEqual(checkDocRefs(ROOT, real), []);
  assert.ok(Date.now() - t0 < 500, `the real repo check took ${Date.now() - t0} ms`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish('check-doc-refs: dead paths, npm scripts and node scripts fail with file:line; placeholders, URLs, generated paths and signed-off ADRs pass');
