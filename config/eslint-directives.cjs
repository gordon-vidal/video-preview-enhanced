'use strict';
// Inline overrides are rejected in a processor, not a rule: a directive suppresses every report at or after its own position.
const DIRECTIVE = /^(eslint-disable-next-line|eslint-disable-line|eslint-disable|eslint-enable|eslint)(?:\s|$)/;
const TRIPWIRE_RULES = Object.freeze(['complexity', 'max-depth', 'max-params', 'max-statements', 'max-nested-callbacks']);
const TRIPWIRE_ID = 'vpe/no-inline-tripwire-override';
const SUPPRESSIONS_FILE = 'config/eslint-suppressions.json';
const TEST_SHAPE_RULES = Object.freeze([
  '@vitest/expect-expect', '@vitest/max-expects', '@vitest/no-conditional-expect', '@vitest/no-disabled-tests',
  '@vitest/no-focused-tests', '@vitest/no-standalone-expect', '@vitest/valid-title', '@typescript-eslint/no-explicit-any',
  'no-restricted-syntax',
]);
const TEST_SHAPE_ID = 'vpe/no-inline-test-shape-override';

/** @param {readonly string[]} rules @returns {{ rule: string, pattern: RegExp }[]} */
const namePatterns = (rules) => rules.map((rule) => ({
  rule,
  pattern: new RegExp(`(?:^|[\\s,{])["']?${rule}["']?(?=\\s*(?:[:,}]|$))`),
}));
const TRIPWIRE_NAMES = namePatterns(TRIPWIRE_RULES);
const TEST_SHAPE_NAMES = namePatterns(TEST_SHAPE_RULES);

/** @param {string} rules @param {{ rule: string, pattern: RegExp }[]} names @returns {string[]} */
const namedIn = (rules, names) => names.filter(({ pattern }) => pattern.test(rules)).map(({ rule }) => rule);

/**
 * @param {string} directive @param {string} rules the directive's rule list
 * @returns {{ ruleId: string, message: string } | null}
 */
function complexityOverride(directive, rules) {
  if (directive.startsWith('eslint-disable') && !rules) {
    return { ruleId: TRIPWIRE_ID, message: 'A blanket disable would silence the complexity checks. Name the rules it disables.' };
  }
  const named = namedIn(rules, TRIPWIRE_NAMES);
  if (!named.length) return null;
  // Not the tripwire's own id: a suppression count for it would absorb a directive that silenced one real violation.
  const fix = `extract smaller functions instead (grandfathered sites: ${SUPPRESSIONS_FILE})`;
  return { ruleId: TRIPWIRE_ID, message: `${named.join(', ')} cannot be configured or disabled inline; ${fix}.` };
}

/**
 * @param {string} directive @param {string} rules the directive's rule list
 * @returns {{ ruleId: string, message: string } | null}
 */
function testShapeOverride(directive, rules) {
  if (directive.startsWith('eslint-disable') && !rules) {
    return { ruleId: TEST_SHAPE_ID, message: `A blanket ${directive} would also silence the test-shape rules; name the rules it disables.` };
  }
  const named = namedIn(rules, TEST_SHAPE_NAMES);
  if (!named.length) return null;
  const fix = `reshape the test instead (docs/TESTING.md; grandfathered sites: ${SUPPRESSIONS_FILE})`;
  return { ruleId: TEST_SHAPE_ID, message: `${named.join(', ')} cannot be configured or disabled inline; ${fix}.` };
}

/**
 * Inline directives that would switch off or reconfigure a guarded rule: any naming one, and blanket disables.
 * Parsed like ESLint: the `--` description is dropped before the directive keyword.
 * @param {readonly { type: string, value: string, loc: { start: { line: number, column: number } } }[]} comments parser comments
 * @param {(directive: string, rules: string) => ({ ruleId: string, message: string } | null)} overrideOf
 * @returns {{ ruleId: string, line: number, column: number, message: string }[]} 1-based positions
 */
function inlineOverrides(comments, overrideOf) {
  const found = [];
  for (const comment of comments) {
    const body = comment.value.trim().split(/\s-{2,}\s/)[0];
    const directive = DIRECTIVE.exec(body);
    if (!directive) continue;
    if (comment.type === 'Line' && !directive[1].endsWith('line')) continue;
    const override = overrideOf(directive[1], body.slice(directive[1].length).trim());
    if (override) found.push({ ...override, line: comment.loc.start.line, column: comment.loc.start.column + 1 });
  }
  return found;
}

/** @param {Parameters<typeof inlineOverrides>[0]} comments the complexity tripwires */
const inlineComplexityOverrides = (comments) => inlineOverrides(comments, complexityOverride);
/** @param {Parameters<typeof inlineOverrides>[0]} comments the Vitest shape rules, `any` and the real-timer ban */
const inlineTestShapeOverrides = (comments) => inlineOverrides(comments, testShapeOverride);

/** @param {string} text @returns {readonly any[]} */
function parseComments(text) {
  try {
    return require('typescript-eslint').parser.parseForESLint(text, { comment: true, loc: true, range: true }).ast.comments ?? [];
  } catch {
    return [];
  }
}

/** @param {string} name @param {typeof inlineComplexityOverrides} find */
function guardProcessor(name, find) {
  /** @type {Map<string, string>} */
  const pending = new Map();
  return {
    meta: { name },
    supportsAutofix: true,
    /** @param {string} text @param {string} filename */
    preprocess(text, filename) {
      pending.set(filename, text);
      return [text];
    },
    /** @param {any[][]} messageLists @param {string} filename */
    postprocess(messageLists, filename) {
      const text = pending.get(filename) ?? '';
      pending.delete(filename);
      const comments = text.includes('eslint') ? parseComments(text) : [];
      const overrides = find(comments).map((o) => ({ severity: 2, nodeType: null, ...o }));
      return [...messageLists.flat(), ...overrides];
    },
  };
}
const complexityProcessor = guardProcessor('vpe-complexity', inlineComplexityOverrides);
const testShapeProcessor = guardProcessor('vpe-test-shape', inlineTestShapeOverrides);

module.exports = {
  SUPPRESSIONS_FILE, TEST_SHAPE_ID, TEST_SHAPE_RULES, TRIPWIRE_ID, TRIPWIRE_RULES, complexityProcessor, testShapeProcessor,
};
