'use strict';
/* exported VpeRangeDrag */

/** Keep range drags on the input even outside the webview. Native keyboard input stays enabled. */
const VpeRangeDrag = {
  bindSeek(input, { preview, finish, commit, mapPointer, mapValue }) {
    let pending = null;
    const readValue = () => {
      const mapped = mapValue ? mapValue(input.value) : Number(input.value);
      return Number.isFinite(mapped) ? mapped : Number(input.value);
    };
    const drag = VpeRangeDrag.bind(input, (event) => {
      const target = pending;
      pending = null;
      finish();
      if (target !== null && event?.type === 'pointerup') commit(target);
    }, () => {
      if (pending === null) {
        pending = readValue();
        preview(pending);
      }
    }, mapPointer ? { mapPointer } : undefined);
    input.addEventListener('input', () => {
      const frame = readValue();
      if (drag.dragging()) {
        pending = frame;
        preview(frame);
      } else {
        commit(frame);
      }
    });
    return drag;
  },

  bind(input, onEnd = () => {}, onStart = () => {}, opts = {}) {
    const win = input.ownerDocument.defaultView;
    const emit = (type) => input.dispatchEvent(new win.Event(type, { bubbles: true }));
    const mapPointer = opts && typeof opts.mapPointer === 'function' ? opts.mapPointer : null;
    let pointerId = null;

    function move(e) {
      if (e.pointerId !== pointerId) return;
      const rect = input.getBoundingClientRect();
      if (!rect.width) return;
      const old = input.value;
      if (mapPointer) {
        const mapped = mapPointer(e.clientX, rect);
        if (!Number.isFinite(mapped)) return;
        input.value = String(mapped);
      } else {
        const min = Number(input.min), max = Number(input.max), step = Number(input.step);
        const fraction = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        input.value = String(min + Math.round(fraction * (max - min) / step) * step);
      }
      // The native range normalizes and clamps the assigned value.
      if (input.value !== old) emit('input');
    }

    function stop(e) {
      if (pointerId === null) return;
      const id = pointerId;
      pointerId = null;
      win.removeEventListener('pointermove', move, true);
      win.removeEventListener('pointerup', finish, true);
      win.removeEventListener('pointercancel', finish, true);
      win.removeEventListener('blur', stop);
      input.removeEventListener('lostpointercapture', finish);
      if (input.hasPointerCapture(id)) input.releasePointerCapture(id);
      emit('change');
      onEnd(e);
    }

    function finish(e) {
      if (e.pointerId !== pointerId) return;
      if (e.type === 'pointerup') move(e);
      stop(e);
    }

    input.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || input.disabled || Number(input.max) <= Number(input.min)) return;
      e.preventDefault();
      if (pointerId !== null) return;
      pointerId = e.pointerId;
      input.focus({ preventScroll: true });
      try { input.setPointerCapture(pointerId); } catch { /* synthetic pointer (test hook) */ }
      win.addEventListener('pointermove', move, true);
      win.addEventListener('pointerup', finish, true);
      win.addEventListener('pointercancel', finish, true);
      win.addEventListener('blur', stop);
      input.addEventListener('lostpointercapture', finish);
      move(e);
      onStart();
    });

    return { dragging: () => pointerId !== null, stop };
  },

  /**
   * The wheel over a slider steps it: onStep(+1 up / -1 down); return false to leave the event alone (the page
   * scrolls). Returns the unbind function.
   */
  wheelStep(input, onStep) {
    const on = (e) => {
      if (!e.deltaY || onStep(e.deltaY < 0 ? 1 : -1) === false) return;
      e.preventDefault();
    };
    input.addEventListener('wheel', on, { passive: false });
    return () => input.removeEventListener('wheel', on);
  },
};

if (typeof window !== 'undefined') window.VpeRangeDrag = VpeRangeDrag;
if (typeof module !== 'undefined') module.exports = VpeRangeDrag;
