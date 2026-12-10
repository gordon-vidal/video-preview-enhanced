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

const DIRECTIVE = /^\s*(eslint-disable-next-line|eslint-disable-line|eslint-disable|eslint-enable|eslint)(?:\s+([\s\S]*))?$/;

/**
 * Inline directives that would switch off or reconfigure the budget: any naming the rule, and blanket disables.
 * @param {string} text @returns {{ line: number, column: number, message: string }[]} 1-based positions
 */
function inlineBudgetOverrides(text) {
  const found = [];
  const comment = /\/\*([\s\S]*?)\*\/|\/\/([^\n]*)/g;
  for (let m = comment.exec(text); m; m = comment.exec(text)) {
    const directive = DIRECTIVE.exec(m[1] ?? m[2]);
    if (!directive) continue;
    const rules = (directive[2] || '').split(/\s--\s/)[0].trim();
    const blanket = directive[1].startsWith('eslint-disable') && !rules;
    if (!blanket && !rules.includes(RULE_ID)) continue;
    const before = text.slice(0, m.index).split('\n');
    found.push({
      line: before.length,
      column: before[before.length - 1].length + 1,
      message: blanket
        ? `A blanket ${directive[1]} would also silence ${RULE_ID}; name the rules it disables.`
        : `${RULE_ID} cannot be configured or disabled inline; split the file instead (ceilings: ${RATCHET_FILE}).`,
    });
  }
  return found;
}

/** @type {Map<string, string>} */
const pending = new Map();
const statementBudgetProcessor = {
  meta: { name: 'vpe-statement-budget' },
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
    const overrides = inlineBudgetOverrides(text).map((o) => ({ ruleId: RULE_ID, severity: 2, nodeType: null, ...o }));
    return [...messageLists.flat(), ...overrides];
  },
};

module.exports = { DEFAULT_MAX, RATCHET_FILE, RULE_ID, countStatements, inlineBudgetOverrides, maxFileStatements, statementBudgetProcessor };
