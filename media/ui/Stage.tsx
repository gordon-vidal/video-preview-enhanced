import { Component, render } from 'preact';
import type { VNode } from 'preact';
import { setText } from './patch';
import { frameOf, sameFacts, sameStage, stageView } from './stageView';
import type { CellFrame, CellPicture, CellView, StageFacts, StageRect, StageView, TileAct, TileStatsCard } from './stageView';
import { TileOverlay } from './TileOverlay';

/** One tile's picture target: the page draws the clip's frame into the canvas the stage keeps for it. */
export interface CellSurface {
  draw(frame: number, picture: CellPicture): void;
  detach(): void;
}

export interface CellSurfaces {
  /** Once per clip while it is on the stage: a reorder or a layout change keeps the canvas. */
  attach(clip: string, canvas: HTMLCanvasElement): CellSurface;
}

export interface StageActions {
  tile(act: TileAct, clip: string, step: number): void;
  /** `true`: the click only closed a menu or ended a drag. */
  dismiss(): boolean;
  playPause(): void;
  enlarge(clip: string): void;
  addVideo(): void;
}

export interface StageOptions {
  /** The host's #cells: the stage draws everything in it. */
  readonly root: HTMLElement;
  readonly win: Window;
  readonly surfaces: CellSurfaces;
  readonly actions: StageActions;
  readonly reducedMotion?: () => boolean;
}

export const GLIDE_MS = 200;
export const GLIDE_EASE = 'cubic-bezier(0.2, 0, 0, 1)';
const DBLCLICK_MS = 250;
const NOT_A_TILE_CLICK = 'button, .tile-stats, #menu';
const ACTS: ReadonlySet<string> = new Set<TileAct>(['enlarge', 'remove', 'nudge', 'openVid', 'info', 'sound', 'move']);

interface CellOn {
  readonly click: (e: MouseEvent) => void;
  readonly dblclick: (e: MouseEvent) => void;
}

interface CellProps {
  readonly view: CellView;
  readonly multi: boolean;
  readonly loading: boolean;
  readonly closeIcon: string;
  readonly on: CellOn;
  readonly surfaces: CellSurfaces;
  readonly slot: (clip: string, cell: Cell | null) => void;
}

const sameCell = (a: CellProps, b: CellProps): boolean => {
  if (a.multi !== b.multi || a.loading !== b.loading || a.closeIcon !== b.closeIcon || a.on !== b.on) return false;
  const x = a.view, y = b.view;
  return (Object.keys(x) as (keyof CellView)[]).every((k) => k === 'frame' || JSON.stringify(x[k]) === JSON.stringify(y[k]));
};

/** One keyed tile. Its canvas lives as long as its clip is on the stage; the frame readouts patch the DOM directly. */
class Cell extends Component<CellProps> {
  el: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private target: CellSurface | null = null;
  private label: HTMLElement | null = null;
  private oor: HTMLElement | null = null;
  private readonly cellRef = (el: HTMLElement | null) => { this.el = el; };
  private readonly canvasRef = (el: HTMLCanvasElement | null) => { this.canvas = el; };
  private readonly oorRef = (el: HTMLElement | null) => { this.oor = el; };

  componentDidMount(): void {
    if (this.canvas) this.target = this.props.surfaces.attach(this.props.view.clip, this.canvas);
    this.props.slot(this.props.view.clip, this);
    this.found();
  }

  shouldComponentUpdate(next: CellProps): boolean {
    if (sameCell(this.props, next)) {
      this.patch(next.view.frame);
      return false;
    }
    return true;
  }

  componentDidUpdate(): void {
    this.found();
  }

  componentWillUnmount(): void {
    this.props.slot(this.props.view.clip, null);
    const target = this.target;
    this.target = null;
    target?.detach();
  }

  draw(view: CellView): void {
    this.target?.draw(view.frame.frame, view.picture);
  }

  /** Against the DOM, so a render in between cannot leave a readout stale. */
  patch(f: CellFrame): void {
    const el = this.el;
    if (!el) return;
    if (this.label) setText(this.label, f.label);
    if (this.props.multi && !this.props.view.split && el.classList.contains('ended') !== f.ended) el.classList.toggle('ended', f.ended);
    if (this.oor && this.oor.hidden === f.oneSideOut) this.oor.hidden = !f.oneSideOut;
  }

  private found(): void {
    this.label = this.el?.querySelector<HTMLElement>('.ov .fr') ?? null;
    this.patch(this.props.view.frame);
  }

  render(): VNode {
    const { view: v, multi, loading, on, closeIcon } = this.props;
    const tile = multi && !v.split;
    const cls = `cell${v.split ? ' split' : ''}${v.confirming ? ' confirming' : ''}${v.statsOpen ? ' show-stats' : ''}`
      + `${loading ? ' loading' : ''}${v.lift ? ' lifted' : ''}`;
    // Split B sits above A whatever the page order: its canvas is clipped at the divider and A shows through.
    const z = v.lift ? '5' : v.role === 'split-b' ? '1' : '';
    const style: Record<string, string> = {
      left: `${v.rect.x}px`, top: `${v.rect.y}px`, width: `${v.rect.w}px`, height: `${v.rect.h}px`,
      transform: v.lift ? `translate(${v.lift.dx}px, ${v.lift.dy}px)` : '', zIndex: z,
      background: v.role === 'split-b' ? 'transparent' : '',
      '--pic-l': v.insets.l, '--pic-t': v.insets.t, '--pic-r': v.insets.r, '--pic-b': v.insets.b,
    };
    return (
      <div class={cls} data-clip={v.clip} data-role={v.role} data-tile={v.split ? 'split' : String(v.vid)} data-letter={v.letter}
        aria-busy={loading ? 'true' : undefined} style={style} ref={this.cellRef} onClick={on.click} onDblClick={on.dblclick}>
        <canvas key="cv" ref={this.canvasRef} />
        {tile ? <div key="border" class="cell-border" /> : null}
        {tile ? <div key="ended" class="ended-ov"><span class="ended-badge">No frame (clip ended)</span></div> : null}
        {tile ? <TileStats key="stats" card={v.stats} vid={v.vid} letter={v.letter} closeIcon={closeIcon} /> : null}
        {multi && v.role === 'split-b' ? <div key="oor" class="oor" ref={this.oorRef}>One side has no picture at this moment</div> : null}
        {v.overlay ? <div key="ov" class="ov"><TileOverlay {...v.overlay} /></div> : null}
        {v.move ? (
          <div key="move" class="move">
            {v.move.map((m) => (
              <button key={m.d} type="button" class="tbtn" data-act="move" data-i={String(v.vid)} data-d={String(m.d)} aria-label={m.label}
                title={m.label} disabled={m.disabled} dangerouslySetInnerHTML={{ __html: m.icon }} />
            ))}
          </div>
        ) : null}
      </div>
    );
  }
}

function TileStats(p: { card: TileStatsCard | null; vid: number; letter: string; closeIcon: string }): VNode {
  const c = p.card;
  return (
    <div class="tile-stats">
      {c ? <button key="close" class="tile-stats-close" type="button" data-act="info" data-i={String(p.vid)} aria-label={`Close details for ${p.letter}`}
        title="Close details" dangerouslySetInnerHTML={{ __html: p.closeIcon }} /> : null}
      {c ? (
        <div key="top" class="itop">
          <div class="iname">{c.title}</div>
          {c.sub ? <div class="isub">{c.sub}</div> : null}
        </div>
      ) : null}
      {c ? <dl key="grid" class="igrid">{c.rows.flatMap((r, i) => [<dt key={`t${i}`}>{r.label}</dt>, <dd key={`d${i}`} class={r.diff ? 'diff' : undefined}>{r.value}</dd>])}</dl> : null}
    </div>
  );
}

const rect = (r: StageRect) => ({ left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });

function Splitter(p: { view: StageView['splitter'] }): VNode {
  const sp = p.view;
  if (!sp) return <div id="splitter" class="splitter" role="separator" tabIndex={0} aria-label="Spotlight size" hidden><div class="splitter-bar" /></div>;
  const horiz = sp.orientation === 'horizontal';
  // 8 px wider than the gap, so it is easy to grab (compare-grid spotlightLayout).
  const style = horiz
    ? { left: `${sp.x}px`, top: `${sp.y - 4}px`, width: `${sp.w}px`, height: `${sp.h + 8}px` }
    : { left: `${sp.x - 4}px`, top: `${sp.y}px`, width: `${sp.w + 8}px`, height: `${sp.h}px` };
  return (
    <div id="splitter" class={`splitter ${horiz ? 'h' : 'v'}`} role="separator" tabIndex={0} aria-label="Spotlight size"
      aria-orientation={horiz ? 'horizontal' : 'vertical'} aria-valuemin={10} aria-valuemax={90} aria-valuenow={sp.percent}
      aria-valuetext={`Spotlight ${sp.percent}%`} style={style}>
      <div class="splitter-bar" />
    </div>
  );
}

function Divider(p: { view: StageView['divider'] }): VNode {
  const d = p.view;
  const pct = d ? d.percent : 50;
  return (
    <div id="divider" role="slider" tabIndex={0} aria-label="Split position" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
      aria-valuetext={`A ${pct}%, B ${100 - pct}%`} title="Drag, or ← → (Shift: 10 %), Home / End" hidden={!d}
      style={d ? { left: `${d.left}px`, top: `${d.top}px`, height: `${d.height}px`, bottom: 'auto' } : undefined}>
      <span class="h" />
    </div>
  );
}

/** Size glides by width and height, not scale, so names and buttons in a tile never stretch. */
class LayoutGlide {
  private readonly running = new Map<string, Animation>();

  /** Where the tiles are now, mid-glide included; the glides end here. */
  measure(cells: ReadonlyMap<string, Cell>): Map<string, DOMRect> {
    const at = new Map<string, DOMRect>();
    for (const [clip, cell] of cells) if (cell.el) at.set(clip, cell.el.getBoundingClientRect());
    this.cancel();
    return at;
  }

  play(from: ReadonlyMap<string, DOMRect>, cells: ReadonlyMap<string, Cell>, still: ReadonlySet<string>): void {
    for (const [clip, a] of from) {
      const el = cells.get(clip)?.el;
      if (!el || still.has(clip) || typeof el.animate !== 'function') continue;
      const b = el.getBoundingClientRect();
      const dx = a.left - b.left, dy = a.top - b.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5) continue;
      const anim = el.animate([
        { transform: `translate(${dx}px, ${dy}px)`, width: `${a.width}px`, height: `${a.height}px` },
        { transform: 'translate(0px, 0px)', width: `${b.width}px`, height: `${b.height}px` },
      ], { duration: GLIDE_MS, easing: GLIDE_EASE });
      this.running.set(clip, anim);
      anim.onfinish = () => { if (this.running.get(clip) === anim) this.running.delete(clip); };
    }
  }

  /** A tile that leaves, or is lifted: an animation would hold it where the glide puts it. */
  drop(clip: string): void {
    const anim = this.running.get(clip);
    this.running.delete(clip);
    anim?.cancel();
  }

  cancel(): void {
    const all = [...this.running.values()];
    this.running.clear();
    for (const a of all) a.cancel();
  }

  active(): boolean {
    return this.running.size > 0;
  }
}

const sameClips = (a: StageView, b: StageView) =>
  a.cells.length === b.cells.length && a.cells.every((c) => b.cells.some((d) => d.clip === c.clip));
const moved = (a: StageView, b: StageView) =>
  b.cells.some((c) => { const was = a.cells.find((d) => d.clip === c.clip); return !!was && JSON.stringify(was.rect) !== JSON.stringify(c.rect); });
/** The wipe clips B for its final layout at once: a glide in or out would show a gap or a stretched picture. */
const wipeTurns = (a: StageView, b: StageView) =>
  b.cells.some((c) => { const was = a.cells.find((d) => d.clip === c.clip); return !!was && was.split !== c.split; });
const landed = (a: StageView, b: StageView) =>
  a.cells.some((c) => !!c.lift && !b.cells.find((d) => d.clip === c.clip)?.lift);

/** The stage: one keyed tile per clip (its canvas kept across reorders and layout changes), the Spotlight splitter, the
 * Split Wipe divider and the drag skeleton. A layout change glides the tiles to their new places. Everything it starts
 * ends with dispose(), which empties #cells for the next mount. */
export class Stage {
  static mount(options: StageOptions): Stage {
    return new Stage(options);
  }

  readonly el: { readonly splitter: HTMLElement; readonly divider: HTMLElement };
  private view: StageView | null = null;
  private facts: StageFacts | null = null;
  private loading: ReadonlySet<string> = new Set();
  private order: readonly string[] = [];
  private readonly cells = new Map<string, Cell>();
  private readonly glide = new LayoutGlide();
  private readonly classes = new Set<string>();
  private clickTimer = 0;
  private alive = true;
  private readonly slot = (clip: string, cell: Cell | null) => {
    if (cell) this.cells.set(clip, cell);
    else if (this.cells.delete(clip)) this.glide.drop(clip);
  };
  private readonly on: CellOn = {
    click: (e) => this.onClick(e),
    dblclick: (e) => this.onDblClick(e),
  };
  private readonly addClick = (e: MouseEvent) => {
    if (!this.alive) return;
    if ((e.target as Element | null)?.closest?.('button')) {
      e.stopPropagation();
      this.o.actions.addVideo();
      return;
    }
    if (!this.o.actions.dismiss()) this.o.actions.playPause();
  };

  private constructor(private readonly o: StageOptions) {
    this.paint();
    const find = (id: string) => {
      const el = o.root.querySelector<HTMLElement>(`#${id}`);
      if (!el) throw new Error(`Stage: #${id} is missing`);
      return el;
    };
    this.el = { splitter: find('splitter'), divider: find('divider') };
  }

  update(facts: StageFacts): void {
    if (!this.alive) return;
    const was = this.facts;
    this.facts = facts;
    const last = this.view;
    if (last && was && sameFacts(was, facts)) {
      const byClip = new Map(facts.cells.map((c) => [c.clip, c]));
      this.frame({ ...last, cells: last.cells.map((c) => ({ ...c, frame: frameOf(facts, byClip.get(c.clip) ?? facts.cells[0]) })) });
      return;
    }
    const view = stageView(facts);
    if (last && sameStage(last, view)) {
      this.frame(view);
      return;
    }
    const resized = !!last && (last.size.w !== view.size.w || last.size.h !== view.size.h);
    const shifted = !!last && moved(last, view);
    const glides = !!last && !resized && !this.reduced() && sameClips(last, view) && last.heroRatio === view.heroRatio
      && !wipeTurns(last, view) && (shifted || landed(last, view));
    const from = glides ? this.glide.measure(this.cells) : null;
    if (!from && (resized || shifted || this.reduced())) this.glide.cancel();
    for (const c of view.cells) if (c.lift) this.glide.drop(c.clip);
    this.view = view;
    this.paint();
    if (from) this.glide.play(from, this.cells, new Set(view.cells.filter((c) => c.lift).map((c) => c.clip)));
    for (const c of view.cells) this.cells.get(c.clip)?.draw(c);
  }

  /** Only the frame readouts and the pictures change: no render. */
  private frame(view: StageView): void {
    this.view = view;
    for (const c of view.cells) {
      const cell = this.cells.get(c.clip);
      if (!cell) continue;
      cell.patch(c.frame);
      cell.draw(c);
    }
  }

  /** The tiles whose decoder owes a frame. */
  setLoading(ids: Iterable<string>): void {
    if (!this.alive) return;
    const next = new Set(ids);
    if (next.size === this.loading.size && [...next].every((id) => this.loading.has(id))) return;
    this.loading = next;
    this.paint();
  }

  /** Stage px of the Split Wipe picture. */
  splitPicture(): StageRect | null {
    return this.view ? this.view.splitPicture : null;
  }

  /** A layout glide is under way. */
  gliding(): boolean {
    return this.glide.active();
  }

  dispose(): void {
    if (!this.alive) return;
    this.alive = false;
    if (this.clickTimer) this.o.win.clearTimeout(this.clickTimer);
    this.clickTimer = 0;
    this.glide.cancel();
    render(null, this.o.root);
    for (const c of this.classes) this.o.root.classList.remove(c);
    this.classes.clear();
    this.view = null;
    this.facts = null;
  }

  private reduced(): boolean {
    if (this.o.reducedMotion) return this.o.reducedMotion();
    try {
      return !!this.o.win.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }

  private setClass(name: string, on: boolean): void {
    if (this.classes.has(name) === on) return;
    if (on) this.classes.add(name); else this.classes.delete(name);
    this.o.root.classList.toggle(name, on);
  }

  /** Layout order, but a tile holding the focus is never moved in the page: moving it would drop the focus. */
  private pageOrder(view: StageView): readonly string[] {
    const want = view.cells.map((c) => c.clip);
    const active = this.o.root.ownerDocument.activeElement;
    const focused = active && this.o.root.contains(active) ? active.closest('.cell')?.getAttribute('data-clip') : null;
    if (!focused || !this.order.includes(focused)) return want;
    const kept = this.order.filter((id) => want.includes(id));
    return [...kept, ...want.filter((id) => !kept.includes(id))];
  }

  private paint(): void {
    const view = this.view;
    if (view) {
      this.setClass('dense', view.dense);
      this.order = this.pageOrder(view);
    }
    const byClip = new Map(view ? view.cells.map((c) => [c.clip, c]) : []);
    render(
      <>
        {this.order.map((clip) => {
          const c = byClip.get(clip);
          return c && view ? (
            <Cell key={clip} view={c} multi={view.multi} loading={this.loading.has(clip)} closeIcon={view.closeIcon} on={this.on}
              surfaces={this.o.surfaces} slot={this.slot} />
          ) : null;
        })}
        {view?.addSlot ? (
          <div key="add" class="cell add" style={rect(view.addSlot)} onClick={this.addClick}>
            <button type="button" class="addcell">+ Add video</button>
          </div>
        ) : null}
        {view?.skeleton ? (
          <div key="skeleton" class="skeleton" style={rect(view.skeleton.rect)}>
            <span class="skeleton-label">{view.skeleton.label}</span>
          </div>
        ) : null}
        <Splitter key="splitter" view={view ? view.splitter : null} />
        <Divider key="divider" view={view ? view.divider : null} />
      </>,
      this.o.root,
    );
  }

  private cellOf(e: Event): { cell: HTMLElement; clip: string; view: CellView } | null {
    const cell = e.currentTarget as HTMLElement | null;
    const clip = cell?.getAttribute('data-clip');
    const view = clip ? this.view?.cells.find((c) => c.clip === clip) : undefined;
    return cell && clip && view ? { cell, clip, view } : null;
  }

  private onClick(e: MouseEvent): void {
    if (!this.alive || !this.view?.multi) return;
    const at = this.cellOf(e);
    const target = e.target as Element | null;
    if (!at || !target || typeof target.closest !== 'function') return;
    const b = target.closest<HTMLButtonElement>('[data-act]');
    if (b && at.cell.contains(b)) {
      if (b.disabled) return;
      e.stopPropagation();
      this.press(b, at.cell, at.clip);
      return;
    }
    if (target.closest(NOT_A_TILE_CLICK)) return;
    if (this.o.actions.dismiss()) return;
    // A single click waits out the double-click (enlarge) window, so playback never stutters pause → play.
    if (at.view.split) { this.o.actions.playPause(); return; }
    if (this.clickTimer) this.o.win.clearTimeout(this.clickTimer);
    this.clickTimer = this.o.win.setTimeout(() => {
      this.clickTimer = 0;
      if (this.alive) this.o.actions.playPause();
    }, DBLCLICK_MS);
  }

  private onDblClick(e: MouseEvent): void {
    if (!this.alive || !this.view?.multi) return;
    const at = this.cellOf(e);
    const target = e.target as Element | null;
    if (!at || (target && typeof target.closest === 'function' && target.closest(NOT_A_TILE_CLICK))) return;
    if (this.clickTimer) { this.o.win.clearTimeout(this.clickTimer); this.clickTimer = 0; }
    if (!at.view.split) this.o.actions.enlarge(at.clip);
  }

  private press(b: HTMLButtonElement, cell: HTMLElement, clip: string): void {
    const act = b.getAttribute('data-act') ?? '';
    if (!ACTS.has(act)) return;
    const step = Number(b.getAttribute('data-d')) || 0;
    const focused = b.ownerDocument.activeElement === b;
    const closesCard = b.classList.contains('tile-stats-close');
    this.o.actions.tile(act as TileAct, clip, step);
    if (!this.alive) return;
    if (closesCard) cell.querySelector<HTMLElement>('.tile-bottom-pill [data-act="info"]')?.focus();
    else if (act === 'move' && focused && (b.disabled || !b.isConnected)) {
      const sel = '[data-act="move"]:not([disabled])';
      (cell.querySelector<HTMLElement>(`${sel}[data-d="${step}"]`) ?? cell.querySelector<HTMLElement>(sel))?.focus();
    }
  }
}
