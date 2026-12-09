'use strict';

// What a --grep / --sub regex can match, read statically so a scenario that cannot match is never launched.
// Understood: literals, escaped punctuation, ^ and $, alternation, (...) and (?:...) groups (cross-multiplied).
// Anything else (classes, wildcards, quantifiers, lookarounds, \d) ends the literal text of its alternative;
// a pattern too odd to read gives null and selects broadly.

const MAX_ALTERNATIVES = 64;
const QUANTIFIERS = '?*+{';

class Unreadable extends Error {}

/** @typedef {{ start: boolean, text: string, open: boolean, end: boolean }} Alternative */

/** @returns {Alternative} */
const fresh = () => ({ start: false, text: '', open: false, end: false });

/**
 * Alternatives of a regex source. `text` is the literal run every match must contain (from the start of the
 * name when `start`), `open` says more than that text follows, `end` says the match is anchored at the end.
 * @param {string} source
 * @returns {Alternative[]}
 */
function parse(source) {
  let pos = 0;
  const sequence = (inGroup) => {
    const alternatives = [];
    let cur = [fresh()];
    const finish = () => { alternatives.push(...cur); cur = [fresh()]; };
    const open = (dropLast) => {
      for (const v of cur) {
        if (v.open) continue;
        if (dropLast) v.text = v.text.slice(0, -1);
        v.open = true;
        v.end = false;
      }
    };
    while (pos < source.length) {
      const ch = source[pos];
      if (ch === ')') {
        if (!inGroup) throw new Unreadable('unbalanced )');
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
        else for (const v of cur) { if (v.end) open(false); else if (!v.open) v.text += escaped; }
      } else if (ch === '[') {
        while (pos < source.length && source[pos] !== ']') pos += source[pos] === '\\' ? 2 : 1;
        pos++;
        open(false);
      } else if (ch === '.') open(false);
      else if (QUANTIFIERS.includes(ch)) {
        if (ch === '{') pos = source.indexOf('}', pos) + 1 || source.length;
        open(ch !== '+');
      } else if (ch === '(') {
        if (source[pos] === '?') {
          if (source[pos + 1] !== ':') throw new Unreadable('lookaround or named group');
          pos += 2;
        }
        const inner = sequence(true);
        pos++;
        if (pos < source.length && QUANTIFIERS.includes(source[pos])) { open(false); continue; }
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
      } else for (const v of cur) { if (v.end) open(false); else if (!v.open) v.text += ch; }
    }
    finish();
    return alternatives;
  };
  return sequence(false);
}

/**
 * @param {RegExp} re
 * @returns {{ alternatives: Alternative[], fold: boolean } | null} null when the pattern cannot be read
 */
function analyze(re) {
  try {
    const fold = re.flags.includes('i');
    const alternatives = parse(re.source);
    return { alternatives: fold ? alternatives.map((a) => ({ ...a, text: a.text.toLowerCase() })) : alternatives, fold };
  } catch (e) {
    if (e instanceof Unreadable) return null;
    throw e;
  }
}

/** True when `name` is `under` itself or a result below it. */
const isUnder = (name, under) => name === under || name.startsWith(under + '/');

/**
 * Can an alternative match a name that is `base` or a result below it (`base/<result>`)? Result names are only
 * known once the case runs, so `resultText` (the case's source, when known) stands in for them: an unanchored
 * literal that appears nowhere in it cannot match a result. Never says no to a name that could match.
 * @param {string} base scenario/case
 * @param {Alternative} alt
 * @param {string | null | undefined} resultText
 */
function altMightMatch(base, alt, resultText) {
  const text = alt.text;
  if (alt.start) return isUnder(text, base) || (!(alt.end && !alt.open) && base.startsWith(text));
  if (!text) return true;
  const where = base + '/';
  if (where.includes(text) || resultText == null) return true;
  for (let k = 0; k <= text.length; k++) {
    if (where.endsWith(text.slice(0, k)) && resultText.includes(text.slice(k))) return true;
  }
  return false;
}

/**
 * Could `re` match `base` or any result below it? True whenever that cannot be ruled out.
 * @param {string} base
 * @param {RegExp | null | undefined} re
 * @param {string | null} [resultText]
 */
function mightMatch(base, re, resultText) {
  if (!re) return true;
  const read = analyze(re);
  if (!read) return true;
  const lower = (s) => (read.fold ? s.toLowerCase() : s);
  const haystack = resultText == null ? resultText : lower(resultText);
  return read.alternatives.some((alt) => altMightMatch(lower(base), alt, haystack));
}

/**
 * Whole result names a regex asks for, which must then run: alternatives anchored at both ends and entirely
 * literal, in a flat list (no group, or one group around all of it): `^(a|b)$`, `^a$|^b$`. A group after a prefix
 * (`^a/(b|c)$`) narrows the launch but does not promise those results.
 */
function exactNames(re) {
  const read = re && analyze(re);
  const flat = re && (!re.source.includes('(') || /^\^\((?:\?:)?[^()]+\)\$$/.test(re.source));
  return !read || read.fold || !flat ? [] : read.alternatives.filter((a) => a.start && a.end && !a.open).map((a) => a.text);
}

module.exports = { parse, analyze, mightMatch, exactNames, isUnder };
