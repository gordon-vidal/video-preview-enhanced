'use strict';
// node test/run.js unit --grep check_links: broken relative links fail everywhere; a backticked repo path that no
// longer exists fails in AGENTS.md and project skills, while globs, placeholders and other docs are left alone.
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
    'Decoder choice lives in `src/ts/decide.ts:12` and `src/ts/`.',
    'Template: `docs/adr/NNNN-<short-topic>.md`, licences `media/libav-vpe/LICENSE-*`.',
    'See [the guide](../../../docs/guide.md#setup).',
    '```bash',
    'cat `src/in-a-fence.js`',
    '```',
  ].join('\n'));
  write('AGENTS.md', 'Host entry: `src/ts/decide.ts`.\n');
  write('docs/history.md', 'Once lived in `src/decide.js`.\n');
  const files = ['.agents/skills/demo/SKILL.md', 'AGENTS.md', 'docs/guide.md', 'docs/history.md'];
  assert.deepStrictEqual(checkLinks(tmp, files), []);

  write('.agents/skills/demo/SKILL.md', 'Decoder choice lives in `src/decide.js`; see [x](../../../docs/guide.md#gone).\n');
  write('AGENTS.md', 'Run `tools/sync-skills.js`.\n');
  assert.deepStrictEqual(checkLinks(tmp, files), [
    '.agents/skills/demo/SKILL.md:1: missing anchor ../../../docs/guide.md#gone',
    '.agents/skills/demo/SKILL.md:1: missing path `src/decide.js`',
    'AGENTS.md:1: missing path `tools/sync-skills.js`',
  ]);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish('check-links: dead backticked repo paths in skills and AGENTS.md fail, globs and placeholders pass');
