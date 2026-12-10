'use strict';
// Bug-class-only type-aware ESLint guardrails (no style bikeshedding).
const { builtinModules } = require('node:module');
const path = require('node:path');
const vitest = require('@vitest/eslint-plugin');
const tseslint = require('typescript-eslint');
const { maxFileStatements, statementBudgetProcessor, testShapeProcessor } = require('./eslint-statement-budget.cjs');
const statementCeilings = require('../tools/statement-ratchet.json');

const ROOT = path.resolve(__dirname, '..');
const STRICT_TS = [
  'src/ts/**/*.ts',
  'media/page/**/*.ts',
  'media/session/**/*.ts',
  'media/platform/**/*.ts',
  'media/playback/**/*.ts',
  'media/engine/**/*.ts',
  'media/ui/**/*.ts',
  'media/wire/**/*.ts',
  'ui/src/**/*.ts',
  'apps/web/src/**/*.ts',
];

const DISPATCH_LOOKUP = {
  selector:
    'MemberExpression[computed=true][object.name=/^(?:handlers|dispatch|dispatcher|messageHandlers|commandHandlers)$/i]',
  message: 'Use a Map or exhaustive switch instead of plain-object dynamic key lookup on message dispatchers.',
};
const CHILD_PROCESS_REQUIRE = {
  selector: 'CallExpression[callee.name="require"][arguments.0.value=/^(?:node:)?child_process$/]',
  message: 'Run short-lived child processes through ProcessRunner (src/ts/process-runner.ts).',
};

const PROCESS_EXIT = {
  selector: 'CallExpression[callee.type="MemberExpression"][callee.object.name="process"][callee.property.name="exit"]',
  message: 'Host modules must never terminate the Extension Host process; throw or return an error instead.',
};
const BARE_BUILTIN_REQUIRE = {
  selector: 'CallExpression[callee.name="require"][arguments.0.value=/^(?:fs|path|os|http|https|net|tls|url|crypto|stream|events|util|timers|zlib|buffer)(?:\\x2f.*)?$/]',
  message: "Import Node builtins with the explicit 'node:' prefix.",
};
const BARE_BUILTIN_PATTERN = {
  regex: `^(?:${builtinModules.filter((m) => !m.startsWith('_') && !m.startsWith('node:')).map((m) => m.replace('/', '\/')).join('|')})$`,
  message: "Import Node builtins with the explicit 'node:' prefix.",
};
const BUILTIN_ONLY_IMPORTS = ['error', { patterns: [BARE_BUILTIN_PATTERN] }];

const TEST_FILES = ['test/vitest/**/*.test.ts', 'ui/test/**/*.test.ts'];
const REAL_SLEEP = 'No real timers or sleeps in tests: use vi.useFakeTimers() and vi.advanceTimersByTime (docs/TESTING.md).';
// An injected clock may forward to the global timers (`setTimeout: (fn, ms) => setTimeout(fn, ms)`): fake timers replace them.
const CLOCK_SEAM = ':not(Property > ArrowFunctionExpression.value > CallExpression.body)';
const REAL_TIMERS = [
  { selector: `CallExpression[callee.name=/^set(?:Timeout|Interval)$/]${CLOCK_SEAM}`, message: REAL_SLEEP },
  {
    selector: 'CallExpression[callee.object.name=/^(?:globalThis|global|window|self)$/][callee.property.name=/^set(?:Timeout|Interval)$/]',
    message: REAL_SLEEP,
  },
  { selector: 'ImportDeclaration[source.value=/^(?:node:)?timers(?:\\x2fpromises)?$/]', message: REAL_SLEEP },
];
// Grandfathered sites sit in config/eslint-suppressions.json; the vpe/test-shape processor rejects inline overrides.
const TEST_SHAPE = {
  '@vitest/expect-expect': ['error', { assertFunctionNames: ['expect', 'expectTypeOf', 'assert', 'fc.assert'] }],
  '@vitest/max-expects': ['error', { max: 8 }],
  '@vitest/no-conditional-expect': 'error',
  '@vitest/no-disabled-tests': 'error',
  '@vitest/no-focused-tests': 'error',
  '@vitest/no-standalone-expect': ['error', { additionalTestBlockFunctions: ['afterEach'] }],
  '@vitest/valid-title': 'error',
  '@typescript-eslint/no-explicit-any': 'error',
  'no-restricted-syntax': ['error', DISPATCH_LOOKUP, ...REAL_TIMERS],
};

// Grandfathered functions sit in config/eslint-suppressions.json (--prune-suppressions shrinks it; growing it is human-gated).
const COMPLEXITY_TRIPWIRES = {
  complexity: ['error', 20],
  'max-depth': ['error', 4],
  'max-params': ['error', 4],
  'max-statements': ['error', 40],
  'max-nested-callbacks': ['error', 3],
};

const LIFECYCLE_CALLS = new Set(['setTimeout', 'setInterval', 'requestAnimationFrame']);

function hasSignalOption(node) {
  const optArg = node.arguments && node.arguments[2];
  if (!optArg || optArg.type !== 'ObjectExpression') return false;
  return optArg.properties.some(
    (p) => p.type === 'Property' && !p.computed && p.key.type === 'Identifier' && p.key.name === 'signal',
  );
}

/** A listener on an AbortSignal's own 'abort' event is the teardown hook, not a leak; document/window 'abort' is not. */
function isAbortListener(node) {
  const first = node.arguments && node.arguments[0];
  if (!(first && first.type === 'Literal' && first.value === 'abort')) return false;
  const receiver = node.callee.type === 'MemberExpression' ? node.callee.object : null;
  if (!receiver) return false;
  if (receiver.type === 'Identifier') return /signal/i.test(receiver.name);
  return receiver.type === 'MemberExpression' && !receiver.computed && receiver.property.type === 'Identifier' &&
    receiver.property.name === 'signal';
}

/** Error-level: verify:fast runs eslint --quiet, so a warning here would never be seen. */
const vpePlugin = {
  processors: { 'statement-budget': statementBudgetProcessor, 'test-shape': testShapeProcessor },
  rules: {
    'max-file-statements': maxFileStatements,
    'no-unscoped-lifecycle': {
      meta: {
        type: 'problem',
        docs: { description: 'Prefer Lifetime/AbortSignal over raw timers, rAF, or addEventListener without { signal }.' },
        schema: [],
      },
      create(context) {
        return {
          CallExpression(node) {
            const callee = node.callee;
            const name =
              callee.type === 'Identifier'
                ? callee.name
                : callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier'
                  ? callee.property.name
                  : null;
            if (!name) return;
            if (LIFECYCLE_CALLS.has(name)) {
              context.report({ node, message: `Raw ${name}() without a Lifetime/AbortSignal owner risks teardown leaks.` });
            } else if (name === 'addEventListener' && !isAbortListener(node) && !hasSignalOption(node)) {
              context.report({ node, message: 'addEventListener() without { signal } risks teardown leaks.' });
            }
          },
        };
      },
    },
  },
};

module.exports = [
  {
    files: [
      'src/ts/**/*.ts',
      'media/page/**/*.ts',
      'media/engine/**/*.ts',
      'media/platform/**/*.ts',
      'media/playback/**/*.ts',
      'media/session/**/*.ts',
      'media/wire/**/*.ts',
      'media/ui/**/*.ts',
      'test/vitest/**/*.ts',
    ],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: [
          './config/tsconfig.host.json',
          './config/tsconfig.page.json',
          './config/tsconfig.engine.json',
          './config/tsconfig.platform.json',
          './config/tsconfig.playback.json',
          './config/tsconfig.session.json',
          './config/tsconfig.ui.json',
          './config/tsconfig.vitest.json',
        ],
        tsconfigRootDir: ROOT,
      },
    },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      vpe: vpePlugin,
    },
    rules: {
      '@typescript-eslint/ban-ts-comment': [
        'error',
        { 'ts-ignore': true, 'ts-nocheck': true, 'ts-expect-error': 'allow-with-description', minimumDescriptionLength: 10 },
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      'no-restricted-syntax': ['error', DISPATCH_LOOKUP, CHILD_PROCESS_REQUIRE],
      'vpe/no-unscoped-lifecycle': 'error',
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'child_process', message: 'Run short-lived child processes through ProcessRunner (src/ts/process-runner.ts).' },
            { name: 'node:child_process', message: 'Run short-lived child processes through ProcessRunner (src/ts/process-runner.ts).' },
          ],
        },
      ],
    },
  },
  {
    files: ['src/ts/**/*.ts'],
    rules: {
      'no-console': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports', fixStyle: 'inline-type-imports' }],
      'no-restricted-syntax': ['error', DISPATCH_LOOKUP, CHILD_PROCESS_REQUIRE, PROCESS_EXIT, BARE_BUILTIN_REQUIRE],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'child_process', message: 'Run short-lived child processes through ProcessRunner (src/ts/process-runner.ts).' },
            { name: 'node:child_process', message: 'Run short-lived child processes through ProcessRunner (src/ts/process-runner.ts).' },
          ],
          patterns: [BARE_BUILTIN_PATTERN],
        },
      ],
    },
  },
  {
    // Size as logical statements, not lines, so formatting never trips it; files over the budget sit in tools/statement-ratchet.json.
    files: STRICT_TS,
    languageOptions: { parser: tseslint.parser },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: { vpe: vpePlugin },
    processor: 'vpe/statement-budget',
    rules: { 'vpe/max-file-statements': ['error', { root: ROOT, ceilings: statementCeilings }], ...COMPLEXITY_TRIPWIRES },
  },
  {
    // Intentional fire-and-forget goes through fireAndLog, teardown through bestEffort: `void p` and `catch {}` hide failures.
    files: [
      'src/ts/**/*.ts',
      'media/page/**/*.ts',
      'media/platform/**/*.ts',
      'media/playback/**/*.ts',
      'media/session/**/*.ts',
      'media/ui/**/*.ts',
    ],
    rules: {
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false, checkThenables: true }],
      'no-empty': ['error', { allowEmptyCatch: false }],
    },
  },
  {
    files: ['src/ts/process-runner.ts', 'test/**'],
    rules: {
      'no-restricted-imports': 'off',
      'no-restricted-syntax': ['error', DISPATCH_LOOKUP],
      'vpe/no-unscoped-lifecycle': 'off',
    },
  },
  {
    files: ['ui/test/**/*.ts'],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },
  {
    files: TEST_FILES,
    plugins: { '@typescript-eslint': tseslint.plugin, '@vitest': vitest, vpe: vpePlugin },
    processor: 'vpe/test-shape',
    rules: TEST_SHAPE,
  },
  {
    files: ['src/ts/process-runner.ts'],
    rules: {
      'no-restricted-imports': BUILTIN_ONLY_IMPORTS,
      'no-restricted-syntax': ['error', DISPATCH_LOOKUP, PROCESS_EXIT, BARE_BUILTIN_REQUIRE],
    },
  },
  {
    // Seek-bar thumbnails stream binary JPEG output from ffmpeg, which ProcessRunner's buffered text runs cannot carry.
    files: ['src/ts/thumbhost.ts'],
    rules: { 'no-restricted-imports': BUILTIN_ONLY_IMPORTS },
  },
  {
    // MediaProcessHost is the streaming-process seam: long-lived decoders whose live pipes ProcessRunner cannot carry.
    files: ['src/ts/platform/process/**'],
    rules: { 'no-restricted-imports': BUILTIN_ONLY_IMPORTS },
  },
  {
    // Legacy baseline: raw timers and listeners reviewed as owned by a dispose/clear path the rule cannot see.
    // Shrink this list as sites move onto Lifetime; never add to it.
    files: [
      'media/page/UnifiedPage.ts',
      'media/platform/timer.ts',
      'media/session/PageSession.ts',
      'media/session/PageStateStore.ts',
      'media/session/PanelAndChromeManager.ts',
      'media/session/TransportCoordinator.ts',
      'media/session/VsCodePagePlatform.ts',
      'media/session/VsCodeWebviewPort.ts',
      'media/session/lifetime.ts',
      'media/ui/FrameCapture.ts',
      'media/ui/InspectionTools.ts',
      'src/ts/gpu-session-arbiter.ts',
      'src/ts/notices/coordinator.ts',
      'src/ts/process-runner.ts',
    ],
    rules: { 'vpe/no-unscoped-lifecycle': 'off' },
  },
];
