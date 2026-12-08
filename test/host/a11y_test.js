'use strict';
// node test/run.js unit --grep a11y: keyboard ownership (media/modes.js ownsKey: which keys the focused
// control keeps from the player's shortcuts) and the focus styles in media/player.css and media/compare.css.
// The pages themselves are checked in a real VS Code: test/vscode/cases/ui.js.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const VpeModes = require('../../media/modes');

// ---- ownsKey ----------------------------------------------------------------------------
const el = (tagName, o = {}) => ({
  nodeType: 1, tagName, type: o.type || '', isContentEditable: !!o.editable,
  getAttribute: (n) => (n === 'role' ? o.role || null : null),
  matches: (sel) => sel === ':focus-visible' && !!o.focusVisible,
});
const owns = (target, key = 'x', mods = {}) => VpeModes.ownsKey(/** @type {any} */ ({ target, key, ...mods }));

// Fields keep every key.
for (const t of ['text', 'number', 'search', '']) assert.strictEqual(owns(el('INPUT', { type: t }), 'k'), true, `input type=${t}`);
assert.strictEqual(owns(el('TEXTAREA'), ' '), true);
assert.strictEqual(owns(el('SELECT'), 'ArrowDown'), true, 'a list box keeps its arrows');
assert.strictEqual(owns(el('DIV', { editable: true }), 'k'), true);
// Sliders (seek, volume): the player's arrows, Home / End drive them.
assert.strictEqual(owns(el('INPUT', { type: 'range' }), 'ArrowLeft'), false);
// Checkbox / radio keep Space only.
assert.strictEqual(owns(el('INPUT', { type: 'radio' }), ' '), true);
assert.strictEqual(owns(el('INPUT', { type: 'checkbox' }), 'k'), false);
// A button reached with the keyboard keeps Space / Enter (they click it); other keys are the player's.
const kbButton = el('BUTTON', { focusVisible: true });
assert.strictEqual(owns(kbButton, ' '), true);
assert.strictEqual(owns(kbButton, 'Enter'), true);
assert.strictEqual(owns(kbButton, 'k'), false);
assert.strictEqual(owns(el('DIV', { role: 'menuitemradio', focusVisible: true }), ' '), true);
// Clicked with the mouse (focus without :focus-visible): Space still plays and pauses.
assert.strictEqual(owns(el('BUTTON', { focusVisible: false }), ' '), false);
// Keys sent to the document (the Tools menu's press(), the test hook) are always the player's.
assert.strictEqual(owns({ nodeType: 9 }, ' '), false);
assert.strictEqual(owns(null, ' '), false);
// isToolKey is unchanged: tool keys only.
assert.strictEqual(VpeModes.isToolKey(/** @type {any} */ ({ key: 'w' })), true);
assert.strictEqual(VpeModes.isToolKey(/** @type {any} */ ({ key: ' ' })), false);

// ---- the pages' styles ------------------------------------------------------------------
const playerStyles = fs.readFileSync(path.join(__dirname, '../../media/player.css'), 'utf8');
assert.match(playerStyles, /#seek:focus:not\(:focus-visible\), #volume:focus:not\(:focus-visible\) \{ outline: none; \}/);
assert.match(playerStyles, /#seek:focus-visible, #volume:focus-visible \{ outline: 1px solid var\(--vpe-focus\); outline-offset: 2px; \}/);
assert.match(playerStyles, /\.vol-wrap:not\(\.no-audio\):hover \.vol-slide/, 'no-audio keeps the volume slider folded');
assert.match(playerStyles, /\.vol-wrap\.no-audio #mute \{ opacity: 0\.4;/, 'no-audio dims the disabled mute button');
// Narrow panes shed bar buttons in steps; the step buttons go only at the last one.
const ladder = [...playerStyles.matchAll(/@media \(max-width: (\d+)px\) \{([\s\S]*?)\n\}/g)].map((m) => [Number(m[1]), m[2]]);
// The folder capsule goes at 750 px: with it the single player's bar needs about 737 px (maintainer, 2026-11-27).
assert.deepStrictEqual(ladder.map((m) => m[0]), [750, 640, 500, 400, 320, 250], 'narrow bar steps');
// The folder capsule goes first (Shift+N / Shift+P and a right-click on the step buttons remain).
assert.match(ladder[0][1], /^\s*#row #folderCap \{ display: none; \}\s*$/, 'below 750 px only the folder capsule goes');
for (const [w, css] of ladder) {
  if (w > 250) assert.doesNotMatch(css, /#prev|#next|\.stepw|#play|#cog|#full|#now/, `${w} px keeps Play, the step buttons, the time, Settings, Fullscreen`);
}
assert.match(ladder[5][1], /\.stepw \{ display: none; \}/, 'below 250 px the step buttons go');
assert.match(ladder[4][1], /\.vol-wrap \{ display: none; \}/, 'below 320 px Mute and volume go (M and the arrow keys remain)');
// The notice takes the theme surface through the one card rule (docs/DESIGN.md), so it follows every theme.
assert.match(playerStyles, /#notice, #toast[^{]*\{[^}]*background: var\(--vpe-surface-float\)/);

// Dense styling uses the same buttons and focus reveal as the regular tiles.
const cmpStyles = fs.readFileSync(path.join(__dirname, '../../media/compare.css'), 'utf8');
assert.match(cmpStyles, /\.cell:focus-within \.ov \{ opacity: 1; \}/);
assert.match(cmpStyles, /#cells\.dense \.pill:focus-visible \{ outline-color: var\(--vpe-focus\); \}/);

finish('a11y_test: ok');
