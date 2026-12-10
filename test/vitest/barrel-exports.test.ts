import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BARRELS = ['session', 'playback', 'engine', 'page'].map((core) => `media/${core}/index.ts`);
const PRODUCTION = ['media', 'ui/src', 'src/ts', 'apps/web/src'];
const SKIP_DIRS = new Set(['dist', 'libav-vpe', 'node_modules']);
const SOURCE = /\.(?:ts|js|svelte)$/;
/** Exports read by verify:fast verifiers and contract tests (not removable debt). */
const VERIFIER_EXPORTS: readonly string[] = [
  'TILE_MESSAGE_TYPES (media/session/VsCodeHostAdapter.ts)',
  'IGNORED_HOST_TYPES (media/session/VsCodeHostRoute.ts)',
  'PAGE_ROOT_TYPES (media/session/VsCodePageWire.ts)',
  'PLATFORM_WIRE_TYPES (media/session/PlatformWire.ts)',
  'WORKER_COMMAND_TYPES (media/engine/worker-protocol.ts)',
];
/** Test-only exports that predate this check: shrink it, never add to it. */
const TEST_ONLY_BASELINE: readonly string[] = [
  'movesTo (media/session/TileMessagePolicy.ts)',
  'createSeekPlanner (media/playback/seek-planner.ts)',
  'onPicture (media/playback/seek-planner.ts)',
  'shownFrameAt (media/playback/timeline.ts)',
  'NullVideoSink (media/engine/video-sink.ts)',
  'describeUnknownWorkerMessage (media/engine/worker-protocol.ts)',
  'isWorkerCommand (media/engine/worker-protocol.ts)',
  'DECODER_TYPES (media/page/decoderRoutes.ts)',
];
const ALLOWED_NON_PROD: readonly string[] = [...VERIFIER_EXPORTS, ...TEST_ONLY_BASELINE];

interface BarrelExport {
  readonly name: string;
  readonly module: string;
  readonly barrel: string;
}

function walk(dir: string, out: string[]): string[] {
  for (const entry of readdirSync(join(ROOT, dir))) {
    const rel = `${dir}/${entry}`;
    if (statSync(join(ROOT, rel)).isDirectory()) {
      if (!SKIP_DIRS.has(entry)) walk(rel, out);
    } else if (SOURCE.test(entry)) out.push(rel);
  }
  return out;
}

function moduleFile(from: string, specifier: string): string {
  const base = relative(ROOT, resolve(ROOT, dirname(from), specifier)).replace(/\\/g, '/');
  return base.endsWith('.ts') ? base : `${base}.ts`;
}

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true);
}

function isTypeDeclaration(node: ts.Statement): boolean {
  return ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node);
}

/** Value exports declared in `file` itself (what a namespace re-export exposes). */
function ownValueExports(file: string): string[] {
  const names: string[] = [];
  for (const node of parse(file).statements) {
    if (isTypeDeclaration(node) || !ts.canHaveModifiers(node)) continue;
    if (!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) if (ts.isIdentifier(d.name)) names.push(d.name.text);
    } else if (
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) &&
      node.name
    ) {
      names.push(node.name.text);
    }
  }
  return names;
}

/** Every value a barrel hands out, with the module that declares it. */
function barrelExports(barrel: string): BarrelExport[] {
  const out: BarrelExport[] = [];
  for (const node of parse(barrel).statements) {
    if (
      !ts.isExportDeclaration(node) ||
      node.isTypeOnly ||
      !node.moduleSpecifier ||
      !ts.isStringLiteral(node.moduleSpecifier)
    )
      continue;
    const module = moduleFile(barrel, node.moduleSpecifier.text);
    const clause = node.exportClause;
    if (clause && ts.isNamespaceExport(clause)) {
      for (const name of ownValueExports(module)) out.push({ name, module, barrel });
    } else if (clause && ts.isNamedExports(clause)) {
      for (const s of clause.elements)
        if (!s.isTypeOnly) out.push({ name: (s.propertyName ?? s.name).text, module, barrel });
    }
  }
  return out;
}

describe('bundle barrels export no dead code', () => {
  const files = PRODUCTION.flatMap((dir) => walk(dir, []));
  const texts = new Map(files.map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]));

  const deadIn = (barrel: string): string[] =>
    barrelExports(barrel)
      .filter(({ name }) => {
        const word = new RegExp(`\\b${name}\\b`, 'g');
        const uses = (file: string, text: string): number =>
          BARRELS.includes(file) ? 0 : (text.match(word) ?? []).length;
        return [...texts].reduce((n, [file, text]) => n + uses(file, text), 0) <= 1;
      })
      .map(({ name, module }) => `${name} (${module})`);

  it.each(BARRELS)('%s: production code names every value export beyond its declaration', (barrel) => {
    expect(barrelExports(barrel).length).toBeGreaterThan(0);
    const dead = deadIn(barrel).filter((d) => !ALLOWED_NON_PROD.includes(d));
    expect(
      dead,
      'only their own declarations name these: no production code runs them, and tests alone do not keep ' +
        'an export alive',
    ).toEqual([]);
  });

  it('keeps the baseline to exports that are still test-only', () => {
    const dead = BARRELS.flatMap(deadIn);
    expect(
      ALLOWED_NON_PROD.filter((b) => !dead.includes(b)),
      'now used or gone: drop them from the baseline',
    ).toEqual([]);
  });
});
