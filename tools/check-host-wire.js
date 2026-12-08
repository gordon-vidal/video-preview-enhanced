'use strict';
// verify:fast: the host -> page wire, both ways. Every message type src/ posts to the page has exactly one decoder
// (or is listed as ignored), every decoder has a message src/ posts, and both match the schemas (HostToPageType) in
// media/wire/hostToPage.ts. src/ is read with the TypeScript parser and checker, every logical source once at any depth:
// hand-written src/**/*.js and the canonical src/ts/**/*.ts (never their generated copies). A post call's argument resolves
// to the object literals it can be; one that only forwards a message (a parameter, a spread of one) is skipped. A post
// whose type is a notice id takes its types from the host's notice table, which must name the schemas' hide types.

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { BANNER, walk, sourceOf } = require('./host-js');

const ROOT = path.join(__dirname, '..');
const POST_CALLEES = new Set(['post', 'postRaw', 'postAny', 'postMessage']);
/** Files whose own sender has another name. */
const FILE_CALLEES = { 'src/ts/unified-session.ts': ['send'] };
/**
 * Inner decoder messages: the session wraps each as `{ type: 'nd', m }` (postNativeReply). A key is one file or, ending
 * in '/', every file under that folder (the encoded stream's steps post through their `s` view of it).
 */
const ND_CHANNEL = { 'src/ts/decode/native/native-decoder.ts': ['this.post'], 'src/ts/decode/stream/': ['this.post', 's.post'] };
const ndKeyOf = (file) => Object.keys(ND_CHANNEL).find((k) => (k.endsWith('/') ? file.startsWith(k) : file === k));
/**
 * Post sites whose type is computed, and why. Their types are the notice table's: the keys of a `const <table> = { ... }`
 * in the file, or the schemas' own list when the file has `const <table> = HIDE_NOTICE_TYPES`.
 */
const DYNAMIC = [
  { file: 'src/ts/activation/viewer-deps.ts', arg: '{ type: id }', count: 1, table: 'NOTICE_KEYS', why: 'hideNotice(id) only for an id in NOTICE_KEYS' },
  { file: 'src/ts/viewer/viewer-prefs.ts', arg: '{ type: id }', count: 2, table: 'NOTICES', why: 'only for an id in NOTICES' },
];
const SCHEMA_NOTICES = 'HIDE_NOTICE_TYPES';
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
 * A top-level `const <name> = ...` notice table: the keys of its object literal, `schema` for the schemas' own list,
 * null for anything else.
 * @returns {string[] | 'schema' | null}
 */
function tableKeys(sf, name) {
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || d.name.text !== name || !d.initializer) continue;
      const init = unwrap(d.initializer);
      if (ts.isIdentifier(init) && init.text === SCHEMA_NOTICES) return 'schema';
      if (!ts.isObjectLiteralExpression(init)) return null;
      return init.properties.filter((p) => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)))
        .map((p) => p.name.text);
    }
  }
  return null;
}

/**
 * @param {{ file: string, text: string }[]} sources repo-relative paths
 * @param {readonly string[]} hideTypes the schemas' hide-notice types
 * @returns {{ posted: Map<string, Site[]>, unresolved: string[], dynamicSeen: Map<string, number>, ndSeen: Set<string>,
 *   dynamicProblems: string[] }}
 */
function scanPosts(sources, hideTypes = []) {
  const byName = new Map(sources.map((s) => [path.posix.normalize(s.file), s.text]));
  const options = { allowJs: true, checkJs: false, noEmit: true, noResolve: true, target: ts.ScriptTarget.ES2022 };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang) => {
    const text = byName.get(path.posix.normalize(name.replace(/\\/g, '/')));
    if (text === undefined) return getSourceFile(name, lang);
    return ts.createSourceFile(name, text, lang, true, /\.[cm]?ts$/.test(name) ? ts.ScriptKind.TS : ts.ScriptKind.JS);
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
  const dynamicProblems = [];
  /** @param {typeof DYNAMIC[number]} d @param {ts.SourceFile} sf */
  const dynamicTypes = (d, sf) => {
    const keys = tableKeys(sf, d.table);
    if (keys === 'schema') return [...hideTypes];
    if (!keys) {
      dynamicProblems.push(`${d.file} has no notice table ${d.table} (an object literal or ${SCHEMA_NOTICES}) for ${d.arg}`);
      return [];
    }
    for (const t of hideTypes) if (!keys.includes(t)) dynamicProblems.push(`${d.file} ${d.table} lacks '${t}', a hide-notice type in the schemas`);
    for (const k of keys) if (!hideTypes.includes(k)) dynamicProblems.push(`${d.file} ${d.table} has '${k}', which no hide-notice schema names`);
    return keys;
  };
  const dynamicTypesOf = new Map();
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
      const ndKey = ndKeyOf(file);
      if (ndKey && ND_CHANNEL[ndKey].includes(callee)) { ndSeen.add(ndKey); return; }
      const argText = unwrap(call.arguments[0]).getText(sf);
      const dyn = DYNAMIC.find((d) => d.file === file && d.arg === argText);
      if (dyn) {
        const key = `${file} ${argText}`;
        dynamicSeen.set(key, (dynamicSeen.get(key) || 0) + 1);
        if (!dynamicTypesOf.has(key)) dynamicTypesOf.set(key, dynamicTypes(dyn, sf));
        for (const t of dynamicTypesOf.get(key)) add(t, file, line);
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
  return { posted, unresolved, dynamicSeen, ndSeen, dynamicProblems };
}

/** The schemas' own lists, from the bundle src/ loads (media/wire/, built by build:session). */
function wireSchemas(root = ROOT) {
  const Wire = require(path.join(root, 'media/dist/wire-core'));
  return { contract: [...Wire.HOST_TO_PAGE_TYPES], hideTypes: [...Wire.HIDE_NOTICE_TYPES] };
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

/** Every logical host source once, at any depth: hand-written .js under src/ and .ts under src/ts/, never a generated copy. */
function srcSources(root = ROOT) {
  const rel = (file) => path.relative(root, file).replace(/\\/g, '/');
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const tsDir = path.join(root, 'src', 'ts');
  const handWritten = walk(path.join(root, 'src'), (name) => name.endsWith('.js'), (dir) => dir === tsDir).map(rel)
    .filter((file) => sourceOf(file, root) === file && !read(file).startsWith(BANNER));
  const typed = walk(tsDir, (name) => name.endsWith('.ts') && !name.endsWith('.d.ts')).map(rel);
  return [...handWritten, ...typed].sort().map((file) => ({ file, text: read(file) }));
}

/**
 * @param {{ sources?: { file: string, text: string }[], owners?: Record<string, string[]>, contract?: string[],
 *   hideTypes?: string[], readFile?: (file: string) => string | null }} [o] fixtures replace the repository's parts:
 *   `contract` the schemas' types, `hideTypes` their hide-notice types
 * @returns {{ problems: string[], posted: Map<string, Site[]>, owners: Record<string, string[]> }}
 */
function checkHostWire(o = {}) {
  const sources = o.sources || srcSources();
  const owners = o.owners || decoderOwners();
  const readFile = o.readFile || ((f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { return null; } });
  const schemas = o.contract && o.hideTypes ? null : wireSchemas();
  const contract = o.contract || schemas.contract;
  const hideTypes = o.hideTypes || schemas.hideTypes;
  const { posted, unresolved, dynamicSeen, ndSeen, dynamicProblems } = scanPosts(sources, hideTypes);
  const files = new Set(sources.map((s) => s.file));
  const problems = [...dynamicProblems];
  for (const u of unresolved) problems.push(`a post whose message type cannot be told: ${u} (list it in DYNAMIC with its types)`);
  for (const d of DYNAMIC) {
    if (!files.has(d.file)) continue;
    const seen = dynamicSeen.get(`${d.file} ${d.arg}`) || 0;
    if (seen !== d.count) problems.push(`stale DYNAMIC entry: ${d.file} posts ${d.arg} ${seen} times, listed ${d.count}`);
  }
  for (const [key, callees] of Object.entries(ND_CHANNEL)) {
    const present = [...files].some((f) => ndKeyOf(f) === key);
    if (present && !ndSeen.has(key)) problems.push(`stale ND_CHANNEL entry: ${key} has no ${callees.join(' or ')}(...) call`);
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

module.exports = { checkHostWire, scanPosts, srcSources, decoderOwners, wireSchemas, DYNAMIC, NOT_FROM_SRC };
