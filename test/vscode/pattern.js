'use strict';

const MAX_ALTERNATIVES = 64;
const MAX_DEPTH = 24;
const QUANTIFIERS = '?*+{';
const BOUNDS = /^\{\d+(?:,\d*)?\}/;

class Unreadable extends Error {}

/** @typedef {{ start: boolean, text: string, open: boolean, end: boolean }} Alternative */

/** @returns {Alternative} */
const fresh = () => ({ start: false, text: '', open: false, end: false });

/**
 * Literal alternatives of a regex source; anything not literal (classes, wildcards, quantifiers, lookarounds) ends an alternative's text.
 * @param {string} source
 * @returns {Alternative[]}
 */
function parse(source) {
  let pos = 0;
  const sequence = (depth) => {
    if (depth > MAX_DEPTH) throw new Unreadable('nested too deeply');
    const alternatives = [];
    let cur = [fresh()];
    const finish = () => {
      alternatives.push(...cur);
      cur = [fresh()];
      if (alternatives.length > MAX_ALTERNATIVES) throw new Unreadable('too many alternatives');
    };
    const open = (dropLast) => {
      for (const v of cur) {
        if (v.open) continue;
        if (dropLast) v.text = v.text.slice(0, -1);
        v.open = true;
        v.end = false;
      }
    };
    const literal = (ch) => { for (const v of cur) { if (v.end) open(false); else if (!v.open) v.text += ch; } };
    while (pos < source.length) {
      const ch = source[pos];
      if (ch === ')') {
        if (depth === 0) throw new Unreadable('unbalanced )');
        break;
      }
      pos++;
      if (ch === '|') finish();
      else if (ch === '^') {
        if (cur.every((v) => !v.open && !v.start && !v.text)) for (const v of cur) v.start = true;
        else open(false);
      } else if (ch === '$') {
        const next = source[pos];
        if (next === undefined || next === '|' || next === ')') for (const v of cur) { if (!v.open) v.end = true; }
        else open(false);
      } else if (ch === '\\') {
        const escaped = source[pos++];
        if (escaped === undefined || /[A-Za-z0-9]/.test(escaped)) open(false);
        else literal(escaped);
      } else if (ch === '[') {
        while (pos < source.length && source[pos] !== ']') pos += source[pos] === '\\' ? 2 : 1;
        pos++;
        open(false);
      } else if (ch === '.') open(false);
      else if (ch === '{' && !BOUNDS.test(source.slice(pos - 1))) literal(ch);
      else if (QUANTIFIERS.includes(ch)) {
        if (ch === '{') pos += BOUNDS.exec(source.slice(pos - 1))[0].length - 1;
        open(ch !== '+');
      } else if (ch === '(') {
        if (source[pos] === '?') {
          if (source[pos + 1] !== ':') throw new Unreadable('lookaround or named group');
          pos += 2;
        }
        const inner = sequence(depth + 1);
        pos++;
        if (pos < source.length && QUANTIFIERS.includes(source[pos]) && (source[pos] !== '{' || BOUNDS.test(source.slice(pos)))) {
          open(false);
          continue;
        }
        const merged = [];
        for (const v of cur) {
          if (v.open) { merged.push(v); continue; }
          for (const g of inner) {
            const impossible = v.end || (g.start && (v.text || v.start));
            merged.push(impossible ? { ...v, open: true, end: false }
              : { start: v.start || g.start, text: v.text + g.text, open: g.open, end: g.end });
          }
        }
        if (merged.length > MAX_ALTERNATIVES) throw new Unreadable('too many alternatives');
        cur = merged;
      } else literal(ch);
    }
    finish();
    return alternatives;
  };
  return sequence(0);
}

/**
 * @param {RegExp} re
 * @returns {{ alternatives: Alternative[], fold: boolean } | null} null when the pattern cannot be read
 */
function analyze(re) {
  const fold = re.flags.includes('i');
  // Code-point semantics (u/v) and non-ASCII case folding are not plain text: leave such patterns broad.
  if (/[uv]/.test(re.flags) || (fold && /[^\x00-\x7f]/.test(re.source))) return null;
  try {
    const alternatives = parse(re.source);
    return { alternatives: fold ? alternatives.map((a) => ({ ...a, text: a.text.toLowerCase() })) : alternatives, fold };
  } catch (e) {
    if (e instanceof Unreadable || e instanceof RangeError) return null;
    throw e;
  }
}

/** True when `name` is `under` itself or a result below it. */
const isUnder = (name, under) => name === under || name.startsWith(under + '/');

/**
 * @param {string} base scenario/case
 * @param {Alternative} alt
 * @param {{ resultText?: string | null, known?: (text: string) => boolean }} context
 */
function altMightMatch(base, alt, context) {
  const text = alt.text;
  if (alt.start) return isUnder(text, base) || (!(alt.end && !alt.open) && base.startsWith(text));
  // Result names are assembled at run time (`${prefix}/hevc10_4k`): only a bare scenario or case name selects by name.
  if (!text || !/^[\w-]+$/.test(text) || !context.known?.(text)) return true;
  const where = base + '/';
  const { resultText } = context;
  if (where.includes(text) || resultText == null) return true;
  for (let k = 0; k <= text.length; k++) {
    if (where.endsWith(text.slice(0, k)) && resultText.includes(text.slice(k))) return true;
  }
  return false;
}

/**
 * Could `re` match `base` or a result below it? True whenever that cannot be ruled out.
 * `known(text)` says whether text is part of a scenario or case name; `resultText` is the step's source.
 * @param {string} base
 * @param {RegExp | null | undefined} re
 * @param {{ resultText?: string | null, known?: (text: string) => boolean }} [context]
 */
function mightMatch(base, re, context = {}) {
  if (!re) return true;
  const read = analyze(re);
  if (!read) return true;
  const lower = (s) => (read.fold ? s.toLowerCase() : s);
  const resultText = context.resultText == null ? context.resultText : lower(context.resultText);
  const known = context.known && ((text) => context.known(text, read.fold));
  return read.alternatives.some((alt) => altMightMatch(lower(base), alt, { resultText, known }));
}

/** Whole result names a flat regex (`^(a|b)$`, `^a$|^b$`) asks for; a group after a prefix narrows the launch only. */
function exactNames(re) {
  const read = re && analyze(re);
  const flat = re && (!re.source.includes('(') || /^\^\((?:\?:)?[^()]+\)\$$/.test(re.source));
  if (!read || read.fold || !flat || !read.alternatives.every((a) => a.start && a.end && !a.open)) return [];
  return read.alternatives.map((a) => a.text);
}

module.exports = { parse, analyze, mightMatch, exactNames, isUnder };
