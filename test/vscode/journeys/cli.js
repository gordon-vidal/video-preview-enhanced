'use strict';
// Command line of test/vscode/journeys/run.js: pure, so test/host/journeys_cli_test.js checks it without VS Code.

/** @returns {{ grep: RegExp | null, json: string | null, list: boolean, error?: string }} */
function parseArgs(argv) {
  const out = { grep: null, json: null, list: false };
  const value = (name) => {
    const i = argv.indexOf(name);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    return v === undefined || v.startsWith('--') ? '' : v;
  };
  const unknown = argv.filter((a, i) => a.startsWith('--') && !['--grep', '--json', '--list'].includes(a) && argv[i - 1] !== a);
  if (unknown.length) return { ...out, error: `unknown option ${unknown[0]}` };
  out.list = argv.includes('--list');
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

/** The journeys to run, in definition order. */
function select(journeys, grep) {
  return journeys.filter((j) => !grep || grep.test(j.name));
}

module.exports = { parseArgs, select };
