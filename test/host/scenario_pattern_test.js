'use strict';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { mightMatch, exactNames, parse } = require('../vscode/pattern');

const bases = ['ui/ui', 'ui/ui_info', 'ui/ctxmenu', 'wheel-step/wheel_step', 'wheel-step/wheel_step_native', 'inspect/keyconflicts',
  'compare/compare_link', 'compare/compare_ui', 'remote-stream/remote_stream_size', 'seeking/seeking'];
const results = ['', 'open/split-frame', 'size-to-picture', 'bar', 'webgl2', 'start/drop', 'Frame Step', 'ui', 'link/open'];
const names = bases.flatMap((base) => results.map((r) => ({ base, name: r ? `${base}/${r}` : base, result: r })));
const resultText = (base) => results.join('\n') + base.split('/')[1];

// Soundness: whenever a regex matches a name, the scenario that owns it must not be pruned.
const patterns = [
  /^ui\/(ui|ui_info|ctxmenu)$/, /^ui\/(?:ui|ctxmenu)\//, /^(ui|inspect)\/(ui_info|keyconflicts)$/, /wheel_step|keyconflicts|ctxmenu/,
  /^ui\/ui$|^wheel-step\/wheel_step$/, /^ui\/ui/, /compare_(link|ui)/, /size-to-picture/, /link\/open/, /^compare\/compare_link\/open\//,
  /ui\/ui$/, /^ui\/u.*o$/, /^ui\/ui_?info$/, /^(ui)?\/ui$/, /^(a|ui\/ui)(\/.*)?$/, /^ui\/(ui)+$/, /webgl2$/, /^wheel-step\/(wheel_step)(_native)?$/,
  /Frame Step/i, /^UI\/UI$/i, /^(?:ui\/ui|ui\/ctxmenu)\/(bar|webgl2)$/, /^ui\/ui\/{1}bar/, /(^ui|^inspect)\//, /^[a-z-]+\/ctxmenu$/, /^ui\/(?!ui)/, /\d/, /ui\/ui\/(?:bar|webgl2)$/,
  /^$/, /|ui/, /^(ui\/ui|)$/,
];
for (const re of patterns) {
  for (const { base, name, result } of names) {
    if (!re.test(name)) continue;
    assert.ok(mightMatch(base, re, result ? resultText(base) : ''), `${re} matches ${name} but would prune ${base}`);
    assert.ok(mightMatch(base, re, null), `${re} matches ${name} but would prune ${base} without result text`);
  }
}

// Precision: the shapes the runner is given in practice prune the other scenarios.
const prunes = (re, base) => !mightMatch(base, re, resultText(base));
assert.ok(prunes(/^ui\/(ui|ui_info|ctxmenu)$/, 'ui/ui_jumps'));
assert.ok(!prunes(/^ui\/(ui|ui_info|ctxmenu)$/, 'ui/ui_info'));
assert.ok(prunes(/^ui\/(?:ui|ctxmenu)\//, 'ui/ui_info'));
assert.ok(prunes(/wheel_step|keyconflicts|ctxmenu/, 'compare/compare_ui'));
assert.ok(!prunes(/wheel_step|keyconflicts|ctxmenu/, 'wheel-step/wheel_step_native'));
assert.ok(prunes(/^ui\/ui$|^wheel-step\/wheel_step$/, 'ui/ctxmenu'));
assert.ok(prunes(/^(open|nat)ive/, 'open-formats/open_formats'));
assert.ok(!prunes(/^(open|nat)ive/, 'native/native'));
assert.ok(prunes(/^UI\/UI$/i, 'wheel-step/wheel_step'));
assert.ok(!prunes(/^UI\/UI$/i, 'ui/ui'));
assert.ok(!prunes(/size-to-picture/, 'remote-stream/remote_stream_size'), 'a result name in the shared source keeps its scenario');
assert.ok(prunes(/never-recorded/, 'ui/ui'));

// Patterns that cannot be read select broadly.
for (const re of [/^ui\/(?!ui)/, /^(?<scenario>ui)\/ui$/, /\d+/]) assert.ok(!prunes(re, 'compare/compare_ui'), String(re));
assert.deepEqual(parse('^a$|^b'), [
  { start: true, text: 'a', open: false, end: true }, { start: true, text: 'b', open: false, end: false }]);

assert.deepEqual(exactNames(/^(ui\/ui|ui\/ctxmenu)$/), ['ui/ui', 'ui/ctxmenu']);
assert.deepEqual(exactNames(/^ui\/ui\/size.to.picture$/), []);
assert.deepEqual(exactNames(/^ui\/ui\/bar\.x$/), ['ui/ui/bar.x']);
assert.deepEqual(exactNames(/^ui\/ui\/(bar|baz)/), []);
assert.deepEqual(exactNames(/^ui\/ui\/(bar|baz)$/), []);
assert.deepEqual(exactNames(/^(?:ui\/ui\/bar|ui\/ui\/baz)$/), ['ui/ui/bar', 'ui/ui/baz']);
assert.deepEqual(exactNames(/^UI\/UI$/i), []);

finish('scenario pattern: ok');
