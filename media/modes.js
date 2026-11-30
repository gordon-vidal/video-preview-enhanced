// @ts-check
'use strict';
/* exported VpeModes */
const VpeModes = (() => {
  /**
   * @param {KeyboardEvent} e
   */
  function isToolKey(e) {
    const altGr = !!(e.getModifierState && e.getModifierState('AltGraph'));
    if (e.metaKey) return false;
    if (e.ctrlKey && !altGr) return e.key === 'g' || e.key === 'G';
    if (e.altKey && !altGr) return false;
    switch (e.key) {
      case 'x': case 'X': case 'w': case 'W': case 'z': case 'Z': case 'i': case 'I':
      case 's': case 'S': case 'c': case 'C': case 'b': case 'B':
      case '{': case '}': case 'PageUp': case 'PageDown':
        return true;
      case 'a': return true;
      case 'A': return !e.shiftKey; // Shift+A is the next audio track
      default: return false;
    }
  }

  /**
   * A mouse-clicked button keeps focus without :focus-visible, so Space there must still play and pause.
   * @param {KeyboardEvent} e
   */
  function ownsKey(e) {
    const t = /** @type {any} */ (e.target);
    if (!t || t.nodeType !== 1) return false;
    if (t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return true;
    if (t.tagName === 'INPUT') {
      if (!/^(range|checkbox|radio|button|submit|reset)$/i.test(t.type)) return true;
      return e.key === ' ' && /^(checkbox|radio)$/i.test(t.type);
    }
    if (e.key !== ' ' && e.key !== 'Enter') return false;
    const button = t.tagName === 'BUTTON' || /^(button|menuitem|menuitemradio|menuitemcheckbox)$/.test(t.getAttribute('role') || '');
    let visible = false;
    try { visible = t.matches(':focus-visible'); } catch { visible = true; }
    return button && visible;
  }

  return { isToolKey, ownsKey };
})();

if (typeof module !== 'undefined') module.exports = VpeModes;
