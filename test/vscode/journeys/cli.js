'use strict';
// Command line of test/vscode/journeys/run.js: pure, so test/host/journeys_cli_test.js checks it without VS Code.

const UI_MODES = ['legacy', 'svelte', 'both'];

/** @returns {{ ui: string[], grep: RegExp | null, json: string | null, list: boolean, error?: string }} */
function parseArgs(argv) {
  const out = { ui: ['legacy'], grep: null, json: null, list: false };
  const value = (name) => {
    const i = argv.indexOf(name);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    return v === undefined || v.startsWith('--') ? '' : v;
  };
  const unknown = argv.filter((a, i) => a.startsWith('--') && !['--ui', '--grep', '--json', '--list'].includes(a) && argv[i - 1] !== a);
  if (unknown.length) return { ...out, error: `unknown option ${unknown[0]}` };
  out.list = argv.includes('--list');
  const ui = value('--ui');
  if (ui !== undefined) {
    if (!UI_MODES.includes(ui)) return { ...out, error: `--ui must be one of ${UI_MODES.join('|')} (got "${ui}")` };
    out.ui = ui === 'both' ? ['legacy', 'svelte'] : [ui];
  }
  const grep = value('--grep');
  if (grep !== undefined) {
    if (!grep) return { ...out, error: '--grep needs a non-empty pattern; refusing to run zero or all journeys by accident' };
    try { out.grep = new RegExp(grep); } catch (e) { return { ...out, error: `--grep is not a regex: ${e.message}` }; }
  }
  const json = value('--json');
  if (json !== undefined) {
    if (!json) return { ...out, error: '--json needs a file path' };
    out.json = json;
  }
  return out;
}

/** The journeys to run for one UI mode, in definition order. */
function select(journeys, grep, ui) {
  return journeys.filter((j) => j.uis.includes(ui) && (!grep || grep.test(j.name)));
}

module.exports = { parseArgs, select, UI_MODES };
