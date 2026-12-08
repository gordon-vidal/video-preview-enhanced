'use strict';
// The page root's decoder routes are typed against the wire contract (media/unified-contracts.d.ts HostToPageType):
// the real table compiles, and the same file with a misspelled route does not. Both compile in memory with
// config/tsconfig.page.json, nothing is written.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const path = require('path');
const ts = require('typescript');

after(() => finish('decoder routes contract: all tests ran'));

const ROOT = path.resolve(__dirname, '../..');
const ROUTES = path.join(ROOT, 'media/page/decoderRoutes.ts');

/** Diagnostics of decoderRoutes.ts, its text changed by `edit`. */
function diagnosticsWith(edit) {
  const config = ts.getParsedCommandLineOfConfigFile(path.join(ROOT, 'config/tsconfig.page.json'), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); },
  });
  const host = ts.createCompilerHost(config.options);
  const readFile = host.readFile.bind(host);
  const same = (f) => path.resolve(f).toLowerCase() === ROUTES.toLowerCase();
  host.readFile = (f) => (same(f) ? edit(readFile(f)) : readFile(f));
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (f, lang, onError) => (same(f)
    ? ts.createSourceFile(f, edit(readFile(f)), lang) : getSourceFile(f, lang, onError));
  const program = ts.createProgram([ROUTES], config.options, host);
  return ts.getPreEmitDiagnostics(program)
    .filter((d) => d.file && same(d.file.fileName))
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

test('the decoder routes compile against the wire contract', () => {
  assert.deepEqual(diagnosticsWith((src) => src), []);
});

test('a misspelled decoder route does not compile', () => {
  const misspelled = (src) => {
    assert.ok(src.includes('  exactFrame: '), 'the table has the exactFrame route');
    return src.replace('  exactFrame: ', '  exactFrmae: ');
  };
  const errors = diagnosticsWith(misspelled);
  assert.ok(errors.some((e) => e.includes('exactFrmae')), `the misspelling is an error: ${JSON.stringify(errors)}`);
});
