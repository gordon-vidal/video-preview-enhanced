'use strict';
// node test/run.js unit --grep web_file_bar: apps/web/src/file-bar.ts, the web player's file bar. It sits before the
// player, starts empty with one Open video… button and a mounted, empty live region, hands a picked file over once and
// clears the input, names the file on screen and says what a pick did, with a Dismiss button only while it says
// something. Disposed (on pagehide), it leaves the page as it found it, at any point and twice, and a late pick does nothing.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const esbuild = require('esbuild');
const { createDom } = require('./fake-dom');
const { runTeardownContract } = require('../lib/teardown');

const WEB = path.resolve(__dirname, '..', '..', 'apps', 'web', 'src');
const out = esbuild.buildSync({
  entryPoints: [path.join(WEB, 'file-bar.ts')], bundle: true, format: 'cjs', platform: 'node', target: 'es2022', write: false,
});
const mod = new Module('file-bar');
mod._compile(out.outputFiles[0].text, path.join(WEB, 'file-bar.bundle.js'));
const { FileBar } = mod.exports;

function page() {
  const dom = createDom('<header class="vpe-site"></header><div id="vpe-svelte"></div>');
  const opened = [];
  const mount = () => {
    const bar = new FileBar(dom.doc, (f) => opened.push(f.name));
    bar.placeBefore(dom.$('vpe-svelte'));
    return bar;
  };
  const q = (sel) => dom.doc.body.querySelector(sel);
  /** The browser's chooser hands `name` to the hidden input. */
  const pick = (name) => {
    const input = q('input');
    if (!input) return;
    input.files = [{ name }];
    input.value = `C:\\fakepath\\${name}`;
    input.fire('change');
  };
  return { dom, opened, mount, q, pick };
}

{
  const { dom, opened, mount, q, pick } = page();
  const bar = mount();
  const order = dom.doc.body.childNodes.filter((n) => n.nodeType === 1).map((n) => n.className || n.id);
  assert.deepEqual(order, ['vpe-site', 'vpe-web-file', 'vpe-svelte'], 'between the site header and the player, outside both');
  const root = q('.vpe-web-file');
  assert.equal(root.dataset.state, 'empty', 'empty before the first file');
  const buttons = root.querySelectorAll('button').filter((b) => !b.hidden).map((b) => b.textContent);
  assert.deepEqual(buttons, ['Open video…'], 'one visible action, Open video…');
  assert.equal(root.querySelectorAll('[role="status"]').length, 1, 'the live region is mounted while empty');
  assert.equal(q('.vpe-web-status').classList.contains('is-on'), false);
  const input = q('input');
  assert.ok(input.hidden && input.tabIndex === -1 && input.getAttribute('aria-hidden') === 'true', 'the input is out of sight and the tab order');

  let chooser = 0;
  input.addEventListener('click', () => chooser++);
  q('.vpe-web-open').click();
  assert.equal(chooser, 1, 'Open video… opens the browser\'s chooser');
  pick('a.mp4');
  assert.deepEqual(opened, ['a.mp4'], 'the picked file is handed over once');
  assert.equal(input.value, '', 'the input is cleared, so the same file can be picked again');
  input.files = [];
  input.fire('change');
  assert.deepEqual(opened, ['a.mp4'], 'a cancelled chooser hands nothing over');

  bar.show('a.mp4');
  assert.equal(root.dataset.state, 'loaded');
  assert.equal(q('.vpe-web-file-name').textContent, 'a.mp4', 'the file on screen is named beside the button');
  bar.say('“b.mp4” cannot play. Still showing “a.mp4”.');
  assert.ok(q('.vpe-web-status').classList.contains('is-on'));
  assert.equal(q('.vpe-web-dismiss').hidden, false, 'Dismiss shows with a message');
  q('.vpe-web-dismiss').click();
  assert.equal(q('[role="status"]').textContent, '', 'Dismiss clears the message');
  assert.equal(q('.vpe-web-dismiss').hidden, true);
  assert.equal(root.querySelectorAll('[role="status"]').length, 1, 'the live region stays mounted');
}

(async () => {
  const ran = await runTeardownContract(() => {
    const p = page();
    const before = p.dom.doc.body.innerHTML;
    return {
      dom: p.dom,
      mount: p.mount,
      dispose: (bar) => bar.dispose(),
      interact: (bar) => {
        bar.show('a.mp4');
        bar.say('a message');
        const input = p.q('input');
        return () => {
          input.files = [{ name: 'late.mp4' }];
          input.fire('change');
          bar.show('late.mp4');
          bar.say('late');
        };
      },
      effects: () => ({ opened: p.opened.slice(), html: p.dom.doc.body.innerHTML }),
      works: (bar) => {
        bar.show('b.mp4');
        p.pick('b.mp4');
        assert.deepEqual(p.opened, ['b.mp4'], 'a remounted bar hands its pick over');
      },
      extra: () => (p.dom.doc.body.innerHTML === before ? [] : ['the file bar is still in the page']),
    };
  });
  assert.equal(ran.length, 4);
  finish('web file bar: placed before the player, one Open video… action, a mounted live region, and a clean teardown');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
