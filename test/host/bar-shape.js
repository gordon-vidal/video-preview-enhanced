'use strict';
// The visible form of a fake-dom subtree, for the bar's snapshot and lifetime tests.

const visible = (el) => { for (let n = el; n && n.nodeType === 1; n = n.parentNode) if (n.hidden) return false; return true; };
const STYLE_KEYS = ['left', 'top', 'width', 'height', 'right', 'bottom'];

/**
 * #bar and every box in it is a flex box (media/player.css, compare.css, folder-rail.css): whitespace-only text is not
 * rendered. The order of attributes and classes, an empty class list and text-node splits are not visible either, nor
 * is the geometry of a hidden element. `hiddenText: false` also drops the text of hidden elements; `defaults: false` drops
 * an input's value attribute, the form-reset default (`.value` is what it shows).
 */
function shape(n, o = {}) {
  if (n.nodeType === 3) return n.data.trim() && (o.hiddenText !== false || visible(n.parentNode)) ? n.data : '';
  if (n.nodeType !== 1) return n.childNodes.map((c) => shape(c, o)).join('');
  const attrs = [...n._attrs].filter(([k, v]) => (k !== 'class' || v.trim()) && (o.defaults !== false || n.localName !== 'input' || k !== 'value')).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => ` ${k}="${k === 'class' ? v.split(/\s+/).filter(Boolean).sort().join(' ') : v}"`).join('');
  const value = n.localName === 'input' ? ` .value="${n.value}"` : '';
  const style = visible(n) ? STYLE_KEYS.filter((k) => n.style[k] !== undefined && n.style[k] !== '').map((k) => `${k}:${n.style[k]}`).join(';') : '';
  const kids = n.childNodes.map((c) => shape(c, o)).join('');
  return `<${n.localName}${attrs}${value}${style ? ` .style="${style}"` : ''}>${kids}</${n.localName}>`;
}

module.exports = { shape };
