#!/usr/bin/env node
'use strict';
// Checks test/twin/parity-ledger.json: its schema, that every "passing" row names a real twin test, that every
// interactive Svelte control in ui/src/features/ has a row, and that no row names a control the UI no longer has.
//   node test/twin/check-ledger.js [--list-controls]
const fs = require('fs');
const path = require('path');
const { loadTests } = require('./run');

const ROOT = path.resolve(__dirname, '..', '..');
const LEDGER = path.join(__dirname, 'parity-ledger.json');
const FEATURES = path.join(ROOT, 'ui', 'src', 'features');
const PRODUCT = path.join(ROOT, 'docs', 'PRODUCT.md');

const STATUSES = new Set(['passing', 'pending']);
const SURFACES = new Set(['player', 'compare', 'folder', 'settings', 'inspect', 'host', 'layout']);
const CAPABILITIES = new Set(['thumbnails', 'inspector', 'subtitles', 'transcode']);
// Svelte components that are controls themselves (ui/src/primitives) and the native ones.
const CONTROL_TAGS = new Set(['IconButton', 'Popover', 'Menu', 'MenuRow', 'Slider', 'SegmentedControl', 'Switch', 'Button', 'button', 'input']);

/** `<Tag attrs>` openings in a Svelte file, attributes kept whole even when an `{expr}` holds a `>`. */
function openings(src) {
  const out = [];
  const re = /<([A-Za-z][\w.]*)\b/g;
  let m;
  while ((m = re.exec(src))) {
    let i = re.lastIndex;
    let depth = 0;
    let quote = null;
    for (; i < src.length; i++) {
      const c = src[i];
      if (quote) { if (c === quote && src[i - 1] !== '\\') quote = null; continue; }
      if (c === '"' || c === "'" || c === '`') quote = c;
      else if (c === '{') depth++;
      else if (c === '}') depth--;
      else if (c === '>' && depth === 0) break;
    }
    const selfClosing = src[i - 1] === '/';
    out.push({ tag: m[1], attrs: src.slice(re.lastIndex, i), end: i + 1, selfClosing });
    re.lastIndex = i + 1;
  }
  return out;
}

/** `{a}` interpolations and `${a}` template parts become `{}`: "Spotlight {tile.letter}" -> "Spotlight {}". */
const normalize = (s) => s.replace(/\$\{[^}]*\}/g, '{}').replace(/\{[^}]*\}/g, '{}').replace(/\s+/g, ' ').trim();

/** The string literals an expression can produce. */
function literals(expr) {
  const out = [];
  const re = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
  let m;
  while ((m = re.exec(expr))) out.push(normalize(m[1] ?? m[2] ?? m[3]));
  return out.filter(Boolean);
}

/** The value of attribute `name` in `attrs`: { text } for "..." or { expr } for {...}. */
function attr(attrs, name) {
  const re = new RegExp(`(?:^|\\s)${name}=`, 'g');
  const m = re.exec(attrs);
  if (!m) return null;
  let i = re.lastIndex;
  if (attrs[i] === '"' || attrs[i] === "'") {
    const q = attrs[i];
    const j = attrs.indexOf(q, i + 1);
    return { text: attrs.slice(i + 1, j) };
  }
  if (attrs[i] === '{') {
    let depth = 0;
    const start = i;
    for (; i < attrs.length; i++) {
      if (attrs[i] === '{') depth++;
      else if (attrs[i] === '}' && --depth === 0) break;
    }
    return { expr: attrs.slice(start + 1, i) };
  }
  return null;
}

/** Names a label expression can take: literals in it, in the `$derived(...)` it names, or the prop's default. */
function namesOf(value, src) {
  if (value.text !== undefined) return [normalize(value.text)];
  const expr = value.expr.trim();
  if (/^[A-Za-z_$][\w$]*$/.test(expr)) {
    const def = new RegExp(`const\\s+${expr}\\s*=\\s*\\$derived\\(([^;]*)\\);`).exec(src);
    if (def) return literals(def[1]);
    const prop = new RegExp(`[{,]\\s*${expr}\\s*=\\s*('[^']*'|"[^"]*")[^}]*}\\s*:\\s*Props\\s*=\\s*\\$props\\(\\)`).exec(src);
    return prop ? literals(prop[1]) : [];
  }
  return literals(expr);
}

function svelteFiles(dir = FEATURES) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...svelteFiles(full));
    else if (e.name.endsWith('.svelte')) out.push(full);
  }
  return out;
}

/** Every named interactive control in ui/src/features (recursive): [{ name, file }]. Unnamed or data-driven ones are skipped. */
function scanControls() {
  const found = [];
  for (const full of svelteFiles().sort()) {
    const file = path.relative(FEATURES, full).split(path.sep).join('/');
    const src = fs.readFileSync(full, 'utf8');
    for (const o of openings(src)) {
      // A control primitive, or any element a user can tab to (a custom slider, a splitter, a list).
      if (!CONTROL_TAGS.has(o.tag) && !/(?:^|\s)tabindex="0"/.test(o.attrs)) continue;
      const value = attr(o.attrs, 'label') || attr(o.attrs, 'aria-label');
      let names = value ? namesOf(value, src) : [];
      if (!value && !o.selfClosing && (o.tag === 'Button' || o.tag === 'button')) {
        // A button named by its own static text ("Exit compare"); one whose text is all {data} is the host's to name.
        const close = src.indexOf(`</${o.tag}>`, o.end);
        const text = normalize(src.slice(o.end, close).replace(/<[^>]*>/g, ' ').replace(/\{[^}]*\}/g, ' '));
        const words = text.replace(/\b[A-Z]\b/g, '').trim();
        if (words && !/^\{\}$/.test(words)) names = [words];
      }
      for (const name of names) if (name && name !== '{}') found.push({ name, file });
    }
  }
  return found;
}

function check() {
  const errors = [];
  const ledger = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  const rows = Array.isArray(ledger.rows) ? ledger.rows : [];
  if (!rows.length) errors.push('parity-ledger.json has no rows');
  const product = fs.readFileSync(PRODUCT, 'utf8');
  const headings = [...product.matchAll(/^##+\s+(.+)$/gm)].map((m) => m[1].trim());
  const allTests = loadTests();
  const testIds = new Set(allTests.map((t) => t.id));
  const svelteIds = new Set(allTests.map((t) => t.id));
  const ids = new Set();
  const claimed = new Map();

  for (const [i, r] of rows.entries()) {
    const at = `row ${i} (${r && r.id})`;
    if (!r || typeof r !== 'object') { errors.push(`${at}: not an object`); continue; }
    for (const k of ['id', 'surface', 'control', 'productRef', 'status']) {
      if (typeof r[k] !== 'string' || !r[k].trim()) errors.push(`${at}: ${k} must be a non-empty string`);
    }
    if (ids.has(r.id)) errors.push(`${at}: duplicate id`);
    ids.add(r.id);
    if (!/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/.test(r.id || '')) errors.push(`${at}: id must look like surface.control-name`);
    if (!SURFACES.has(r.surface)) errors.push(`${at}: surface must be one of ${[...SURFACES].join(', ')}`);
    if (!STATUSES.has(r.status)) errors.push(`${at}: status must be passing or pending`);
    if (!(r.twinSpec === null || typeof r.twinSpec === 'string')) errors.push(`${at}: twinSpec must be a string or null`);
    if (r.status === 'passing' && !r.twinSpec) errors.push(`${at}: a passing row names its twinSpec`);
    if (r.twinSpec && !testIds.has(r.twinSpec)) errors.push(`${at}: twinSpec "${r.twinSpec}" is no test in test/twin/specs/`);
    else if (r.status === 'passing' && r.twinSpec && !svelteIds.has(r.twinSpec)) errors.push(`${at}: twinSpec "${r.twinSpec}" does not run against the Svelte UI`);
    if (r.engineCapability !== undefined && !CAPABILITIES.has(r.engineCapability)) errors.push(`${at}: engineCapability must be one of ${[...CAPABILITIES].join(', ')}`);
    if (r.svelteLabels !== undefined && !(Array.isArray(r.svelteLabels) && r.svelteLabels.every((x) => typeof x === 'string' && x))) {
      errors.push(`${at}: svelteLabels must be a list of control names`);
    }
    for (const label of r.svelteLabels || []) claimed.set(label, r.id);
    // "PRODUCT.md › <heading start> › <bullet>": the heading must still be in docs/PRODUCT.md.
    const ref = /^PRODUCT\.md › ([^›]+?)(?: › .+)?$/.exec(r.productRef || '');
    if (!ref) errors.push(`${at}: productRef must be "PRODUCT.md › <section> › <item>"`);
    else if (!headings.some((h) => h.startsWith(ref[1].trim()))) errors.push(`${at}: docs/PRODUCT.md has no section "${ref[1].trim()}"`);
    const allowed = new Set(['id', 'surface', 'control', 'productRef', 'status', 'twinSpec', 'engineCapability', 'svelteLabels', 'note']);
    for (const k of Object.keys(r)) if (!allowed.has(k)) errors.push(`${at}: unknown field ${k}`);
  }

  const controls = scanControls();
  const names = new Set(controls.map((c) => c.name));
  for (const c of controls) if (!claimed.has(c.name)) errors.push(`ui/src/features/${c.file}: control "${c.name}" has no ledger row (add it to a row's svelteLabels)`);
  for (const [label, id] of claimed) if (!names.has(label)) errors.push(`${id}: svelteLabels "${label}" is no control in ui/src/features/ any more`);

  const passing = rows.filter((r) => r.status === 'passing').length;
  return { errors, passing, total: rows.length, controls: controls.length };
}

if (require.main === module) {
  if (process.argv.includes('--list-controls')) {
    for (const c of scanControls()) console.log(`${c.file}\t${c.name}`);
  } else {
    const { errors, passing, total, controls } = check();
    for (const e of errors) console.error(`ledger: ${e}`);
    console.log(`${passing} / ${total} parity rows proven in Layer 3 Twin (${controls} Svelte controls mapped)`);
    process.exitCode = errors.length ? 1 : 0;
  }
}

module.exports = { check };
