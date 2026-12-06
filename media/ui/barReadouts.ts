import { stepBadge, stepName, type StepSize } from './playerText';

export interface RangeMarks {
  readonly hidden: boolean;
  readonly left: number;
  readonly width: number;
  readonly aPct: number | null;
  readonly bPct: number | null;
}

export function drawRangeMarks(band: HTMLElement, pinA: HTMLElement, pinB: HTMLElement, marks: RangeMarks): void {
  const { hidden, left, width, aPct, bPct } = marks;
  band.hidden = hidden;
  band.classList.toggle('has-range', aPct !== null && bPct !== null);
  band.style.left = `${left}%`;
  band.style.width = `${Math.min(100 - left, width)}%`;
  pinA.hidden = aPct === null;
  pinB.hidden = bPct === null;
  if (aPct !== null) pinA.style.left = `${aPct}%`;
  if (bPct !== null) pinB.style.left = `${bPct}%`;
}

export function drawRangeButtons(btnA: HTMLElement, btnB: HTMLElement, ab: { readonly a: number | null; readonly b: number | null }): void {
  btnA.setAttribute('aria-pressed', String(ab.a !== null));
  btnB.setAttribute('aria-pressed', String(ab.b !== null));
}

export function drawStepBadges(badges: ReadonlyArray<HTMLElement | null | undefined>, v: StepSize): void {
  for (const b of badges) {
    if (!b) continue;
    b.textContent = stepBadge(v);
    b.dataset.default = v === 'frame' ? '1' : '0';
    b.title = `Step size: ${stepName(v)}. Click to change`;
    b.setAttribute('aria-label', `Step size: ${stepName(v)}`);
  }
}

/** The wrapper keeps .dragging so a drag that leaves Mute + slider does not fold the slider under the pointer. */
export function holdVolumeOpen(input: HTMLElement, signal?: AbortSignal): void {
  const wrap = input.closest('.vol-wrap');
  const win = input.ownerDocument.defaultView;
  if (!wrap || !win || signal?.aborted) return;
  const end = () => {
    wrap.classList.remove('dragging');
    win.removeEventListener('pointerup', end, true);
    win.removeEventListener('pointercancel', end, true);
  };
  input.addEventListener('pointerdown', (e) => {
    if ((e as PointerEvent).button !== 0) return;
    wrap.classList.add('dragging');
    win.addEventListener('pointerup', end, true);
    win.addEventListener('pointercancel', end, true);
  }, { signal });
  signal?.addEventListener('abort', end, { once: true });
}
