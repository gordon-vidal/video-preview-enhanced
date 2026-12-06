import { PageIsland } from './PageIsland';

/** The host's own error actions that need no label of their own. */
export const OVERLAY_ACTIONS: Readonly<Record<string, string>> = Object.freeze({ setupFfmpeg: 'Set up ffmpeg' });

export interface OverlayError {
  readonly message: string;
  readonly hint?: string;
  readonly action?: string | { readonly id: string; readonly label?: string } | null;
}

export interface LifecycleOverlayOptions {
  /** #overlay: renders inside it from the first status or error on, and gives its markup and state back at the end. */
  readonly el: HTMLElement;
  readonly signal: AbortSignal;
  /** The host action of the error's button. */
  readonly onAction: (id: string) => void;
  readonly announce?: (text: string) => void;
}

interface OverlayState {
  readonly lines: readonly string[] | null;
  readonly text: string;
  readonly hint: string;
  readonly action: { readonly id: string; readonly label: string } | null;
  readonly busy: boolean;
}

function OverlayView(p: { state: OverlayState; press: () => void }) {
  const s = p.state;
  const label = s.busy ? 'Downloading…' : s.action?.label ?? '';
  return (
    <>
      <div id="message">{s.lines ? s.lines.map((line) => <div class="overlay-line">{line}</div>) : s.text}</div>
      <div id="hint">{s.hint}</div>
      <button
        type="button"
        id="action"
        class="vpe-btn vpe-btn-main"
        hidden={!s.action}
        disabled={s.busy}
        aria-label={label ? undefined : 'Overlay action'}
        onClick={(e) => { e.stopPropagation(); p.press(); }}
      >
        {label}
      </button>
    </>
  );
}

type HostMessage = { readonly type?: unknown; readonly [field: string]: unknown };

/** The centred status line while a video opens, and the error card of one that cannot play (docs/DESIGN.md). */
export class LifecycleOverlay {
  private readonly island: PageIsland;
  private state: OverlayState = { lines: null, text: '', hint: '', action: null, busy: false };
  private lastAnnounced = '';

  constructor(private readonly o: LifecycleOverlayOptions) {
    this.island = new PageIsland(o.el);
    const { hidden } = o.el;
    const error = o.el.classList.contains('error');
    o.signal.addEventListener('abort', () => {
      this.island.dispose();
      o.el.hidden = hidden;
      o.el.classList.toggle('error', error);
    }, { once: true });
  }

  isShown(): boolean { return !this.o.el.hidden; }

  /** Several lines: one per Compare tile. */
  showStatus(textOrLines: string | readonly string[], hint = ''): void {
    const lines = Array.isArray(textOrLines) ? textOrLines.map(String).filter(Boolean) : null;
    const text = lines ? lines.join('. ') : String(textOrLines || '');
    this.draw({ lines, text, hint: hint || '', action: null, busy: false }, false);
    this.announce(hint ? `${text} ${hint}` : text);
  }

  showError(e: OverlayError): void {
    const text = String(e.message || '');
    const act = e.action ?? null;
    const id = typeof act === 'string' ? act : act?.id;
    const label = (act && typeof act === 'object' && act.label) || (id && OVERLAY_ACTIONS[id]);
    this.draw({ lines: null, text, hint: e.hint || '', action: id && label ? { id, label } : null, busy: false }, true);
    this.announce(e.hint ? `${text} ${e.hint}` : text);
  }

  hide(): void {
    const { el } = this.o;
    el.hidden = true;
    el.classList.remove('error');
    if (this.island.rendered) this.draw({ lines: null, text: '', hint: '', action: null, busy: false }, false, true);
    this.lastAnnounced = '';
  }

  /** The host's error and status messages; a status after the video started changes nothing. */
  onHostMessage(msg: HostMessage | null | undefined, ctx: { readonly started?: boolean } = {}): boolean {
    if (!msg) return false;
    if (msg.type === 'error') {
      const action = msg['action'];
      this.showError({
        message: String(msg['message'] ?? ''),
        hint: typeof msg['hint'] === 'string' ? msg['hint'] : '',
        action: typeof action === 'string' || (action && typeof action === 'object') ? action as OverlayError['action'] : null,
      });
      return true;
    }
    if (msg.type === 'status') {
      if (!ctx.started && !this.o.el.hidden) this.showStatus(String(msg['text'] ?? ''));
      return true;
    }
    return false;
  }

  private draw(state: OverlayState, error: boolean, keepHidden = false): void {
    if (this.o.signal.aborted) return;
    this.state = state;
    const { el } = this.o;
    el.classList.toggle('error', error);
    this.island.render(<OverlayView state={state} press={() => this.press()} />);
    if (!keepHidden) el.hidden = !state.text;
  }

  private press(): void {
    const s = this.state;
    if (this.o.signal.aborted || !s.action || s.busy) return;
    this.draw({ ...s, busy: true }, this.o.el.classList.contains('error'));
    this.o.onAction(s.action.id);
  }

  private announce(text: string): void {
    if (!text || text === this.lastAnnounced) return;
    this.lastAnnounced = text;
    this.o.announce?.(text);
  }
}
