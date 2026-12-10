'use strict';
// Inline overrides are rejected in a processor, not a rule: a directive suppresses every report at or after its own position.
const path = require('node:path');

const RULE = 'max-file-statements';
const RULE_ID = `vpe/${RULE}`;
const DEFAULT_MAX = 400;
const RATCHET_FILE = 'tools/statement-ratchet.json';

const DECLARATIONS = new Set([
  'VariableDeclaration', 'FunctionDeclaration', 'ClassDeclaration', 'TSDeclareFunction', 'TSInterfaceDeclaration',
  'TSTypeAliasDeclaration', 'TSEnumDeclaration', 'TSModuleDeclaration', 'ImportDeclaration', 'TSImportEqualsDeclaration',
  'ExportAllDeclaration', 'TSExportAssignment', 'TSNamespaceExportDeclaration',
]);
const CLASS_MEMBERS = new Set([
  'MethodDefinition', 'PropertyDefinition', 'AccessorProperty', 'StaticBlock', 'TSIndexSignature',
  'TSAbstractMethodDefinition', 'TSAbstractPropertyDefinition', 'TSAbstractAccessorProperty',
]);
const CONTAINERS = new Set(['BlockStatement', 'EmptyStatement']);
const LOOP_HEADS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement']);

/** @param {any} node @param {any} parent @returns {boolean} */
function counts(node, parent) {
  const type = node.type;
  if (CLASS_MEMBERS.has(type)) return type !== 'TSIndexSignature' || parent?.type === 'ClassBody';
  if (type === 'VariableDeclaration') return !(parent && LOOP_HEADS.has(parent.type));
  if (DECLARATIONS.has(type)) return true;
  if (type === 'ExportNamedDeclaration' || type === 'ExportDefaultDeclaration') return !node.declaration || !DECLARATIONS.has(node.declaration.type);
  return type.endsWith('Statement') && !CONTAINERS.has(type);
}

/**
 * Logical statements of a parsed module: every statement and declaration except bare blocks, plus class members.
 * @param {any} program an ESTree Program @param {Record<string, readonly string[]>} visitorKeys
 * @returns {number}
 */
function countStatements(program, visitorKeys) {
  let total = 0;
  const visit = (node, parent) => {
    if (counts(node, parent)) total++;
    for (const key of visitorKeys[node.type] || []) {
      const child = node[key];
      for (const item of Array.isArray(child) ? child : [child]) {
        if (item && typeof item.type === 'string') visit(item, node);
      }
    }
  };
  visit(program, null);
  return total;
}

/** @type {Map<string, readonly any[]>} */
const parsedComments = new Map();

const maxFileStatements = {
  meta: {
    type: 'suggestion',
    docs: { description: 'Cap a file at a formatter-invariant count of logical statements and class members.' },
    schema: [{
      type: 'object',
      properties: {
        max: { type: 'integer', minimum: 1 },
        root: { type: 'string' },
        ceilings: { type: 'object', additionalProperties: { type: 'integer', minimum: 1 } },
      },
      additionalProperties: false,
    }],
  },
  create(context) {
    const { max = DEFAULT_MAX, root = context.cwd, ceilings = {} } = context.options[0] || {};
    return {
      Program() {
        parsedComments.set(context.filename, context.sourceCode.getAllComments());
      },
      'Program:exit'(program) {
        const file = path.relative(root, context.filename).split(path.sep).join('/');
        const count = countStatements(program, context.sourceCode.visitorKeys);
        const ceiling = Object.hasOwn(ceilings, file) ? ceilings[file] : null;
        const limit = ceiling ?? max;
        const loc = { line: 1, column: 0 };
        if (count > limit) {
          const over = ceiling === null ? `budget ${max}` : `ratchet ceiling ${ceiling} (${RATCHET_FILE})`;
          context.report({ loc, message: `${count} statements > ${over}. Split new logic into a focused module instead of growing this one.` });
        } else if (ceiling !== null && count < ceiling) {
          context.report({ loc, message: `${count} statements < ratchet ceiling ${ceiling}: lower its entry in ${RATCHET_FILE} to ${count}.` });
        }
      },
    };
  },
};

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
function budgetOverride(directive, rules) {
  if (directive.startsWith('eslint-disable') && !rules) {
    const message = `A blanket ${directive} would also silence ${RULE_ID} and the complexity tripwires; name the rules it disables.`;
    return { ruleId: RULE_ID, message };
  }
  if (rules.includes(RULE_ID)) {
    const message = `${RULE_ID} cannot be configured or disabled inline; split the file instead (ceilings: ${RATCHET_FILE}).`;
    return { ruleId: RULE_ID, message };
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

/** @param {Parameters<typeof inlineOverrides>[0]} comments the statement budget and the complexity tripwires */
const inlineBudgetOverrides = (comments) => inlineOverrides(comments, budgetOverride);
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

/** @param {string} name @param {typeof inlineBudgetOverrides} find */
function guardProcessor(name, find) {
  /** @type {Map<string, string>} */
  const pending = new Map();
  return {
    meta: { name },
    supportsAutofix: true,
    /** @param {string} text @param {string} filename */
    preprocess(text, filename) {
      pending.set(filename, text);
      parsedComments.delete(filename);
      return [text];
    },
    /** @param {any[][]} messageLists @param {string} filename */
    postprocess(messageLists, filename) {
      const text = pending.get(filename) ?? '';
      pending.delete(filename);
      // An inline `rule: off` stops the rule from running at all, so its comments are re-parsed here.
      const comments = parsedComments.get(filename) ?? parseComments(text);
      parsedComments.delete(filename);
      const overrides = find(comments).map((o) => ({ severity: 2, nodeType: null, ...o }));
      return [...messageLists.flat(), ...overrides];
    },
  };
}
const statementBudgetProcessor = guardProcessor('vpe-statement-budget', inlineBudgetOverrides);
const testShapeProcessor = guardProcessor('vpe-test-shape', inlineTestShapeOverrides);

module.exports = {
  DEFAULT_MAX, RATCHET_FILE, RULE_ID, SUPPRESSIONS_FILE, TEST_SHAPE_ID, TEST_SHAPE_RULES, TRIPWIRE_ID, TRIPWIRE_RULES,
  countStatements, inlineBudgetOverrides, inlineTestShapeOverrides, maxFileStatements, statementBudgetProcessor, testShapeProcessor,
};
