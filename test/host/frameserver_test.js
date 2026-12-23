'use strict';
// node test/host/frameserver_test.js: NativeDecoder's automatic fallback to postMessage when the webview cannot use
// the localhost frame server. The server itself (src/frameserver.js) is in test/vitest/frameserver.test.ts.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { NativeDecoder } = require('../../src/native');

const origin = 'vscode-webview://abc';

(async () => {
  // NativeDecoder: a rejected negotiation picks the message cap before starting ffmpeg.
  const posted = [];
  const nd = new NativeDecoder({ origin, tools: {}, file: 'x', probed: { video: { width: 3840, height: 2160 } },
    post: (m) => { posted.push(m); if (m.type === 'link') nd.handle({ type: 'transport', failed: 'HTTP 403' }); },
    postRaw() {}, log() {}, transport: 'http', maxHeight: 2160, messageMaxHeight: 1080 });
  nd.startAt = (t) => assert.strictEqual(t, 0);
  await nd.open();
  assert.strictEqual(nd.link, 'message');
  assert.deepStrictEqual(posted.map((m) => m.type), ['link', 'streams']);
  assert.strictEqual(posted[1].info.video.height, 1080);
  nd.dispose();
  // 'message' never opens a channel.
  assert.strictEqual(await new NativeDecoder({ tools: {}, file: 'x', post() {}, postRaw() {}, log() {} }).openChannel(), null);

  finish('frameserver: ok');
})().catch((e) => { console.error(e); process.exit(1); });
