import { render } from 'preact';
import type { ComponentChildren, VNode } from 'preact';
import { hideTopLayer, positionAnchored, showTopLayer } from './floating';
import { Icon, PanelBackHead, PanelHeading, PanelRow, PanelSep, RadioGroup, StepperRow, SwitchRow } from './PanelPrimitives';
import {
  PANEL_SPEEDS, SPEED_MAX, SPEED_MIN, SPEED_STEP, STEP_SIZES, clampRate, keyGroups, qualityLabel, qualityRows, resolutionChoices,
  speedText, stepName,
} from './playerText';
import type { Facts, NavSize, QualityState, StepSize } from './playerText';

export type PanelPage = 'main' | 'autoplay' | 'speed' | 'ab' | 'inspect' | 'picture' | 'transcode' | 'subs' | 'audio' | 'quality'
  | 'info' | 'step';

export interface PanelTool {
  readonly label: string;
  readonly title?: string;
  readonly key?: string;
  readonly note?: string;
  readonly ariaLabel?: string;
  readonly group?: string;
  readonly keepOpen?: boolean;
  readonly run: () => void;
}

export interface PanelAudioTrack {
  readonly id: string | number;
  readonly main: string;
  readonly sub?: string;
  readonly checked?: boolean;
}

export interface PanelTranscode {
  readonly mode?: string;
  readonly maxBitrateMbps: number;
  readonly active: boolean;
  readonly resolution?: number;
  readonly defaultResolution?: number;
  readonly sourceHeight?: number;
  readonly splitBitrate?: boolean;
}

export interface PanelState {
  readonly compare?: { readonly soundLabel: string } | null;
  readonly rate: number;
  readonly loop?: boolean;
  readonly autoplay?: { readonly onOpen?: boolean; readonly mode: string; readonly label: string; readonly next: boolean } | null;
  readonly jump: { readonly arrow: NavSize; readonly shift: NavSize; readonly ctrl: NavSize };
  readonly stepSize?: StepSize;
  readonly abLabel?: string;
  readonly ab?: { readonly items?: readonly PanelTool[] } | null;
  readonly picture?: { readonly mode: string; readonly pct: number | null } | null;
  readonly quality?: QualityState | null;
  readonly tools?: readonly PanelTool[];
  readonly subsLabel?: string;
  readonly audioLabel?: string;
  readonly hasSound?: boolean;
  readonly tracks: { readonly audio: readonly PanelAudioTrack[] };
  readonly facts: Facts;
  readonly infoTabs?: { readonly keys: readonly string[]; readonly sel: number; readonly pick: (i: number) => void } | null;
  readonly canExternal?: boolean;
  readonly canUseOriginal?: boolean;
  readonly transcode?: PanelTranscode | null;
}

export interface PanelActions {
  readonly loop: () => void;
  readonly copyFrame: () => void;
  readonly extSettings: () => void;
  readonly setRate: (rate: number) => void;
  readonly pickRate: (rate: number) => void;
  readonly stepRate: (dir: number) => void;
  readonly setPicture: (mode: string) => void;
  readonly zoomPicture: (dir: number) => void;
  readonly resetPicture: () => void;
  readonly setPlayOnOpen: (on: boolean) => void;
  readonly setAutoplay: (mode: string) => void;
  readonly stepSize: (size: StepSize) => void;
  readonly selectAudio?: (id: string | number) => void;
  readonly setQuality: (pick: 'auto' | number) => void;
  readonly setTranscode: (mode: string) => void;
  readonly setTranscodeMaxBitrate: (mbps: number) => void;
  readonly setTranscodeResolution?: (height: number) => void;
  readonly saveTranscodeResolution?: (height: number) => void;
  readonly setTranscodeSplitBitrate?: (on: boolean) => void;
  readonly copyInfo: (facts: Facts) => void;
  readonly cycleAB?: () => void;
  readonly openUrl?: () => void;
  readonly external?: () => void;
  readonly useOriginal?: () => void;
  readonly copyLink?: () => void;
}

export interface PanelKit {
  show(view: string): void;
  close(refocus: boolean): void;
  render(): void;
  popover(): boolean;
}

export interface PanelView {
  readonly label: string | ((s: PanelState) => string);
  readonly render: (s: PanelState, kit: PanelKit) => ComponentChildren;
  /** Where Escape goes. */
  readonly parent?: string;
  /** The `buttons` key shown open while this page is up. */
  readonly button?: string;
}

export interface PictureNames {
  readonly MODES: readonly string[];
  readonly SHORT: Readonly<Record<string, string>>;
  name(mode: string): string;
}

export interface RangeDragApi {
  bind(input: HTMLInputElement): { stop(): void };
  wheelStep(input: HTMLInputElement, onStep: (dir: number) => void): () => void;
}

export interface PanelButtons {
  readonly cog: HTMLElement;
  readonly info: HTMLElement;
  readonly rate?: HTMLElement | null;
  readonly tracks?: HTMLElement | null;
  readonly cmp?: HTMLElement | null;
  readonly stepPrev?: HTMLElement | null;
  readonly stepNext?: HTMLElement | null;
  readonly remoteLive?: HTMLElement | null;
  readonly [name: string]: HTMLElement | null | undefined;
}

export interface PlayerPanelsOptions {
  readonly panel: HTMLElement;
  readonly sheet: HTMLElement;
  readonly bar: HTMLElement;
  readonly buttons: PanelButtons;
  readonly get: () => PanelState;
  readonly act: PanelActions;
  readonly views?: Readonly<Record<string, PanelView>>;
  readonly picture: PictureNames;
  readonly rangeDrag?: RangeDragApi | null;
  readonly signal?: AbortSignal;
  readonly onShow?: () => void;
  readonly onHide?: () => void;
  /** Draws an opener's open state; without it the panels write aria-expanded and the open class themselves. */
  readonly markOpen?: (button: HTMLElement, open: boolean) => void;
}

const PEEK_MS = 1500;
const FADE_MS = 200;
const LABEL: Readonly<Record<PanelPage, string>> = {
  main: 'Player settings', autoplay: 'Autoplay', speed: 'Speed', ab: 'A–B Range', inspect: 'Inspection', picture: 'Picture size',
  transcode: 'Live transcode', subs: 'Subtitles', audio: 'Audio track', quality: 'Quality', info: 'About this video', step: 'Step size',
};
const POPOVERS: Readonly<Record<string, readonly string[]>> = { step: ['stepPrev', 'stepNext'], speed: ['rate'], subs: ['tracks'] };
const SELECT_ON_OPEN = new Set(['subs', 'audio', 'quality', 'step', 'autoplay']);
const TRANSCODE_RATES = [0, 2, 5, 10, 20, 40];
const OWN_BUTTONS = new Set(['cog', 'info', 'rate', 'tracks', 'stepPrev', 'stepNext', 'remoteLive']);

interface RadioChoice {
  readonly label: string;
  readonly sub?: string;
  readonly checked: boolean;
  readonly pick: () => void;
}

export class PlayerPanels {
  static create(options: PlayerPanelsOptions): PlayerPanels {
    return new PlayerPanels(options);
  }

  private readonly panel: HTMLElement;
  private readonly sheet: HTMLElement;
  private readonly bar: HTMLElement;
  private readonly buttons: PanelButtons;
  private readonly env: PlayerPanelsOptions;
  private readonly views: Readonly<Record<string, PanelView>>;
  private readonly kit: PanelKit;
  private page: string | null = null;
  private opener: HTMLElement | null = null;
  private sheetOpener: HTMLElement | null = null;
  private peeking = false;
  private peekTimer = 0;
  private fading = false;
  private follow: (() => void) | null = null;
  private dismissedAtPress = false;
  private disposed = false;
  private liveRate: number | null = null;
  private slider: { readonly input: HTMLInputElement; readonly drag: { stop(): void } | null; readonly unwheel: () => void } | null = null;

  constructor(options: PlayerPanelsOptions) {
    this.env = options;
    this.panel = options.panel;
    this.sheet = options.sheet;
    this.bar = options.bar;
    this.buttons = options.buttons;
    this.views = options.views || {};
    this.kit = {
      show: (v) => this.show(v),
      close: (r) => this.close(r),
      render: () => this.render(),
      popover: () => this.popover(),
    };
    const signal = options.signal;
    const life = { signal };
    if (signal?.aborted) this.disposed = true;
    else signal?.addEventListener('abort', () => this.dispose(), { once: true });
    for (const ev of ['pointerenter', 'pointerdown', 'focusin']) {
      this.panel.addEventListener(ev, () => { if (this.peeking) this.stopPeek(); }, life);
    }
    this.sheet.addEventListener('click', (e) => { e.stopPropagation(); this.closeSheet(true); }, life);
    this.sheet.addEventListener('keydown', (e) => this.onSheetKey(e), life);
    this.panel.addEventListener('click', (e) => e.stopPropagation(), life);
    this.panel.addEventListener('keydown', (e) => this.onPanelKey(e), life);
    window.addEventListener('resize', () => { if (this.page) this.place(); }, life);
    // A press in the picture only dismisses: consumeDismiss() keeps its click from playing / pausing.
    document.addEventListener('pointerdown', (e) => this.onOutsideDown(e), { capture: true, signal });
  }

  view(): string | null {
    return this.page;
  }

  sheetOpen(): boolean {
    return !this.sheet.hidden;
  }

  anyOpen(): boolean {
    return !!this.page || !this.sheet.hidden;
  }

  consumeDismiss(): boolean {
    const d = this.dismissedAtPress;
    this.dismissedAtPress = false;
    return d;
  }

  toggleSheet(): void {
    if (this.sheet.hidden) this.openSheet();
    else this.closeSheet(true);
  }

  closeAll(refocus: boolean): void {
    this.close(refocus);
    this.closeSheet(refocus);
  }

  refresh(): void {
    if (this.page) this.render();
    else this.sync();
  }

  toggle(v: string, from?: HTMLElement | null): void {
    if (this.page === v && this.peeking) {
      this.stopPeek();
      this.show(v, from);
      return;
    }
    if (this.page === v) {
      this.close(true);
      return;
    }
    this.show(v, from);
  }

  show(v: string, from?: HTMLElement | null, focus = true): void {
    if (this.disposed) return;
    const leavingSubs = this.page === 'subs' && (v !== this.page || (from !== undefined && from !== this.opener));
    if (from !== undefined) {
      this.opener = from;
      this.unfollow();
    }
    this.env.onShow?.();
    this.closeSheet(false);
    this.page = v;
    this.panel.hidden = false;
    showTopLayer(this.panel);
    this.render();
    if (leavingSubs) this.env.onHide?.();
    const selected = SELECT_ON_OPEN.has(v)
      ? this.panel.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')
      : v === 'speed' && this.popover() ? this.panel.querySelector<HTMLElement>('#speedSlider') : null;
    const first = selected || this.panel.querySelector<HTMLElement>('[data-nav]');
    if (first && focus) first.focus();
  }

  peek(v: string, from?: HTMLElement | null): void {
    if (this.disposed) return;
    if (this.page === v && !this.peeking) return;
    if (this.page !== v) this.show(v, from, false);
    this.stopPeek();
    this.peeking = true;
    this.peekTimer = window.setTimeout(() => {
      this.setFading(true);
      this.peekTimer = window.setTimeout(() => {
        const was = this.peeking;
        this.stopPeek();
        if (was) this.close(false);
      }, FADE_MS);
    }, PEEK_MS);
  }

  close(refocus: boolean): void {
    if (!this.page) return;
    this.stopPeek();
    const back = this.opener;
    this.page = null;
    this.slider?.drag?.stop();
    this.unfollow();
    hideTopLayer(this.panel);
    this.panel.hidden = true;
    render(null, this.panel);
    this.sync();
    this.env.onHide?.();
    if (refocus && back) back.focus();
  }

  render(): void {
    if (!this.page) return;
    this.slider?.drag?.stop();
    this.liveRate = null;
    const active = document.activeElement as HTMLElement | null;
    const fi = active ? [...this.panel.querySelectorAll('[data-nav]')].indexOf(active) : -1;
    this.draw();
    const after = [...this.panel.querySelectorAll<HTMLElement>('[data-nav]')];
    if (fi >= 0 && active && !after.includes(active) && after.length) after[Math.min(fi, after.length - 1)].focus();
    this.place();
    this.sync();
  }

  openSheet(from: Element | null = this.page ? this.opener : document.activeElement): void {
    if (this.disposed) return;
    this.env.onShow?.();
    this.close(false);
    this.sheetOpener = from instanceof HTMLElement && from !== document.body ? from : this.buttons.cog;
    render(null, this.sheet);
    render(this.sheetBody(), this.sheet);
    this.sheet.hidden = false;
    this.sync();
    this.sheet.querySelector<HTMLElement>('button.x')?.focus();
  }

  closeSheet(refocus: boolean): void {
    if (this.sheet.hidden) return;
    this.sheet.hidden = true;
    render(null, this.sheet);
    this.sync();
    if (refocus) (this.sheetOpener?.isConnected ? this.sheetOpener : this.buttons.cog).focus();
    this.sheetOpener = null;
  }

  private dispose(): void {
    if (this.disposed) return;
    this.close(false);
    this.closeSheet(false);
    this.disposed = true;
    this.stopPeek();
    this.unfollow();
    this.slider?.unwheel();
    this.slider = null;
  }

  private popover(): boolean {
    const opener = this.opener;
    return !!opener && !!this.page && (POPOVERS[this.page] || []).some((k) => this.buttons[k] === opener);
  }

  private draw(): void {
    const page = this.page;
    if (!page) return;
    const s = this.env.get();
    const custom = this.views[page];
    this.panel.className = `panel ${page}${this.popover() ? ' popover' : ''}${this.fading ? ' fading' : ''}`;
    const label = custom
      ? typeof custom.label === 'function' ? custom.label(s) : custom.label
      : page === 'info' && s.infoTabs ? 'About these videos' : LABEL[page as PanelPage];
    this.panel.setAttribute('aria-label', label);
    render(<PanelPageRoot key={page}>{custom ? custom.render(s, this.kit) : this.builtIn(page, s)}</PanelPageRoot>, this.panel);
  }

  private builtIn(page: string, s: PanelState): ComponentChildren {
    switch (page) {
      case 'main': return this.mainPage(s);
      case 'autoplay': return this.autoplayPage(s);
      case 'speed': return this.speedPage(s);
      case 'ab': return this.abPage(s);
      case 'inspect': return this.inspectPage(s);
      case 'picture': return this.picturePage(s);
      case 'transcode': return this.transcodePage(s);
      case 'subs': return null;
      case 'audio': return this.audioPage(s);
      case 'quality': return this.qualityPage(s);
      case 'step': return this.stepPage(s);
      default: return this.infoPage(s);
    }
  }

  private place(): void {
    const r = this.bar.getBoundingClientRect();
    const panel = this.panel;
    panel.style.bottom = `${Math.max(8, window.innerHeight - r.top + 8)}px`;
    panel.style.maxHeight = `${Math.max(120, r.top - 16)}px`;
    const opener = this.opener;
    if (this.popover() && opener) {
      const o = opener.getBoundingClientRect();
      const w = panel.offsetWidth;
      panel.style.left = `${Math.round(Math.max(8, Math.min(window.innerWidth - w - 8, o.left + o.width / 2 - w / 2)))}px`;
      panel.style.right = 'auto';
      // axis 'x': the bar's bottom edge keeps the vertical position.
      if (!this.follow) this.follow = positionAnchored(opener, panel, { placement: 'top', padding: 8, axis: 'x' });
    } else {
      this.unfollow();
      panel.style.left = '';
      panel.style.right = '';
    }
  }

  private unfollow(): void {
    this.follow?.();
    this.follow = null;
  }

  private sync(): void {
    const b = this.buttons;
    const view = this.page;
    const opener = this.opener;
    const mark = this.env.markOpen;
    const set = (el: HTMLElement | null | undefined, on: boolean) => {
      if (!el) return;
      if (mark) { mark(el, on); return; }
      el.setAttribute('aria-expanded', String(on));
      el.classList.toggle('open', on);
    };
    const own = view && this.views[view] ? this.views[view].button : null;
    set(b.cog, view === 'main' || view === 'autoplay' || view === 'audio' || view === 'quality' || view === 'ab' || view === 'inspect'
      || view === 'picture' || (view === 'transcode' && opener !== b.remoteLive) || (view === 'subs' && opener !== b.tracks)
      || (view === 'speed' && opener !== b.rate));
    for (const [k, el] of Object.entries(b)) if (!OWN_BUTTONS.has(k)) set(el, !!own && own === k);
    set(b.remoteLive, view === 'transcode' && opener === b.remoteLive);
    set(b.stepPrev, view === 'step' && opener === b.stepPrev);
    set(b.stepNext, view === 'step' && opener === b.stepNext);
    set(b.info, view === 'info');
    set(b.rate, view === 'speed' && opener === b.rate);
    set(b.tracks, view === 'subs' && opener === b.tracks);
  }

  private stopPeek(): void {
    this.peeking = false;
    if (this.peekTimer) window.clearTimeout(this.peekTimer);
    this.peekTimer = 0;
    if (this.fading) this.setFading(false);
  }

  private setFading(on: boolean): void {
    this.fading = on;
    this.panel.className = this.panel.className.replace(/ fading/g, '') + (on ? ' fading' : '');
  }

  private onOutsideDown(e: Event): void {
    this.dismissedAtPress = false;
    if (!this.page) return;
    const t = e.target as Node | null;
    if (!t || this.panel.contains(t)) return;
    if (Object.values(this.buttons).some((b) => b && b.contains(t))) return;
    this.dismissedAtPress = !this.bar.contains(t);
    this.close(false);
  }

  private onSheetKey(e: KeyboardEvent): void {
    e.stopPropagation();
    if (e.key === 'Escape' || e.key === '?') {
      e.preventDefault();
      this.closeSheet(true);
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      this.sheet.querySelector<HTMLElement>('button')?.focus();
    }
  }

  private onPanelKey(e: KeyboardEvent): void {
    const nav = [...this.panel.querySelectorAll<HTMLElement>('[data-nav]')];
    const active = document.activeElement as HTMLInputElement | null;
    const i = nav.indexOf(active as HTMLElement);
    const onSlider = !!active && active.type === 'range';
    let handled = true;
    switch (e.key) {
      case 'ArrowDown': if (onSlider) { handled = false; break; } nav[(i + 1) % nav.length].focus(); break;
      case 'ArrowUp': if (onSlider) { handled = false; break; } nav[(i - 1 + nav.length) % nav.length].focus(); break;
      case 'Home': if (onSlider) { handled = false; break; } nav[0].focus(); break;
      case 'End': if (onSlider) { handled = false; break; } nav[nav.length - 1].focus(); break;
      case 'Escape': {
        const parent = this.page && this.views[this.page] ? this.views[this.page].parent : null;
        if (parent) this.show(parent);
        else if (this.page !== 'main' && this.opener === this.buttons.cog) this.show('main');
        else this.close(true);
        break;
      }
      default: handled = false;
    }
    if (handled) e.preventDefault();
    // Enter / Space click the focused button and the slider keeps its keys; other keys (letters, ?) reach the player.
    if (handled || e.key === 'Enter' || e.key === ' ' || (onSlider && /^Arrow|^Home$|^End$|^Page/.test(e.key))) e.stopPropagation();
  }

  private readonly sliderRef = (input: HTMLInputElement | null): void => {
    if (this.slider && this.slider.input !== input) {
      this.slider.unwheel();
      this.slider = null;
    }
    const api = this.env.rangeDrag;
    if (!input || this.slider || !api) return;
    this.slider = {
      input,
      drag: api.bind(input),
      unwheel: api.wheelStep(input, (dir) => { this.env.act.stepRate(dir); this.render(); }),
    };
  };

  private onSlider(input: HTMLInputElement): void {
    const rate = clampRate(Number(input.value));
    this.env.act.setRate(rate);
    this.liveRate = rate;
    this.draw();
  }

  private head(title: string, to = 'main'): VNode {
    return <PanelBackHead title={title} onBack={() => this.show(to)} />;
  }

  private radios(name: string, list: readonly RadioChoice[]): VNode {
    return (
      <RadioGroup
        name={name}
        items={list.map((it, i) => ({ key: String(i), label: it.label, detail: it.sub, checked: !!it.checked }))}
        onPick={(k) => { list[Number(k)].pick(); this.render(); }}
      />
    );
  }

  private inspectTools(s: PanelState): PanelTool[] {
    return (s.tools || []).filter((t) => t.group === 'inspect');
  }

  private mainPage(s: PanelState): VNode {
    const act = this.env.act;
    const pic = this.env.picture;
    const insp = this.inspectTools(s);
    const tc = s.transcode;
    const transcodeValue = (() => {
      if (!tc) return '';
      const tm = tc.mode || 'auto';
      const res = tc.active && (tc.resolution || 0) > 0 ? ` · ${tc.resolution}p` : '';
      const mbps = tc.maxBitrateMbps > 0 ? ` · ${tc.maxBitrateMbps} Mb/s` : '';
      return `${tm === 'auto' ? 'Auto' : tm === 'always' ? 'Always' : 'Off'}${res}${mbps}`;
    })();
    return (
      <>
        <PanelHeading>Playback</PanelHeading>
        {s.autoplay ? (
          <PanelRow cls="row" label="Autoplay" onClick={() => this.show('autoplay')} icon="loop" value={s.autoplay.label} chev
            ariaLabel={`Autoplay, ${s.autoplay.label}`} />
        ) : (
          <SwitchRow label="Repeat video" on={!!s.loop} onToggle={() => { act.loop(); this.render(); }} icon="loop" />
        )}
        <PanelRow cls="row" label="Speed" onClick={() => this.show('speed')} icon="speed" value={speedText(s.rate)} chev />
        {s.compare ? (
          <PanelRow cls="row" label="Sound" onClick={() => this.show('cmp', this.buttons.cmp)} icon="audio" value={s.compare.soundLabel} chev />
        ) : (
          <>
            <PanelRow cls="row" label="Subtitles" onClick={() => this.show('subs')} icon="subs" value={s.subsLabel} chev />
            <PanelRow cls="row" label="Audio track" onClick={() => this.show('audio')} icon="audio" value={s.audioLabel} chev />
            {s.quality ? (
              <PanelRow cls="row" label="Quality" onClick={() => this.show('quality')} icon="quality" value={qualityLabel(s.quality)} chev />
            ) : null}
          </>
        )}
        {s.picture ? (
          <PanelRow cls="row" label="Picture size" onClick={() => this.show('picture')} icon="picture" chev
            value={`${pic.name(s.picture.mode)}${s.picture.pct !== null ? ` · ${s.picture.pct}%` : ''}`}
            ariaLabel={`Picture size, ${pic.name(s.picture.mode)}`} />
        ) : null}
        {tc ? (
          <PanelRow cls="row" label="Live transcode" onClick={() => this.show('transcode')} icon="quality" value={transcodeValue} chev
            ariaLabel={`Live transcode, ${transcodeValue}`} />
        ) : null}
        {(s.tools || []).filter((t) => !t.group).map((t) => (
          <PanelRow cls="row" label={t.title || t.label} value={t.note} chev={!!t.keepOpen} ariaLabel={t.ariaLabel}
            attrs={{ 'data-tool': t.label }} onClick={() => { if (!t.keepOpen) this.close(false); t.run(); }} />
        ))}
        <PanelRow cls="row" label={s.compare ? 'Copy view' : 'Copy frame'} icon="camera" kbd="Ctrl+C"
          onClick={() => { this.close(false); act.copyFrame(); }} />
        <PanelSep />
        <PanelHeading>Tools</PanelHeading>
        {act.cycleAB ? (
          <PanelRow cls="row" label="A–B Range" lead={<span class="abicon" aria-hidden="true">A-B</span>} value={s.abLabel} chev
            ariaLabel={`A–B Range, ${s.abLabel}`} onClick={() => this.show('ab')} />
        ) : null}
        {insp.length ? (
          <PanelRow cls="row" label="Inspection" icon="inspect" value={insp.map((t) => t.key).join(' ')} chev
            ariaLabel={`Inspection: ${insp.map((t) => { const n = t.title || t.label; return n.charAt(0).toLowerCase() + n.slice(1); }).join(', ')}`}
            onClick={() => this.show('inspect')} />
        ) : null}
        <PanelSep />
        {act.openUrl ? (
          <PanelRow cls="row" label="Open video URL…" icon="globe" onClick={() => { this.close(false); act.openUrl?.(); }} />
        ) : null}
        {s.canExternal && act.external ? (
          <PanelRow cls="row" label="Open in system player" icon="external" onClick={() => { this.close(false); act.external?.(); }} />
        ) : null}
        <PanelRow cls="row" label="Keyboard shortcuts" icon="keys" kbd="?" attrs={{ 'aria-haspopup': 'dialog' }}
          onClick={() => this.openSheet(this.buttons.cog)} />
        <PanelRow cls="row" label="Extension settings" icon="gear" ariaLabel="Extension settings (opens VS Code Settings)"
          onClick={() => { this.close(false); act.extSettings(); }}>
          <Icon name="external" />
        </PanelRow>
      </>
    );
  }

  private abPage(s: PanelState): VNode {
    const items = (s.ab && s.ab.items) || [];
    return (
      <>
        {this.head('A–B Range')}
        <PanelRow cls="row" label="Set A / B / clear" lead={<span class="abicon" aria-hidden="true">A-B</span>} value={s.abLabel}
          onClick={() => { this.env.act.cycleAB?.(); this.render(); }} />
        {items.length ? <PanelSep /> : null}
        {items.map((it) => (
          <PanelRow cls="row" label={it.label} ariaLabel={it.ariaLabel} attrs={{ 'data-tool': it.label }}
            onClick={() => { this.close(false); it.run(); }} />
        ))}
        <div class="pnote">Keys <kbd>A</kbd> and <kbd>B</kbd> mark the start and end; the range loops and is what the exports use.</div>
      </>
    );
  }

  private inspectPage(s: PanelState): VNode {
    return (
      <>
        {this.head('Inspection')}
        {this.inspectTools(s).map((t) => (
          <PanelRow cls="row" label={t.title || t.label} kbd={t.key} attrs={{ 'data-tool': t.label }}
            onClick={() => { if (!t.keepOpen) this.close(false); t.run(); }} />
        ))}
      </>
    );
  }

  private speedPage(s: PanelState): VNode {
    const act = this.env.act;
    const rate = this.liveRate ?? s.rate;
    return (
      <>
        {this.popover() ? null : this.head('Speed')}
        <StepperRow name="Speed" showName={false} value={speedText(rate)} onMinus={() => { act.stepRate(-1); this.render(); }}
          onPlus={() => { act.stepRate(1); this.render(); }} downLabel={`Slower by ${SPEED_STEP}`} upLabel={`Faster by ${SPEED_STEP}`} />
        <div class="slider">
          <input class="range" type="range" min={String(SPEED_MIN)} max={String(SPEED_MAX)} step={String(SPEED_STEP)} value={String(rate)}
            id="speedSlider" aria-label="Speed" aria-valuetext={speedText(rate)} data-nav="1" ref={this.sliderRef}
            onInput={(e) => this.onSlider(e.currentTarget)} />
        </div>
        <div class="jbox">
          <div class="jopts one-row" role="group" aria-label="Preset speeds">
            {PANEL_SPEEDS.map((v) => (
              <PanelRow cls="chip" label={speedText(v)} onClick={() => act.pickRate(v)}
                attrs={{ 'aria-pressed': String(Math.abs(v - rate) < 1e-6), 'aria-label': `Speed ${speedText(v)}` }} />
            ))}
          </div>
        </div>
      </>
    );
  }

  private picturePage(s: PanelState): VNode {
    const act = this.env.act;
    const pic = this.env.picture;
    const pc = s.picture || { mode: 'fit', pct: null };
    return (
      <>
        {this.head('Picture size')}
        {this.radios('Picture size', pic.MODES.map((m) => ({ label: pic.name(m), sub: pic.SHORT[m], checked: pc.mode === m, pick: () => act.setPicture(m) })))}
        <PanelSep />
        <StepperRow name="Zoom" value={pc.pct === null ? '—' : `${pc.pct}%`} downLabel="Zoom out" upLabel="Zoom in"
          onMinus={() => { act.zoomPicture(-1); this.render(); }} onPlus={() => { act.zoomPicture(1); this.render(); }}>
          <PanelRow cls="chip" label="Reset" ariaLabel="Reset zoom" onClick={() => { act.resetPicture(); this.render(); }} />
        </StepperRow>
        <div class="pnote">
          <kbd>Z</kbd> cycles the sizes (zoomed in: back to Fit). Ctrl+wheel zooms, drag moves the picture
          {s.compare ? '. All videos follow together.' : '.'}
        </div>
      </>
    );
  }

  private autoplayPage(s: PanelState): VNode {
    const act = this.env.act;
    const a = s.autoplay || { mode: 'off', next: false, onOpen: undefined };
    const modes: Array<[string, string, string]> = [['off', 'Off', 'Stop on the last frame'],
      ...(a.next ? [['next', 'Play next in folder', 'Then stop at the last video'] as [string, string, string]] : []), ['loop', 'Loop', 'Start over']];
    const onOpen = s.autoplay?.onOpen !== false;
    return (
      <>
        {this.head('Autoplay')}
        <SwitchRow label="Play when opened" on={onOpen} onToggle={() => act.setPlayOnOpen(!onOpen)} />
        <div class="pnote">At the end</div>
        {this.radios('At the end', modes.map(([m, label, sub]) => ({ label, sub, checked: a.mode === m, pick: () => act.setAutoplay(m) })))}
        <div class="pnote"><kbd>R</kbd> turns Loop on and off. An A–B range always repeats.</div>
      </>
    );
  }

  private stepPage(s: PanelState): VNode {
    const cur = s.stepSize ?? 'frame';
    const sizes = STEP_SIZES.includes(cur) ? STEP_SIZES : [...STEP_SIZES, cur];
    return this.radios('Step size', sizes.map((v) => ({
      label: stepName(v), checked: v === cur, pick: () => { this.env.act.stepSize(v); this.close(true); },
    })));
  }

  private audioPage(s: PanelState): VNode {
    const a = s.tracks.audio;
    return (
      <>
        {this.head('Audio track')}
        {a.length
          ? this.radios('Audio track', a.map((x) => ({ label: x.main, sub: x.sub, checked: !!x.checked, pick: () => this.env.act.selectAudio?.(x.id) })))
          : <div class="ptext">{s.hasSound ? 'This file has one sound track.' : 'This file has no sound.'}</div>}
      </>
    );
  }

  private qualityPage(s: PanelState): VNode {
    const q = s.quality;
    return (
      <>
        {this.head('Quality')}
        {q ? (
          <>
            {this.radios('Quality', qualityRows(q).map((x) => ({
              label: x.label, sub: x.sub, checked: x.checked,
              pick: () => { if (!x.checked) { this.close(false); this.env.act.setQuality(x.id); } },
            })))}
            <div class="pnote">Auto picks the smallest picture that fills the player at the measured download rate, once when the stream opens.</div>
          </>
        ) : <div class="ptext">This video has one quality.</div>}
      </>
    );
  }

  private transcodePage(s: PanelState): VNode {
    const act = this.env.act;
    const tc: PanelTranscode = s.transcode || { mode: 'auto', maxBitrateMbps: 0, active: false };
    const cur = Number(tc.resolution) || 0;
    const saved = Number(tc.defaultResolution) || 0;
    const name = cur ? `${cur}p` : 'Auto';
    const rates = tc.maxBitrateMbps > 0 && !TRANSCODE_RATES.includes(tc.maxBitrateMbps)
      ? [...TRANSCODE_RATES, tc.maxBitrateMbps].sort((a, b) => a - b) : TRANSCODE_RATES;
    const split = !!tc.splitBitrate;
    return (
      <>
        {this.head('Live transcode')}
        <div class="pnote">Default for all videos on this machine. Switching can reload the current tab.</div>
        {this.radios('Live transcode mode', [
          { label: 'Auto', sub: 'Switch automatically', checked: tc.mode === 'auto', pick: () => act.setTranscode('auto') },
          { label: 'Always', sub: 'Start transcoded', checked: tc.mode === 'always', pick: () => act.setTranscode('always') },
          { label: 'Off', sub: 'Never transcode', checked: tc.mode === 'off', pick: () => act.setTranscode('off') },
        ])}
        <PanelSep />
        {tc.active && act.setTranscodeResolution ? (
          <>
            <div class="jbox">
              <div class="jtitle" aria-hidden="true">Resolution (this video)</div>
              <div class="jopts" role="radiogroup" aria-label="Resolution for this video">
                {resolutionChoices(Number(tc.sourceHeight) || 0, cur).map((o) => (
                  <PanelRow cls="chip" label={o.label} attrs={{ role: 'radio', 'aria-checked': String(cur === o.h) }}
                    onClick={() => { act.setTranscodeResolution?.(o.h); this.render(); }} />
                ))}
              </div>
            </div>
            {cur !== saved && act.saveTranscodeResolution ? (
              <div class="jbox">
                <div class="ibtns">
                  <PanelRow cls="secondary vpe-btn" label={`Save ${name} as default`}
                    ariaLabel={`Save ${name} as the default Live transcode resolution for new videos`}
                    onClick={() => { act.saveTranscodeResolution?.(cur); this.render(); }} />
                </div>
              </div>
            ) : null}
            <PanelSep />
          </>
        ) : null}
        <div class="jbox">
          <div class="jtitle" aria-hidden="true">Max bitrate (best quality up to cap)</div>
          <div class="jopts" role="radiogroup" aria-label="Max bitrate">
            {rates.map((r) => (
              <PanelRow cls="chip" label={r === 0 ? 'Auto' : `${r} Mb/s`}
                attrs={{ role: 'radio', 'aria-checked': String(Number(tc.maxBitrateMbps || 0) === r) }}
                onClick={() => { act.setTranscodeMaxBitrate(r); this.render(); }} />
            ))}
          </div>
        </div>
        {act.setTranscodeSplitBitrate ? (
          <SwitchRow label="Split bitrate" on={split} onToggle={() => act.setTranscodeSplitBitrate?.(!split)} />
        ) : null}
        <div class="pnote">
          {'Copy Frame, Save Frame, Pixel Inspector and Scopes automatically fetch full-resolution source frames when available. '
            + 'The inspector and scopes fetch them while paused. 100% live zoom uses the playback picture.'}
        </div>
      </>
    );
  }

  private infoPage(s: PanelState): VNode {
    const act = this.env.act;
    const d = s.facts;
    const tabs = s.infoTabs;
    return (
      <>
        {tabs ? (
          <div class="seg" role="tablist">
            {tabs.keys.map((k, i) => (
              <PanelRow label={k} onClick={() => { tabs.pick(i); this.render(); }}
                attrs={{ role: 'tab', 'aria-selected': String(i === tabs.sel), 'aria-pressed': String(i === tabs.sel), 'aria-label': `About ${k}` }} />
            ))}
          </div>
        ) : null}
        <div class="itop">
          <div class="iname">{d.title}</div>
          <div class="isub">{d.sub}</div>
        </div>
        <dl class="igrid">
          {d.rows.map(([k, v]) => (
            <>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </>
          ))}
        </dl>
        <div class="ibtns">
          <PanelRow cls="secondary vpe-btn" label="Copy details" onClick={() => act.copyInfo(d)} />
          {s.canUseOriginal && act.useOriginal ? (
            <PanelRow cls="secondary vpe-btn" label="Use original video" onClick={() => { this.close(false); act.useOriginal?.(); }} />
          ) : null}
          {act.copyLink ? (
            <PanelRow cls="secondary vpe-btn" label="Copy link to this frame" attrs={{ 'aria-keyshortcuts': 'Shift+C' }}
              onClick={() => { this.close(false); act.copyLink?.(); }} />
          ) : null}
        </div>
      </>
    );
  }

  private sheetBody(): VNode {
    return (
      <div class="sheet" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onClick={(e) => e.stopPropagation()}>
        <div class="stop">
          <span class="stitle">Keyboard shortcuts</span>
          <span class="shint">Press <kbd>?</kbd> any time</span>
          <PanelRow cls="x" label={null} icon="dismiss" ariaLabel="Close" onClick={() => this.closeSheet(true)} />
        </div>
        <div class="sgrid">
          {keyGroups(this.env.get()).map((g) => (
            <div class="sgroup" role="group" aria-label={g.title}>
              <div class="phead" aria-hidden="true">{g.title}</div>
              {g.rows.map(([what, k1, k2]) => (
                <div class="srow">
                  <span class="grow">{what}</span>
                  <kbd>{k1}</kbd>
                  {k2 ? <kbd>{k2}</kbd> : null}
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    );
  }
}

/** Keyed by page: a new page gets new elements; a redraw of the same page keeps them, so the speed slider keeps its pointer. */
function PanelPageRoot({ children }: { children?: ComponentChildren }) {
  return <>{children}</>;
}
