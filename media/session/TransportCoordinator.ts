import { signal, type ReadonlySignal } from '@preact/signals-core';
import type { ClipId, ClipInfo, Direction, IScheduler, OnEndMode, TimerHandle } from './contracts';
import { fpsOr } from '../playback/frameRate';
import { clampRate, type PreferencesStore } from './PreferencesStore';

export const RATE_PRESETS: readonly number[] = Object.freeze([0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4]);
export const LOADING_DELAY_MS = 150;

export interface ClockSnapshot {
  readonly clockId: ClipId | null;
  readonly playing: boolean;
  readonly frame: number;
  readonly maxFrame: number;
  readonly fps: number;
}

export class TransportCoordinator {
  private readonly playingState = signal(false);
  private readonly frameState = signal(0);
  /** The pictures the newest move stepped; 0 after a seek. */
  lastStep = 0;
  private readonly loadingState = signal<readonly ClipId[]>([]);
  private readonly previewedState = signal<readonly ClipId[]>(Object.freeze([]));
  private readonly waitingSince = new Map<ClipId, number>();
  private loadingTimer: TimerHandle | null = null;

  constructor(
    private readonly clock: ReadonlySignal<ClipInfo | null>,
    private readonly prefs: PreferencesStore,
    private readonly scheduler: IScheduler,
  ) {}

  get playing(): ReadonlySignal<boolean> {
    return this.playingState;
  }
  get frame(): ReadonlySignal<number> {
    return this.frameState;
  }
  get loading(): ReadonlySignal<readonly ClipId[]> {
    return this.loadingState;
  }
  get previewed(): ReadonlySignal<readonly ClipId[]> {
    return this.previewedState;
  }

  maxFrame(): number {
    const c = this.clock.peek();
    return c ? Math.max(0, c.frames - 1) : 0;
  }

  fps(): number {
    return fpsOr(this.clock.peek()?.fps);
  }

  snapshot(): ClockSnapshot {
    const c = this.clock.peek();
    return {
      clockId: c ? c.id : null,
      playing: this.playingState.peek(),
      frame: this.frameState.peek(),
      maxFrame: this.maxFrame(),
      fps: this.fps(),
    };
  }

  play(): boolean {
    if (!this.clock.peek() || this.playingState.peek()) return false;
    if (this.frameState.peek() >= this.maxFrame() && this.maxFrame() > 0) this.frameState.value = 0;
    this.playingState.value = true;
    return true;
  }

  pause(): boolean {
    if (!this.playingState.peek()) return false;
    this.playingState.value = false;
    return true;
  }

  togglePlay(): boolean {
    return this.playingState.peek() ? this.pause() : this.play();
  }

  /** null when nothing changed. */
  seekFrame(frame: number): number | null {
    this.lastStep = 0;
    if (!this.clock.peek() || !Number.isFinite(frame)) return null;
    const f = Math.max(0, Math.min(this.maxFrame(), Math.round(frame)));
    if (f === this.frameState.peek()) return null;
    this.frameState.value = f;
    return f;
  }

  seekTime(seconds: number): number | null {
    return this.seekFrame(seconds * this.fps());
  }

  /** Steps `frames` source pictures (`lastStep`); the frame meanwhile on the nominal slot: the decoder reports its own. */
  step(frames: number): number | null {
    this.pause();
    const d = Math.trunc(frames);
    const to = this.seekFrame(this.frameState.peek() + d);
    if (!d || !this.clock.peek()) return to;
    // The nominal slot stops at the ends, a VFR picture may not: the decoder decides where its pictures end.
    this.lastStep = d;
    return to ?? this.frameState.peek();
  }

  skip(seconds: number): number | null {
    return this.seekFrame(this.frameState.peek() + seconds * this.fps());
  }

  setRate(rate: number): void {
    if (Number.isFinite(rate)) this.prefs.update({ rate: clampRate(rate) });
  }

  stepRatePreset(direction: Direction): void {
    const r = this.prefs.prefs.peek().rate;
    const up = RATE_PRESETS.find((p) => p > r + 1e-6) ?? RATE_PRESETS[RATE_PRESETS.length - 1] ?? r;
    const down = [...RATE_PRESETS].reverse().find((p) => p < r - 1e-6) ?? RATE_PRESETS[0] ?? r;
    this.setRate(direction > 0 ? up : down);
  }

  setVolume(volume: number): void {
    if (!Number.isFinite(volume)) return;
    const v = Math.max(0, Math.min(1, volume));
    this.prefs.update(v > 0 ? { volume: v, muted: false } : { volume: v });
  }

  setMuted(muted: boolean): void {
    this.prefs.update({ muted });
  }

  toggleMute(): void {
    this.setMuted(!this.prefs.prefs.peek().muted);
  }

  setOnEnd(mode: OnEndMode): void {
    this.prefs.update({ onEnd: mode });
  }

  toggleLoop(): void {
    this.setOnEnd(this.prefs.prefs.peek().onEnd === 'loop' ? 'off' : 'loop');
  }

  onClockFrame(frame: number): void {
    if (Number.isFinite(frame)) this.frameState.value = Math.max(0, Math.min(this.maxFrame(), Math.round(frame)));
  }

  resetForClock(autoPlay: boolean): void {
    this.lastStep = 0;
    this.frameState.value = 0;
    this.playingState.value = autoPlay && this.clock.peek() !== null;
  }

  retime(prevFps: number): void {
    this.lastStep = 0;
    const f = Math.round((this.frameState.peek() / (prevFps > 0 ? prevFps : this.fps())) * this.fps());
    this.frameState.value = Math.max(0, Math.min(this.maxFrame(), f));
    this.clampToClock();
  }

  clampToClock(): void {
    if (this.frameState.peek() > this.maxFrame()) this.frameState.value = this.maxFrame();
    if (!this.clock.peek()) this.playingState.value = false;
  }

  setWaiting(clipIds: readonly ClipId[], now = this.scheduler.now(), previewed: readonly ClipId[] = []): void {
    const want = new Set(clipIds);
    for (const id of [...this.waitingSince.keys()]) if (!want.has(id)) this.waitingSince.delete(id);
    for (const id of want) if (!this.waitingSince.has(id)) this.waitingSince.set(id, now);
    this.setPreviewed(previewed.filter((id) => want.has(id)));
    this.refreshLoading(now);
  }

  private setPreviewed(ids: readonly ClipId[]): void {
    const prev = this.previewedState.peek();
    if (prev.length !== ids.length || ids.some((id, i) => prev[i] !== id))
      this.previewedState.value = Object.freeze(ids.slice());
  }

  retainWaiting(present: readonly ClipId[], restart: readonly ClipId[] = []): void {
    let changed = false;
    for (const id of [...this.waitingSince.keys()]) {
      if (!present.includes(id) || restart.includes(id)) {
        this.waitingSince.delete(id);
        changed = true;
      }
    }
    this.setPreviewed(this.previewedState.peek().filter((id) => this.waitingSince.has(id)));
    if (changed || this.loadingState.peek().some((id) => !this.waitingSince.has(id))) this.refreshLoading();
  }

  private refreshLoading(now = this.scheduler.now()): void {
    const shown: ClipId[] = [];
    let nextDue = Infinity;
    for (const [id, since] of this.waitingSince) {
      const due = since + LOADING_DELAY_MS;
      if (due <= now) shown.push(id);
      else nextDue = Math.min(nextDue, due);
    }
    const prev = this.loadingState.peek();
    if (prev.length !== shown.length || shown.some((id, i) => prev[i] !== id))
      this.loadingState.value = Object.freeze(shown);
    if (this.loadingTimer !== null) this.scheduler.clearTimeout(this.loadingTimer);
    this.loadingTimer =
      nextDue === Infinity
        ? null
        : this.scheduler.setTimeout(
            () => {
              this.loadingTimer = null;
              this.refreshLoading();
            },
            Math.max(0, nextDue - this.scheduler.now()),
          );
  }

  dispose(): void {
    if (this.loadingTimer !== null) this.scheduler.clearTimeout(this.loadingTimer);
    this.loadingTimer = null;
    this.waitingSince.clear();
    this.setPreviewed([]);
  }
}
