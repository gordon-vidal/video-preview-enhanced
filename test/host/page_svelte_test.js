'use strict';
// The Svelte player over the page (#cfg ui: 'svelte', media/page/SvelteShell.ts): it mounts into #vpe-svelte over the
// same session and surfaces as the legacy view, its overlays own the keys they claim, only it reports tile sizes, and it
// ends before the legacy view. Without its bundle the page shows the legacy view again outside test mode, and fails loudly in it (cfg.debug, VPE_LOG).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('page svelte: all tests ran'));
const PUI = require('../../media/player-ui');
const S = require('../../media/player-state');
const { watchTeardown } = require('../lib/teardown');
const { withPage } = require('./unified-page-fixture');

/** A VpeSvelteUi that records its mounts and disposals; it owns the keys in `owned`. */
function fakeSvelteUi(events) {
  const mounts = [];
  const owned = new Set();
  const api = {
    createSvelteMount: (options) => (ctx) => {
      mounts.push({ options, ctx });
      events.push('svelte mount');
      return { dispose: () => events.push('svelte dispose') };
    },
    ownsPlayerKey: (event) => owned.has(event.key),
  };
  return { api, mounts, owned };
}

/** A uiApi that keeps the legacy view's context and logs its mount and dispose. */
function legacySpy(events) {
  const contexts = [];
  const api = {
    ...PUI,
    mountDesktop: (legacy) => (ctx) => {
      contexts.push(ctx);
      events.push('legacy mount');
      const handle = PUI.mountDesktop(legacy)(ctx);
      return { api: handle.api, dispose: () => { events.push('legacy dispose'); handle.dispose(); } };
    },
  };
  return { api, contexts };
}

const svelteCfg = { ui: 'svelte' };

test('the Svelte player mounts into #vpe-svelte over the page session and surfaces, after the legacy view', () => {
  const events = [];
  const svelte = fakeSvelteUi(events);
  const legacy = legacySpy(events);
  withPage(({ app, $ }) => {
    assert.deepEqual(events, ['legacy mount', 'svelte mount']);
    const [{ ctx, options }] = svelte.mounts;
    assert.equal(ctx.root, $('vpe-svelte'));
    assert.equal(ctx.session, app.playerSession);
    assert.equal(ctx.platform, app.platform);
    assert.equal(ctx.surfaces, legacy.contexts[0].surfaces, 'one set of surfaces for both views');
    assert.equal(ctx.scope, legacy.contexts[0].scope);
    assert.equal(typeof options.subtitles?.adjustSize, 'function', "the legacy view's subtitle look");
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api }, uiApi: legacy.api });
});

test('only the Svelte stage reports tile sizes', () => {
  const events = [];
  const svelte = fakeSvelteUi(events);
  const legacy = legacySpy(events);
  withPage(({ app, posted }) => {
    const before = posted.length;
    legacy.contexts[0].platform.reportTileSize({ tiles: [{ clipId: 'A', w: 10, h: 10 }], fast: false });
    assert.equal(posted.length, before, 'the hidden legacy stage reports nothing');
    assert.equal(typeof legacy.contexts[0].platform.ready, 'function', 'the rest of the platform is there');
    assert.notEqual(legacy.contexts[0].platform.reportTileSize, app.platform.reportTileSize);
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api }, uiApi: legacy.api });
});

test('a key a Svelte overlay owns never reaches the player hotkeys', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ app, doc, send }) => {
    send({ type: 'open' });
    const playing = () => S.getTab(app.ui.getState()).playing;
    const was = playing();
    svelte.owned.add('k');
    doc.fire('keydown', { key: 'k', bubbles: true, cancelable: true });
    assert.equal(playing(), was, 'owned: no play toggle');
    svelte.owned.clear();
    doc.fire('keydown', { key: 'k', bubbles: true, cancelable: true });
    assert.equal(playing(), !was, 'not owned: K toggles play');
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('dispose ends the Svelte player before the legacy view and leaves the page as it was', () => {
  const events = [];
  const svelte = fakeSvelteUi(events);
  const legacy = legacySpy(events);
  let watch = null;
  withPage(({ app }) => {
    app.dispose();
    assert.deepEqual(events, ['legacy mount', 'svelte mount', 'svelte dispose', 'legacy dispose']);
  }, {
    cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api }, uiApi: legacy.api,
    beforeBoot: (dom) => { watch = watchTeardown(dom); },
  });
  watch.assertClean('the page is as it was before the boot');
});

test('outside test mode, without the Svelte bundle the page shows the legacy view and says why', () => {
  withPage(({ doc, $, posted }) => {
    assert.equal(doc.body.classList.contains('vpe-svelte'), false, 'the legacy view is no longer hidden');
    assert.equal($('vpe-svelte'), null);
    assert.ok(posted.some((m) => m.type === 'log' && /svelte ui: media\/dist\/vpe-ui\.js is missing/.test(m.msg)));
  }, { cfg: svelteCfg, beforeBoot: (dom) => dom.doc.body.classList.add('vpe-svelte') });
});

test('without ui: svelte nothing of it is there', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ $ }) => {
    assert.equal($('vpe-svelte'), null);
    assert.equal(svelte.mounts.length, 0);
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('in test mode a missing Svelte bundle fails the boot instead of showing the legacy view', () => {
  assert.throws(
    () => withPage(() => {}, { cfg: { ...svelteCfg, debug: true }, beforeBoot: (dom) => dom.doc.body.classList.add('vpe-svelte') }),
    /svelte ui: media\/dist\/vpe-ui\.js is missing \(test mode/,
  );
});

test('in test mode a missing #vpe-svelte root fails the boot too', () => {
  const svelte = fakeSvelteUi([]);
  assert.throws(
    () => withPage(() => {}, {
      cfg: { ...svelteCfg, debug: true }, extraWidgets: { VpeSvelteUi: svelte.api },
      beforeBoot: (dom) => { dom.doc.getElementById('vpe-svelte')?.remove(); },
    }),
    /#vpe-svelte is missing \(test mode/,
  );
});
