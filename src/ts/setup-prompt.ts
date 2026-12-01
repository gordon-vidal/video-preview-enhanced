import type { Disposable } from './disposable';
import type { HostContext } from './host-context';

export const LOCAL_KEY = 'videoPreviewEnhanced.onboarding';
export const REMOTE_KEY = 'videoPreviewEnhanced.remoteFfmpegOffer';
export const HINT_KEY = 'videoPreviewEnhanced.setupHint';
export const SET_UP = 'Set up ffmpeg';
export const NEVER = "Don't Show Again";
/** VS Code hides a toast into the notification centre after 10-20 s of focused window and never says so. */
export const STALE_MS = 60_000;
const MAX_REMOTE_HOSTS = 20;

export type LocalChoice = 'ffmpeg' | 'builtin' | 'dismissed' | 'had-ffmpeg';
export type PromptResult = 'skipped' | 'found' | 'closed' | 'never' | 'setUp' | 'alreadySetUp';

export interface WindowFocus {
  readonly focused: boolean;
  onDidChangeFocus(listener: (focused: boolean) => void): Disposable;
}

export interface NotificationPort extends WindowFocus {
  /** Settles with the chosen action, or undefined when closed with ×. */
  show(text: string, actions: readonly string[]): PromiseLike<string | undefined>;
}

export interface AnswerStore {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

export interface PromptSettings {
  readonly trusted: boolean;
  readonly decoder: string;
  readonly transcode: string;
}

export interface ToolsLookup {
  /** Also waits for background lookups (the login shell). */
  settled(): Promise<unknown>;
  tools(): Promise<unknown>;
}

export interface SetupPromptDeps {
  readonly port: NotificationPort;
  readonly store: AnswerStore;
  readonly lookup: ToolsLookup;
  host(): HostContext;
  settings(): PromptSettings;
  othersPending(): boolean;
  downloadMB(host: HostContext): number | null;
  setUp(): Promise<unknown>;
  log(line: string): void;
  readonly now?: () => number;
}

interface VsCodeWindow {
  showInformationMessage(text: string, ...items: string[]): PromiseLike<string | undefined>;
  readonly state?: { readonly focused: boolean };
  onDidChangeWindowState?(listener: (state: { readonly focused: boolean }) => unknown): Disposable;
}

export class VsCodeNotificationPort implements NotificationPort {
  constructor(private readonly window: VsCodeWindow) {}

  show(text: string, actions: readonly string[]): PromiseLike<string | undefined> {
    return this.window.showInformationMessage(text, ...actions);
  }

  get focused(): boolean {
    return this.window.state?.focused ?? true;
  }

  onDidChangeFocus(listener: (focused: boolean) => void): Disposable {
    if (!this.window.onDidChangeWindowState) return { dispose: () => {} };
    return this.window.onDidChangeWindowState((state) => listener(state.focused));
  }
}

export class FocusClock implements Disposable {
  private total = 0;
  private since: number | undefined;
  private readonly subscription: Disposable;

  constructor(focus: WindowFocus, private readonly now: () => number) {
    this.since = focus.focused ? now() : undefined;
    this.subscription = focus.onDidChangeFocus((focused) => {
      if (focused && this.since === undefined) this.since = this.now();
      else if (!focused && this.since !== undefined) {
        this.total += this.now() - this.since;
        this.since = undefined;
      }
    });
  }

  elapsed(): number {
    return this.total + (this.since === undefined ? 0 : this.now() - this.since);
  }

  dispose(): void {
    this.subscription.dispose();
  }
}

export function promptText(host: HostContext, mb: number | null): string {
  if (host.kind === 'remote') {
    const name = host.label;
    const how = mb ? `an optional download for ${name} (about ${mb} MB) or one already there`
      : `install it on ${name} or use one already there`;
    return `No ffmpeg found on ${name}. With it, Live transcode streams 4K, HDR, HEVC, AV1 and ProRes to this window as `
      + `light H.264, using the GPU there when available. Set up ffmpeg: ${how}. Don't Show Again: for ${name}.`;
  }
  const wsl = host.kind === 'wsl';
  const how = mb ? `an optional download (about ${mb} MB) or one you have` : 'one you have';
  return `No ffmpeg found ${wsl ? 'in WSL' : 'on this computer'}. With it, 4K, HDR, HEVC, AV1 and ProRes play smoothly, `
    + `using your GPU when available. Set up ffmpeg: ${how}. Don't Show Again: for this computer${wsl ? ', WSL included' : ''}.`;
}

const record = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' ? value as Record<string, unknown> : {});

export class SetupPrompt implements Disposable {
  private current: { shownAt: number } | null = null;
  private shownCount = 0;
  private decisionCount = 0;
  private disposed = false;
  private readonly clock: FocusClock;

  constructor(private readonly deps: SetupPromptDeps) {
    this.clock = new FocusClock(deps.port, deps.now ?? Date.now);
  }

  get pending(): boolean {
    return !!this.current && this.clock.elapsed() - this.current.shownAt < STALE_MS;
  }

  get shown(): number {
    return this.shownCount;
  }

  get decisions(): number {
    return this.decisionCount;
  }

  async ask(subject = ''): Promise<PromptResult> {
    const host = this.deps.host();
    if (this.disposed || !this.eligible(host) || this.pending || this.deps.othersPending()) {
      this.decisionCount++;
      return 'skipped';
    }
    const mine = { shownAt: Infinity };
    this.current = mine;
    let decided = false;
    try {
      if (await this.deps.lookup.settled()) {
        if (host.kind !== 'remote' && this.deps.store.get(LOCAL_KEY) === undefined) await this.storeLocal('had-ffmpeg');
        return 'found';
      }
      if (this.disposed || this.declined(host)) return 'skipped';
      this.shownCount++;
      this.decisionCount++;
      decided = true;
      this.deps.log(`${subject ? `[${subject}] ` : ''}ffmpeg prompt: no ffmpeg found on ${host.label}, asking to set it up`);
      mine.shownAt = this.clock.elapsed();
      const answer = await this.deps.port.show(promptText(host, this.deps.downloadMB(host)), [SET_UP, NEVER]);
      if (this.disposed) return 'skipped';
      await this.storeAnswer(host, answer);
      this.deps.log(`ffmpeg prompt: ${answer === SET_UP ? 'set up' : answer === NEVER ? "don't show again" : 'closed'}`);
      if (answer !== SET_UP) return answer === NEVER ? 'never' : 'closed';
      if (await this.deps.lookup.tools()) {
        this.deps.log('ffmpeg prompt: ffmpeg is set up already');
        return 'alreadySetUp';
      }
      if (this.current === mine) this.current = null;
      await this.deps.setUp();
      return 'setUp';
    } finally {
      if (!decided) this.decisionCount++;
      if (this.current === mine) this.current = null;
    }
  }

  /** The same as "Don't Show Again" for this host (Skip on the setup guide's ffmpeg step). */
  declineHere(): Promise<void> {
    return this.storeAnswer(this.deps.host(), NEVER);
  }

  resetSession(): void {
    this.shownCount = 0;
    this.decisionCount = 0;
  }

  dispose(): void {
    this.disposed = true;
    this.current = null;
    this.clock.dispose();
  }

  private eligible(host: HostContext): boolean {
    const s = this.deps.settings();
    if (!s.trusted || s.decoder === 'builtin') return false;
    if (host.kind === 'remote' && s.transcode === 'off') return false;
    return !this.declined(host);
  }

  private declined(host: HostContext): boolean {
    if (host.kind === 'remote') return record(record(this.deps.store.get(REMOTE_KEY))[host.hostKey])['never'] === true;
    return record(this.deps.store.get(LOCAL_KEY))['choice'] === 'builtin' || record(this.deps.store.get(HINT_KEY))['never'] === true;
  }

  private async storeAnswer(host: HostContext, answer: string | undefined): Promise<void> {
    if (host.kind !== 'remote') {
      await this.storeLocal(answer === SET_UP ? 'ffmpeg' : answer === NEVER ? 'builtin' : 'dismissed');
      return;
    }
    if (answer !== SET_UP && answer !== NEVER) return;
    const next: Record<string, unknown> = { ...record(this.deps.store.get(REMOTE_KEY)) };
    next[host.hostKey] = { at: this.now(), answer: answer === SET_UP ? 'setup' : 'never', never: answer === NEVER };
    const rank = (key: string): [number, number] => {
      const r = record(next[key]);
      return [r['never'] === true ? 1 : 0, typeof r['at'] === 'number' ? r['at'] : 0];
    };
    const keys = Object.keys(next).sort((a, b) => {
      const [na, ta] = rank(a);
      const [nb, tb] = rank(b);
      return nb - na || tb - ta;
    });
    for (const key of keys.slice(MAX_REMOTE_HOSTS)) delete next[key];
    await this.deps.store.update(REMOTE_KEY, next);
  }

  /** Any record here keeps the setup guide from opening by itself (src/walkthrough.js shouldOpenGuide). */
  private storeLocal(choice: LocalChoice): PromiseLike<void> {
    return this.deps.store.update(LOCAL_KEY, { at: this.now(), choice });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
