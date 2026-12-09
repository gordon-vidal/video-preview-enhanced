'use strict';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { mightMatch, exactNames, parse } = require('../vscode/pattern');

const bases = ['ui/ui', 'ui/ui_info', 'ui/ctxmenu', 'wheel-step/wheel_step', 'wheel-step/wheel_step_native', 'inspect/keyconflicts',
  'compare/compare_link', 'compare/compare_ui', 'remote-stream/remote_stream_size', 'seeking/seeking'];
const results = ['', 'open/split-frame', 'size-to-picture', 'bar', 'webgl2', 'start/drop', 'Frame Step', 'ui', 'link/open',
  'wasm/hevc10_4k', 'a/ς', 'a/σ'];
const names = bases.flatMap((base) => results.map((result) => ({ base, name: result ? `${base}/${result}` : base })));
const nameParts = bases.flatMap((base) => base.split('/'));
const known = (text, fold) => nameParts.some((n) => (fold ? n.toLowerCase() : n).includes(text));
const sourceOf = (base) => base.split('/')[1];

// Soundness: whenever a regex matches a name, the scenario that owns it must not be pruned.
const patterns = [
  /^ui\/(ui|ui_info|ctxmenu)$/, /^ui\/(?:ui|ctxmenu)\//, /^(ui|inspect)\/(ui_info|keyconflicts)$/, /wheel_step|keyconflicts|ctxmenu/,
  /^ui\/ui$|^wheel-step\/wheel_step$/, /^ui\/ui/, /compare_(link|ui)/, /size-to-picture/, /link\/open/, /^compare\/compare_link\/open\//,
  /ui\/ui$/, /^ui\/u.*o$/, /^ui\/ui_?info$/, /^(ui)?\/ui$/, /^(a|ui\/ui)(\/.*)?$/, /^ui\/(ui)+$/, /webgl2$/, /^wheel-step\/(wheel_step)(_native)?$/,
  /Frame Step/i, /^UI\/UI$/i, /^(?:ui\/ui|ui\/ctxmenu)\/(bar|webgl2)$/, /^ui\/ui\/{1}bar/, /(^ui|^inspect)\//, /^[a-z-]+\/ctxmenu$/, /^ui\/(?!ui)/,
  /\d/, /ui\/ui\/(?:bar|webgl2)$/, /^$/, /|ui/, /^(ui\/ui|)$/, /wasm\/hevc10_4k/, /hevc10/, /^never{|size-to-picture/, /a{/, /^ui\/ui{2,3}/,
  /^😀?ui\/ui$/u, /^a\/ς$/i, /^a\/σ$/i, /^a\/Σ$/i,
  new RegExp(`^${'('.repeat(40)}ui${')'.repeat(40)}`),
  new RegExp(`${Array.from({ length: 70 }, (_, i) => `x${i}`).join('|')}|webgl2`),
];
for (const re of patterns) {
  for (const { base, name } of names) {
    if (!re.test(name)) continue;
    assert.ok(mightMatch(base, re, { known, resultText: sourceOf(base) }), `${re} matches ${name} but would prune ${base}`);
    assert.ok(mightMatch(base, re, { known }), `${re} matches ${name} but would prune ${base} without result text`);
    assert.ok(mightMatch(base, re), `${re} matches ${name} but would prune ${base} without context`);
  }
}

// Precision: the shapes the runner is given in practice prune the other scenarios.
const prunes = (re, base) => !mightMatch(base, re, { known, resultText: sourceOf(base) });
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
assert.ok(prunes(/^ui\/ui{2}/, 'wheel-step/wheel_step'));

// Result names are assembled at run time, so a pattern that is not a bare scenario or case name selects broadly.
assert.ok(!prunes(/size-to-picture/, 'remote-stream/remote_stream_size'));
assert.ok(!prunes(/wasm\/hevc10_4k/, 'wheel-step/wheel_step'));
assert.ok(!prunes(/never-recorded/, 'ui/ui'));
assert.ok(!prunes(/^never{|size-to-picture/, 'ui/ui'), 'a literal { is not a quantifier');
assert.ok(!prunes(/^😀?ui\/ui$/u, 'ui/ui_info') && !prunes(/^😀?ui\/ui$/u, 'wheel-step/wheel_step'), 'the u flag selects broadly');
assert.ok(!prunes(new RegExp('^😀?ui\\/ui$', 'v'), 'wheel-step/wheel_step'), 'the v flag selects broadly');
assert.ok(!prunes(/^a\/ς$/i, 'a/σ'), 'non-ASCII case folding is left to the engine');
assert.ok(!prunes(new RegExp(`^${'('.repeat(40)}ui${')'.repeat(40)}`), 'wheel-step/wheel_step'), 'deep nesting selects broadly');
assert.ok(!prunes(new RegExp(Array.from({ length: 70 }, (_, i) => `^x${i}`).join('|')), 'wheel-step/wheel_step'), 'over 64 alternatives selects broadly');
assert.equal(parse(`^${'a|'.repeat(63)}a`).length, 64);
assert.throws(() => parse(Array.from({ length: 65 }, (_, i) => `x${i}`).join('|')), /too many/);
assert.throws(() => parse(`${'('.repeat(40)}a${')'.repeat(40)}`), /too deeply/);
assert.deepEqual(parse('a{'), [{ start: false, text: 'a{', open: false, end: false }]);
assert.equal(parse('a{2}b')[0].open, true);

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
assert.deepEqual(exactNames(/^compare\/compare_ui\/.*$|^compare\/compare_ui\/does-not-exist$/), []);
assert.deepEqual(exactNames(/^ui\/ui\/bar$|^ui\/ui\/baz$/), ['ui/ui/bar', 'ui/ui/baz']);

finish('scenario pattern: ok');
