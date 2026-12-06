export type Toast = (text: string, ms?: number) => void;

const FADE_MS = 120;

export function createToast(element: HTMLElement, announce: (text: string) => void, signal?: AbortSignal): Toast {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fade: Animation | undefined;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  signal?.addEventListener('abort', () => { clearTimeout(timer); timer = undefined; }, { once: true });
  return (text, ms = 1500) => {
    if (signal?.aborted) return;
    clearTimeout(timer);
    // An exit fade from the previous message must never hide its replacement.
    if (fade) {
      fade.onfinish = null;
      fade.cancel();
      fade = undefined;
    }
    announce(text);
    element.textContent = text;
    const wasHidden = element.hidden;
    element.hidden = false;
    if (wasHidden && !reducedMotion.matches) fade = element.animate({ opacity: [0, 1] }, FADE_MS);
    timer = setTimeout(() => {
      if (reducedMotion.matches) element.hidden = true;
      else {
        const exit = element.animate({ opacity: [1, 0] }, { duration: FADE_MS, fill: 'forwards' });
        fade = exit;
        exit.onfinish = () => { element.hidden = true; exit.cancel(); fade = undefined; };
      }
    }, ms);
  };
}

export function createPlayFlash(element: HTMLElement, stage: HTMLElement): (playing: boolean) => void {
  let flash: Animation | undefined;
  return (playing) => {
    // The visible stage bounds, so scrolling a 100% picture cannot move the flash offscreen.
    const { left, top, width, height } = stage.getBoundingClientRect();
    element.style.left = `${left + width / 2}px`;
    element.style.top = `${top + height / 2}px`;
    element.classList.toggle('playing', playing);
    flash?.cancel();
    flash = element.animate({
      opacity: [1, 1, 0], scale: ['1', '1', 'var(--play-flash-scale)'], offset: [0, 0.15, 1],
    }, { duration: 420, easing: 'ease-out' });
  };
}
