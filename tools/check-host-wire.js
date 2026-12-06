'use strict';
// verify:fast: the host -> page wire, both ways. Every message type src/ posts to the page has exactly one decoder
// (or is listed as ignored), every decoder has a message src/ posts, and both match HostToPageType in
// media/unified-contracts.d.ts. src/ is read with the TypeScript parser and checker: a post call's argument resolves
// to the object literals it can be; one that only forwards a message (a parameter, a spread of one) is skipped.

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const POST_CALLEES = new Set(['post', 'postRaw', 'postAny', 'postMessage']);
/** Files whose own sender has another name. */
const FILE_CALLEES = { 'src/unified-session.js': ['send'] };
/** Inner native-decoder messages: the session wraps each as `{ type: 'nd', m }` (postNativeReply). */
const ND_CHANNEL = { 'src/native.js': 'this.post', 'src/stream.js': 'this.post' };
/** Post sites whose type is computed: the types each can be, and why. */
const DYNAMIC = [
  { file: 'src/extension.js', arg: '{ type: id }', count: 1, types: ['hideReducedResNotice', 'hideSlowPlaybackNotice'],
    why: 'hideNotice(id) only for an id in NOTICE_KEYS' },
  { file: 'src/unified-viewer.js', arg: '{ type: id }', count: 2, types: ['hideReducedResNotice', 'hideSlowPlaybackNotice'],
    why: 'only for an id in NOTICES' },
];
/** Decoded types src/ does not post, and the file that does (checked to still post it). */
const NOT_FROM_SRC = { open: { file: 'test/sim/page.js', why: 'the simulated host boots its page with it' } };

/** @typedef {{ file: string, line: number }} Site */

function unwrap(e) {
  let x = e;
  while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isTypeAssertionExpression(x)
    || ts.isNonNullExpression(x) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(x))) x = x.expression;
  return x;
}

function calleeName(call) {
  const c = call.expression;
  if (ts.isIdentifier(c)) return c.text;
  if (ts.isPropertyAccessExpression(c) || ts.isPropertyAccessChain?.(c)) return c.name.text;
  return null;
}

/**
 * The message types an argument can be: string[] when every branch is a literal type, 'forward' when it only passes
 * on a message it was given, null when neither can be told.
 */
function typesOf(arg, checker, depth = 0) {
  const e = unwrap(arg);
  if (depth > 8) return null;
  if (ts.isConditionalExpression(e)) {
    const a = typesOf(e.whenTrue, checker, depth + 1);
    const b = typesOf(e.whenFalse, checker, depth + 1);
    if (a === null || b === null) return null;
    if (a === 'forward' || b === 'forward') return a === b ? 'forward' : null;
    return [...a, ...b];
  }
  if (ts.isObjectLiteralExpression(e)) {
    const typeProp = [...e.properties].reverse().find((p) => ts.isPropertyAssignment(p) && p.name.getText() === 'type');
    if (typeProp) {
      const init = unwrap(typeProp.initializer);
      return ts.isStringLiteralLike(init) ? [init.text] : null;
    }
    const spreads = e.properties.filter(ts.isSpreadAssignment);
    if (!spreads.length) return null;
    return spreads.every((s) => typesOf(s.expression, checker, depth + 1) === 'forward') ? 'forward' : null;
  }
  if (ts.isIdentifier(e)) {
    const symbol = checker.getSymbolAtLocation(e);
    const decl = symbol && (symbol.valueDeclaration || (symbol.declarations || [])[0]);
    if (!decl) return null;
    if (ts.isParameter(decl)) return 'forward';
    if (ts.isVariableDeclaration(decl)) {
      if (ts.isForOfStatement(decl.parent.parent)) return 'forward';
      return decl.initializer ? typesOf(decl.initializer, checker, depth + 1) : null;
    }
    return null;
  }
  return null;
}

/**
 * @param {{ file: string, text: string }[]} sources repo-relative paths
 * @returns {{ posted: Map<string, Site[]>, unresolved: string[], dynamicSeen: Map<string, number>, ndSeen: Set<string> }}
 */
function scanPosts(sources) {
  const byName = new Map(sources.map((s) => [path.posix.normalize(s.file), s.text]));
  const options = { allowJs: true, checkJs: false, noEmit: true, noResolve: true, target: ts.ScriptTarget.ES2022 };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang) => {
    const text = byName.get(path.posix.normalize(name.replace(/\\/g, '/')));
    return text !== undefined ? ts.createSourceFile(name, text, lang, true, ts.ScriptKind.JS) : getSourceFile(name, lang);
  };
  host.fileExists = (name) => byName.has(path.posix.normalize(name.replace(/\\/g, '/')));
  host.readFile = (name) => byName.get(path.posix.normalize(name.replace(/\\/g, '/')));
  host.getCurrentDirectory = () => '';
  const program = ts.createProgram([...byName.keys()], options, host);
  const checker = program.getTypeChecker();
  const posted = new Map();
  const unresolved = [];
  const dynamicSeen = new Map();
  const ndSeen = new Set();
  for (const file of byName.keys()) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const names = new Set([...POST_CALLEES, ...(FILE_CALLEES[file] || [])]);
    const visit = (n) => {
      if (ts.isCallExpression(n) && n.arguments.length) {
        const name = calleeName(n);
        if (name && names.has(name)) record(n);
      }
      ts.forEachChild(n, visit);
    };
    const record = (call) => {
      const line = sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1;
      const callee = call.expression.getText(sf);
      if (ND_CHANNEL[file] === callee) { ndSeen.add(file); return; }
      const argText = unwrap(call.arguments[0]).getText(sf);
      const dyn = DYNAMIC.find((d) => d.file === file && d.arg === argText);
      if (dyn) {
        const key = `${file} ${argText}`;
        dynamicSeen.set(key, (dynamicSeen.get(key) || 0) + 1);
        for (const t of dyn.types) add(t, file, line);
        return;
      }
      const types = typesOf(call.arguments[0], checker);
      if (types === 'forward') return;
      if (types === null) { unresolved.push(`${file}:${line} ${callee}(${argText.slice(0, 60)})`); return; }
      for (const t of types) add(t, file, line);
    };
    const add = (type, f, line) => {
      if (!posted.has(type)) posted.set(type, []);
      posted.get(type).push({ file: f, line });
    };
    visit(sf);
  }
  return { posted, unresolved, dynamicSeen, ndSeen };
}

/** The string literal members of a type alias in a declaration file. */
function unionMembers(file, text, alias) {
  const options = { noEmit: true, noResolve: true, target: ts.ScriptTarget.ES2022, types: [] };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang) => (name === file ? ts.createSourceFile(name, text, lang, true) : getSourceFile(name, lang));
  const program = ts.createProgram([file], options, host);
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(file);
  const decl = sf && sf.statements.find((s) => ts.isTypeAliasDeclaration(s) && s.name.text === alias);
  if (!decl) throw new Error(`check-host-wire: no type ${alias} in ${file}`);
  const type = checker.getTypeAtLocation(decl.name);
  const parts = type.isUnion() ? type.types : [type];
  return parts.filter((t) => t.isStringLiteral()).map((t) => t.value);
}

/** The decoders' own lists, from the bundles the page loads. */
function decoderOwners(root = ROOT) {
  const Session = require(path.join(root, 'media/dist/session-core'));
  const Platform = require(path.join(root, 'media/dist/platform-core'));
  return {
    'engine host (platform)': [...Platform.VSCODE_HOST_REPLY_TYPES],
    'page platform (session)': [...Session.PLATFORM_WIRE_TYPES],
    'session': [...Session.SESSION_MESSAGE_TYPES],
    'view tiles (session)': [...Session.TILE_MESSAGE_TYPES],
    'page root (session)': [...Session.PAGE_ROOT_TYPES],
    'ignored by the route': [...Session.IGNORED_HOST_TYPES],
  };
}

function srcSources(root = ROOT) {
  return fs.readdirSync(path.join(root, 'src')).filter((f) => f.endsWith('.js')).sort()
    .map((f) => ({ file: `src/${f}`, text: fs.readFileSync(path.join(root, 'src', f), 'utf8') }));
}

/**
 * @param {{ sources?: { file: string, text: string }[], owners?: Record<string, string[]>, contract?: string[],
 *   readFile?: (file: string) => string | null }} [o] fixtures replace the repository's parts
 * @returns {{ problems: string[], posted: Map<string, Site[]>, owners: Record<string, string[]> }}
 */
function checkHostWire(o = {}) {
  const sources = o.sources || srcSources();
  const owners = o.owners || decoderOwners();
  const readFile = o.readFile || ((f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { return null; } });
  const dts = 'media/unified-contracts.d.ts';
  const contract = o.contract || unionMembers(dts, readFile(dts) || '', 'HostToPageType');
  const { posted, unresolved, dynamicSeen, ndSeen } = scanPosts(sources);
  const files = new Set(sources.map((s) => s.file));
  const problems = [];
  for (const u of unresolved) problems.push(`a post whose message type cannot be told: ${u} (list it in DYNAMIC with its types)`);
  for (const d of DYNAMIC) {
    if (!files.has(d.file)) continue;
    const seen = dynamicSeen.get(`${d.file} ${d.arg}`) || 0;
    if (seen !== d.count) problems.push(`stale DYNAMIC entry: ${d.file} posts ${d.arg} ${seen} times, listed ${d.count}`);
  }
  for (const [file, callee] of Object.entries(ND_CHANNEL)) {
    if (files.has(file) && !ndSeen.has(file)) problems.push(`stale ND_CHANNEL entry: ${file} has no ${callee}(...) call`);
  }
  const owner = new Map();
  for (const [name, types] of Object.entries(owners)) {
    for (const t of types) {
      if (owner.has(t)) problems.push(`'${t}' has two decoders: ${owner.get(t)} and ${name}`);
      else owner.set(t, name);
    }
  }
  for (const [type, sites] of posted) {
    if (!owner.has(type)) {
      const where = sites.map((s) => `${s.file}:${s.line}`).join(', ');
      problems.push(`'${type}' is posted by src/ without a decoder (${where})`);
    }
  }
  for (const [type, name] of owner) {
    if (posted.has(type)) continue;
    const other = NOT_FROM_SRC[type];
    if (!other) { problems.push(`'${type}' has a decoder (${name}) but src/ never posts it`); continue; }
    const text = readFile(other.file);
    if (!text || !text.includes(`type: '${type}'`)) {
      problems.push(`stale NOT_FROM_SRC entry: ${other.file} no longer posts '${type}'`);
    }
  }
  for (const type of Object.keys(NOT_FROM_SRC)) {
    if (posted.has(type)) problems.push(`stale NOT_FROM_SRC entry: src/ posts '${type}' now`);
  }
  const inContract = new Set(contract);
  for (const type of owner.keys()) if (!inContract.has(type)) problems.push(`'${type}' is decoded but not in HostToPageType`);
  for (const type of inContract) if (!owner.has(type)) problems.push(`HostToPageType lists '${type}', which no decoder takes`);
  return { problems, posted, owners };
}

if (require.main === module) {
  const { problems, posted } = checkHostWire();
  if (problems.length) {
    for (const p of problems) console.error(`check-host-wire: ${p}`);
    process.exit(1);
  }
  console.log(`check-host-wire: ${posted.size} message types, each posted by src/ and decoded once`);
}

module.exports = { checkHostWire, scanPosts, decoderOwners, DYNAMIC, NOT_FROM_SRC };
