'use strict';
// node test/run.js unit --grep a11y: the theme styles in media/player.css. Which keys a focused control keeps from the
// player's shortcuts is ui/src/lib/inputRouter.ts, tested in ui/test/input-router.test.ts; the pages themselves are
// checked in a real VS Code: test/vscode/cases/ui.js.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
// ---- the pages' styles ------------------------------------------------------------------
const playerStyles = fs.readFileSync(path.join(__dirname, '../../media/player.css'), 'utf8');
// The notice takes the theme surface through the one card rule (docs/DESIGN.md), so it follows every theme.
assert.match(playerStyles, /#notice,\s*#toast[^{]*\{[^}]*background: var\(--vpe-surface-float\)/);

finish('a11y_test: ok');
