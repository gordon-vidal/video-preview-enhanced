'use strict';
// Bug-class-only type-aware ESLint guardrails (no style bikeshedding).
const tseslint = require('typescript-eslint');

const LIFECYCLE_CALLS = new Set(['setTimeout', 'setInterval', 'requestAnimationFrame']);

function hasSignalOption(node) {
  const optArg = node.arguments && node.arguments[2];
  if (!optArg || optArg.type !== 'ObjectExpression') return false;
  return optArg.properties.some(
    (p) => p.type === 'Property' && !p.computed && p.key.type === 'Identifier' && p.key.name === 'signal',
  );
}

/** Warn-only until Track B's Lifetime primitive lands, then flip to error. */
const vpePlugin = {
  rules: {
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
            } else if (name === 'addEventListener' && !hasSignalOption(node)) {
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
      'media/ui/**/*.tsx',
    ],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: [
          './tsconfig.host.json',
          './tsconfig.page.json',
          './tsconfig.engine.json',
          './tsconfig.platform.json',
          './tsconfig.playback.json',
          './tsconfig.session.json',
          './tsconfig.ui.json',
        ],
        tsconfigRootDir: __dirname,
      },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      vpe: vpePlugin,
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'MemberExpression[computed=true][object.name=/^(?:handlers|dispatch|dispatcher|messageHandlers|commandHandlers)$/i]',
          message: 'Use a Map or exhaustive switch instead of plain-object dynamic key lookup on message dispatchers.',
        },
      ],
      'vpe/no-unscoped-lifecycle': 'warn',
    },
  },
];
