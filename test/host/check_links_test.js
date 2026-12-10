'use strict';
// node test/run.js unit --grep check_links: broken relative links and anchors fail everywhere; links inside code spans
// and fences are left alone (backticked paths and commands are test/host/doc_refs_test.js).
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkLinks } = require('../../tools/check-links');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-check-links-'));
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
  fs.writeFileSync(path.join(tmp, rel), text);
};

try {
  write('src/ts/decide.ts', '');
  write('docs/guide.md', '# Guide\n\n## Setup\n');
  write('.agents/skills/demo/SKILL.md', [
    'See [the guide](../../../docs/guide.md#setup) and [the code](../../../src/ts/decide.ts).',
    'Not a link: `[x](gone.md)`, nor [the web](https://example.com/gone.md).',
    '```markdown',
    '[template](NNNN-<topic>.md)',
    '```',
  ].join('\n'));
  write('AGENTS.md', 'Host entry: [decide](src/ts/decide.ts).\n');
  const files = ['.agents/skills/demo/SKILL.md', 'AGENTS.md', 'docs/guide.md'];
  assert.deepStrictEqual(checkLinks(tmp, files), []);

  write('.agents/skills/demo/SKILL.md', 'Decoder choice lives in `src/decide.js`; see [x](../../../docs/guide.md#gone).\n');
  write('AGENTS.md', 'Read [the old guide](docs/old.md).\n');
  assert.deepStrictEqual(checkLinks(tmp, files), [
    '.agents/skills/demo/SKILL.md:1: missing anchor ../../../docs/guide.md#gone',
    'AGENTS.md:1: missing file docs/old.md',
  ]);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish('check-links: dead relative links and anchors fail, links in code spans, fences and URLs pass');
