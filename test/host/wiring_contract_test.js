'use strict';
// node test/run.js unit --grep wiring_contract: every page-to-host message src/ts/unified-session.ts handles has a sender
// in the page (media/*.js, media/{session,platform,page,ui}/*.ts).
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const MEDIA = path.join(ROOT, 'media');

const sourcesIn = (dir, re) => fs.readdirSync(dir).filter((f) => re.test(f))
  .map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
const senderSrc = [sourcesIn(MEDIA, /\.js$/), ...['session', 'platform', 'page', 'ui'].map((dir) => sourcesIn(path.join(MEDIA, dir), /\.ts$/))]
  .join('\n');

{ // Every page-to-host message `case '...'` handled by src/ts/unified-session.ts must have a sender in the page.
  const sessionSrc = fs.readFileSync(path.join(ROOT, 'src', 'ts', 'unified-session.ts'), 'utf8');
  const cases = [...new Set([...sessionSrc.matchAll(/case\s+'([a-zA-Z0-9_-]+)'\s*:/g)].map((m) => m[1]))];
  assert.ok(cases.length >= 20, `expected >= 20 session message cases, found ${cases.length}`);
  // 'readBlock' is sent dynamically by the libav worker bridge; every other case is posted literally.
  const DYNAMIC_SENDERS = new Set(['readBlock']);
  const missing = cases.filter((c) => !DYNAMIC_SENDERS.has(c) && !new RegExp(`['"]${c}['"]`).test(senderSrc));
  assert.deepStrictEqual(missing, [], `session message cases with no sender in the page: ${missing.join(', ')}`);
}

finish('wiring_contract: ok');
