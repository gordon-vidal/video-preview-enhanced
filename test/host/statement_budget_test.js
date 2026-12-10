'use strict';
// Verifies vpe/max-file-statements (config/eslint-statement-budget.cjs): formatter-invariant counts, the budget and
// ratchet ceilings, and that no inline directive can switch it or a per-function complexity tripwire off.
process.env.TSESTREE_SINGLE_RUN = 'false';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ESLint, Linter } = require('eslint');
const tseslint = require('typescript-eslint');
const {
  DEFAULT_MAX, RATCHET_FILE, RULE_ID, SUPPRESSIONS_FILE, TEST_SHAPE_RULES, TRIPWIRE_ID, TRIPWIRE_RULES, countStatements,
  maxFileStatements, statementBudgetProcessor,
} = require('../../config/eslint-statement-budget.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const CONFIG = path.join(ROOT, 'config', 'eslint.config.cjs');

const compact = `import { a, b } from './dep'; import type { T } from './types';
export interface Shape { readonly w: number; readonly h: number; area(): number }
export type Pair = [number, number]; enum Mode { On, Off }
export class Box implements Shape { static count = 0; private readonly tag: string; constructor(readonly w: number, readonly h: number) { this.tag = \`\${w}x\${h}\`; Box.count++; } area(): number { return this.w * this.h; } get label(): string { return this.tag; } static { Box.count = 0; } }
export function sum(xs: readonly number[], f: (x: number) => number = (x) => x): number { let total = 0; for (let i = 0; i < xs.length; i++) { total += f(xs[i]); } for (const x of xs) { if (x < 0) { continue; } } while (total > 1e9) { total /= 2; } switch (xs.length) { case 0: return 0; default: break; } try { a(); } catch { b(); } finally { total += 0; } return total; }
export const handlers = { one: () => { a(); b(); }, two: async (): Promise<void> => { await Promise.resolve(); } };
export { a as alias }; export default Box;
`;

const wrapped = `import {
  a,
  b,
} from './dep';
import type {
  T,
} from './types';
export interface Shape {
  readonly w: number;
  readonly h: number;
  area(): number;
}
export type Pair = [
  number,
  number,
];
enum Mode {
  On,
  Off,
}
export class Box
  implements Shape {
  static count = 0;
  private readonly tag:
    string;
  constructor(
    readonly w: number,
    readonly h: number,
  ) {
    this.tag =
      \`\${w}x\${h}\`;
    Box.count++;
  }
  area(): number {
    return (
      this.w *
      this.h
    );
  }
  get label():
    string {
    return this
      .tag;
  }
  static {
    Box.count = 0;
  }
}
export function sum(
  xs: readonly number[],
  f: (
    x: number,
  ) => number = (
    x,
  ) => x,
): number {
  let total = 0;
  for (
    let i = 0;
    i < xs.length;
    i++
  ) {
    total += f(
      xs[i],
    );
  }
  for (const x of xs) {
    if (x < 0) {
      continue;
    }
  }
  while (
    total > 1e9
  ) {
    total /= 2;
  }
  switch (
    xs.length
  ) {
    case 0:
      return 0;
    default:
      break;
  }
  try {
    a();
  } catch {
    b();
  } finally {
    total += 0;
  }
  return total;
}
export const handlers = {
  one: () => {
    a();
    b();
  },
  two: async (): Promise<
    void
  > => {
    await Promise.resolve();
  },
};
export {
  a as alias,
};
export default Box;
`;

const parse = (code) => tseslint.parser.parseForESLint(code, { range: true, loc: true });
const count = (code) => {
  const { ast, visitorKeys } = parse(code);
  return countStatements(ast, visitorKeys);
};

const rulesConfig = (options) => [{
  files: ['**/*.ts'],
  languageOptions: { parser: tseslint.parser },
  plugins: { vpe: { rules: { 'max-file-statements': maxFileStatements }, processors: { 'statement-budget': statementBudgetProcessor } } },
  processor: 'vpe/statement-budget',
  rules: { [RULE_ID]: ['error', options] },
}];
const lintWith = (code, options, filename = path.join(ROOT, 'm.ts')) =>
  new Linter({ cwd: ROOT }).verify(code, rulesConfig({ root: ROOT, ...options }), { filename });
const budgetMessages = (messages) => messages.filter((m) => m.ruleId === RULE_ID);
const statements = (n) => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join('\n');

async function lintReal(code, file = path.join('ui', 'src', 'lib', 'statement-budget-probe.ts')) {
  const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: CONFIG });
  const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, file) });
  return result.messages;
}

async function main() {
  // Formatter invariance: the same module at 200 columns and wrapped at 40 columns counts the same.
  const n = count(compact);
  assert.equal(count(wrapped), n, 'wrapping, indentation and trailing commas must not change the count');
  assert.equal(n, 40, 'statements, declarations and class members of the sample');
  assert.equal(count(compact.replace(/;\s*/g, ';\n\n\n')), n, 'blank lines must not change the count');
  const reported = (code) => Number(/^(\d+) statements/.exec(budgetMessages(lintWith(code, { max: 1 }))[0].message)[1]);
  assert.equal(reported(compact), n, 'the rule reports the counter');
  assert.equal(reported(wrapped), n, 'the rule is formatter-invariant end to end');

  assert.equal(count('for (let i = 0; i < 3; i++) { f(); }'), 2, 'a loop head declaration is part of the loop');
  assert.equal(count('export const a = 1; export function f() {} export default class {}'), 3, 'export wrappers count once');
  assert.equal(count('{ ; }'), 0, 'bare blocks and empty statements are containers, not statements');
  assert.equal(count('class C { [k: string]: unknown; x = 1; m() {} }'), 4, 'class members, index signatures included');

  // Budget and ratchet ceilings.
  assert.deepEqual(budgetMessages(lintWith(statements(DEFAULT_MAX), {})), [], 'at the budget passes');
  const [over] = budgetMessages(lintWith(statements(DEFAULT_MAX + 1), {}));
  assert.match(over.message, new RegExp(`^${DEFAULT_MAX + 1} statements > budget ${DEFAULT_MAX}\\. Split`));
  assert.equal(over.severity, 2);
  assert.equal(over.line, 1);
  const ceilings = { 'm.ts': 5 };
  assert.deepEqual(budgetMessages(lintWith(statements(5), { max: 3, ceilings })), [], 'at its ceiling passes');
  assert.match(budgetMessages(lintWith(statements(6), { max: 3, ceilings }))[0].message, /6 statements > ratchet ceiling 5 \(tools\/statement-ratchet\.json\)/);
  assert.match(budgetMessages(lintWith(statements(4), { max: 3, ceilings }))[0].message, /4 statements < ratchet ceiling 5: lower its entry .* to 4/, 'a ceiling the file beats must be lowered');

  // No inline escape hatch, even above the directive's own position.
  const big = statements(DEFAULT_MAX + 1);
  const escapes = [
    `/* eslint-disable ${RULE_ID} */\n${big}`,
    `/* eslint-disable ${RULE_ID} -- generated */\n${big}`,
    `// eslint-disable-next-line ${RULE_ID}\n${big}`,
    `${big} // eslint-disable-line ${RULE_ID}`,
    `/* eslint ${RULE_ID}: ["error", { "max": 100000 }] */\n${big}`,
    `/* eslint ${RULE_ID}: off */\n${big}`,
    `/* eslint-disable */\n${big}`,
    `/* eslint-disable no-console, ${RULE_ID} */\n${big}`,
    `/* eslint-disable -- generated */\n${big}`,
    `/* eslint-disable --- reason */\n${big}`,
    `// eslint-disable-line -- reason\n${big}`,
    `export const u = 'https://x'; /* eslint ${RULE_ID}: off */\n${big}`,
  ];
  for (const code of escapes) {
    const errors = budgetMessages(lintWith(code, {})).filter((m) => m.severity === 2);
    assert.ok(errors.some((m) => /cannot be configured or disabled inline|blanket/.test(m.message)), `inline override must be rejected: ${code.slice(0, 60)}`);
  }
  assert.deepEqual(budgetMessages(lintWith(`// eslint-disable-next-line no-console -- a trap note\nexport const x = 1;`, {})), [], 'named directives for other rules stay allowed');
  assert.deepEqual(budgetMessages(lintWith(`export const s = '/* eslint-disable */';\n`, {})), [], 'a directive inside a string is not a comment');
  assert.deepEqual(budgetMessages(lintWith(`export const t = \`// eslint-disable-line\`; export const r = /\\/\\* eslint-disable \\*\\//;\n`, {})), [], 'templates and regexes are not comments');
  assert.deepEqual(budgetMessages(lintWith(`export const s = 'eslint-disable';\n// see ${RULE_ID.replace('vpe/', '')}\n`, {})), [], 'strings and prose are not directives');

  // The complexity tripwires: no inline directive may switch off, loosen or re-enable one either.
  const tripwireMessages = (code) => lintWith(code, {}).filter((m) => m.ruleId === TRIPWIRE_ID);
  for (const rule of TRIPWIRE_RULES) {
    const tripwireEscapes = [
      `// eslint-disable-next-line ${rule}\nexport const a = 1;`,
      `// eslint-disable-next-line ${rule} -- generated table\nexport const a = 1;`,
      `export const a = 1; // eslint-disable-line ${rule}`,
      `/* eslint-disable ${rule} */\nexport const a = 1;`,
      `/* eslint-disable no-console, ${rule} */\nexport const a = 1;`,
      `/* eslint-disable no-console,${rule} */\nexport const a = 1;`,
      `/* eslint ${rule}: ["error", 100] */\nexport const a = 1;`,
      `/* eslint ${rule}:off */\nexport const a = 1;`,
      `/* eslint "${rule}": "off" */\nexport const a = 1;`,
      `/* eslint-enable ${rule} */\nexport const a = 1;`,
    ];
    for (const code of tripwireEscapes) {
      const [error] = tripwireMessages(code);
      assert.ok(error && error.severity === 2 && error.message.includes(`${rule} cannot be configured or disabled inline`), `inline ${rule} override must be rejected: ${code}`);
      assert.ok(error.message.includes(SUPPRESSIONS_FILE), `names ${SUPPRESSIONS_FILE}: ${error.message}`);
    }
  }
  assert.match(tripwireMessages('/* eslint-disable complexity, max-depth */\nexport const a = 1;')[0].message, /^complexity, max-depth cannot/, 'every named tripwire is listed');
  for (const allowed of [
    '// eslint-disable-next-line max-statements-per-line -- a trap note\nexport const a = 1;',
    '// eslint-disable-next-line no-console -- see complexity notes\nexport const a = 1;',
    '// complexity: keep this under max-depth\nexport const a = 1;',
    "export const s = '// eslint-disable-next-line complexity';\n",
  ]) assert.deepEqual(tripwireMessages(allowed), [], `not a tripwire override: ${allowed}`);

  // A blanket disable suppresses reports, not rule execution: the rule still sees the parser's comments.
  let ran = 0;
  const probe = { ...maxFileStatements, create: (context) => {
    const visitors = maxFileStatements.create(context);
    return { ...visitors, Program: (node) => { ran++; visitors.Program(node); } };
  } };
  const probeConfig = rulesConfig({ root: ROOT });
  probeConfig[0].plugins.vpe.rules['max-file-statements'] = probe;
  const blanket = new Linter({ cwd: ROOT }).verify(`/* eslint-disable */\n${big}`, probeConfig, { filename: path.join(ROOT, 'm.ts') });
  assert.equal(ran, 1, 'Program runs under a line-1 blanket disable');
  assert.ok(budgetMessages(blanket).some((m) => /blanket/.test(m.message) && m.line === 1 && m.column === 1), JSON.stringify(blanket));

  // The real config: wired on every strict-TS root, inline overrides rejected there too.
  const real = await lintReal(big);
  assert.ok(real.some((m) => m.ruleId === RULE_ID && m.message.includes(`> budget ${DEFAULT_MAX}`)), JSON.stringify(real));
  const realEscape = await lintReal(`/* eslint-disable */\n${big}`);
  assert.ok(realEscape.some((m) => m.ruleId === RULE_ID && m.severity === 2), JSON.stringify(realEscape));
  assert.deepEqual((await lintReal(statements(3))).filter((m) => m.ruleId === RULE_ID), []);
  const eslint = new ESLint({ cwd: ROOT, overrideConfigFile: CONFIG });
  for (const root of ['src/ts', 'media/page', 'media/session', 'media/platform', 'media/playback', 'media/engine', 'media/ui', 'media/wire', 'ui/src', 'apps/web/src']) {
    const config = await eslint.calculateConfigForFile(path.join(ROOT, root, 'x.ts'));
    assert.equal(config.rules[RULE_ID][0], 2, `${root} must be under ${RULE_ID}`);
    for (const rule of TRIPWIRE_RULES) assert.equal(config.rules[rule]?.[0], 2, `${root} must be under the ${rule} tripwire`);
  }
  const testConfig = await eslint.calculateConfigForFile(path.join(ROOT, 'test', 'vitest', 'x.test.ts'));
  assert.deepEqual(TRIPWIRE_RULES.filter((rule) => testConfig.rules[rule]), [], 'tests are not under the tripwires');
  const realTripwire = await lintReal(`// eslint-disable-next-line max-params\nexport function f(a: number, b: number, c: number, d: number, e: number): number { return a + b + c + d + e; }\n`);
  assert.ok(realTripwire.some((m) => m.ruleId === TRIPWIRE_ID && m.severity === 2), JSON.stringify(realTripwire));

  // Grandfathered sites only name real files, tripwire rules on source and test-shape rules on tests; land.js gates growing the list.
  const suppressions = JSON.parse(fs.readFileSync(path.join(ROOT, SUPPRESSIONS_FILE), 'utf8'));
  for (const [file, rules] of Object.entries(suppressions)) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `${SUPPRESSIONS_FILE}: ${file} does not exist; run eslint --prune-suppressions`);
    const grandfathered = /^(?:test\/vitest|ui\/test)\/.*\.test\.ts$/.test(file) ? TEST_SHAPE_RULES : TRIPWIRE_RULES;
    for (const [rule, { count }] of Object.entries(rules)) {
      assert.ok(grandfathered.includes(rule), `${SUPPRESSIONS_FILE}: ${file} suppresses ${rule}; only ${grandfathered.join(', ')} are grandfathered there`);
      assert.ok(Number.isInteger(count) && count > 0, `${SUPPRESSIONS_FILE}: ${file} ${rule} needs a positive integer count`);
    }
  }
  const lintTs = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts['lint:ts'];
  assert.ok(lintTs.includes(`--suppressions-location ${SUPPRESSIONS_FILE}`), 'npm run lint:ts lints with the suppressions file');

  // The ratchet only lists real files, and land.js gates loosening it like the line ratchet.
  const ratchet = JSON.parse(fs.readFileSync(path.join(ROOT, RATCHET_FILE), 'utf8'));
  for (const [file, ceiling] of Object.entries(ratchet)) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `${RATCHET_FILE}: ${file} does not exist; drop its entry`);
    assert.ok(Number.isInteger(ceiling) && ceiling > 0, `${RATCHET_FILE}: ${file} needs a positive integer ceiling`);
  }
  const policy = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'autonomy.json'), 'utf8'));
  for (const file of [RATCHET_FILE, SUPPRESSIONS_FILE]) assert.ok(policy.humanGate.ceilingFiles.includes(file), `${file} must be a human-gated ceiling file`);
  const locRatchet = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'loc-ratchet.json'), 'utf8'));
  assert.deepEqual(Object.keys(locRatchet).filter((file) => file.endsWith('.ts')), [], 'strict TS is measured in statements, not lines');
}

main().then(() => finish('statement budget: formatter-invariant count, budget and ratchet ceilings, no inline budget or tripwire override'), (error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
