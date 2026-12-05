import type { Disposable } from './disposable';
import type { CheckedTools, LocatorState } from './ffmpeg-locator';
import type { HostContext } from './host-context';

export const LOCAL_KEY = 'videoPreviewEnhanced.onboarding';
export const HOSTS_KEY = 'videoPreviewEnhanced.remoteFfmpegOffer';
export const HINT_KEY = 'videoPreviewEnhanced.setupHint';
export const SET_UP = 'Set up ffmpeg';
export const NEVER = "Don't Show Again";
/** VS Code hides a toast into the notification centre after 10-20 s of focused window and never says so. */
export const STALE_MS = 60_000;
const REPLACED = 'replaced';
const MAX_HOSTS = 20;

export type LocalChoice = 'ffmpeg' | 'builtin' | 'dismissed' | 'had-ffmpeg';
export type PromptAnswer = 'setUp' | 'never' | 'closed';
export type PromptResult = 'skipped' | 'found' | 'alreadySetUp' | typeof REPLACED | PromptAnswer;
export type DecoderSetting = 'auto' | 'builtin' | 'ffmpeg';
export type TranscodeSetting = 'auto' | 'always' | 'off';

export interface NoticeAction<Id extends string> {
  readonly id: Id;
  readonly label: string;
}

export interface RenderedNotice<Id extends string> {
  readonly text: string;
  readonly actions: readonly NoticeAction<Id>[];
}

export interface WindowFocus {
  readonly focused: boolean;
  onDidChangeFocus(listener: (focused: boolean) => void): Disposable;
}

export interface NotificationPort extends WindowFocus {
  /** Settles with the chosen action's id, or undefined when closed with ×. */
  show<Id extends string>(notice: RenderedNotice<Id>): PromiseLike<Id | undefined>;
}

export interface AnswerStore {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

export interface PromptSettings {
  readonly trusted: boolean;
  readonly decoder: DecoderSetting;
  readonly transcode: TranscodeSetting;
}

export interface ToolsLookup {
  readonly state: { readonly kind: LocatorState<CheckedTools>['kind'] };
  refresh(): void;
  /** Also waits for background lookups (the login shell). */
  settled(): Promise<CheckedTools | null>;
  tools(): Promise<CheckedTools | null>;
}

export interface SetupPromptSpecDeps {
  readonly store: AnswerStore;
  readonly lookup: ToolsLookup;
  settings(): PromptSettings;
  downloadMB(host: HostContext): number | null;
  setUp(): Promise<unknown>;
  log(line: string): void;
}

export interface SetupPromptDeps extends SetupPromptSpecDeps {
  readonly port: NotificationPort;
  host(): HostContext;
  othersPending(): boolean;
  readonly now?: () => number;
}

interface VsCodeWindow {
  showInformationMessage(text: string, ...items: string[]): PromiseLike<string | undefined>;
  readonly state?: { readonly focused: boolean };
  onDidChangeWindowState?(listener: (state: { readonly focused: boolean }) => unknown): Disposable;
}

export class VsCodeNotificationPort implements NotificationPort {
  constructor(private readonly window: VsCodeWindow) {}

  show<Id extends string>(notice: RenderedNotice<Id>): PromiseLike<Id | undefined> {
    return this.window.showInformationMessage(notice.text, ...notice.actions.map((a) => a.label))
      .then((label) => notice.actions.find((a) => a.label === label)?.id);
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

export interface NoticeClaim {
  release(): void;
}

export class NoticeSlot implements Disposable {
  private current: { shownAt: number } | null = null;
  private readonly clock: FocusClock;

  constructor(focus: WindowFocus, now: () => number) {
    this.clock = new FocusClock(focus, now);
  }

  get busy(): boolean {
    return !!this.current && this.clock.elapsed() - this.current.shownAt < STALE_MS;
  }

  /** Take it when the notice shows: a claim never released stops counting after STALE_MS of focused window. */
  claim(): NoticeClaim {
    const mine = { shownAt: this.clock.elapsed() };
    this.current = mine;
    return { release: () => { if (this.current === mine) this.current = null; } };
  }

  dispose(): void {
    this.current = null;
    this.clock.dispose();
  }
}

export function promptText(host: HostContext, mb: number | null): string {
  const download = mb ? `optional download (about ${mb} MB) or ` : '';
  if (host.kind === 'remote') {
    return `No ffmpeg found on ${host.label}. With it, Live transcode streams 4K, HDR, `
      + `HEVC, AV1 and ProRes to this window as light H.264. Set up ffmpeg: ${download || 'install it or use '}one already there.`;
  }
  const where = host.kind === 'wsl' ? 'in WSL' : 'on this computer';
  return `No ffmpeg found ${where}. With it, 4K, HDR, HEVC, AV1 and ProRes play smoothly, on your GPU when available. `
    + `Set up ffmpeg: ${download || 'use '}one you have.`;
}

const record = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' ? value as Record<string, unknown> : {});

/** An answer stored under the hostname alone (before the machine id) counts until this machine stores its own. Never
 * copied: entries the map would have to evict. */
const hostAnswer = (answers: Record<string, unknown>, host: HostContext): Record<string, unknown> =>
  record(answers[host.hostKey] ?? answers[host.legacyHostKey]);

const LOGGED: Readonly<Record<PromptAnswer, string>> = { setUp: 'set up', never: "don't show again", closed: 'closed' };

export class SetupPromptSpec {
  constructor(private readonly deps: SetupPromptSpecDeps, private readonly now: () => number) {}

  eligible(host: HostContext): boolean {
    const s = this.deps.settings();
    if (!s.trusted || s.decoder === 'builtin') return false;
    if (host.kind === 'remote' && s.transcode === 'off') return false;
    return !this.declined(host);
  }

  declined(host: HostContext): boolean {
    if (host.kind !== 'local') return hostAnswer(record(this.deps.store.get(HOSTS_KEY)), host)['never'] === true;
    return record(this.deps.store.get(LOCAL_KEY))['choice'] === 'builtin' || record(this.deps.store.get(HINT_KEY))['never'] === true;
  }

  render(host: HostContext): RenderedNotice<Exclude<PromptAnswer, 'closed'>> {
    return {
      text: promptText(host, this.deps.downloadMB(host)),
      actions: [{ id: 'setUp', label: SET_UP }, { id: 'never', label: NEVER }],
    };
  }

  async installed(): Promise<boolean> {
    this.lookAgainIfMissing();
    return !!(await this.deps.lookup.settled());
  }

  async found(host: HostContext): Promise<void> {
    if (host.kind !== 'remote' && this.deps.store.get(LOCAL_KEY) === undefined) await this.storeLocal('had-ffmpeg');
  }

  async record(host: HostContext, answer: PromptAnswer): Promise<void> {
    if (host.kind !== 'remote') await this.recordUser(host.kind === 'local' || answer !== 'never' ? answer : 'closed');
    if (host.kind !== 'local') await this.recordHost(host, answer);
  }

  /** On this computer also its "Don't Show Again"; WSL shares globalState with it, so a decline there goes per host. */
  private async recordUser(answer: PromptAnswer): Promise<void> {
    const stored = this.deps.store.get(LOCAL_KEY);
    if (answer === 'never') await this.storeLocal('builtin');
    else if (record(stored)['choice'] === 'builtin') return;
    else if (answer === 'setUp') await this.storeLocal('ffmpeg');
    else if (stored === undefined) await this.storeLocal('dismissed');
  }

  private async recordHost(host: HostContext, answer: PromptAnswer): Promise<void> {
    if (answer === 'closed') return;
    const next: Record<string, unknown> = { ...record(this.deps.store.get(HOSTS_KEY)) };
    if (answer === 'setUp' && hostAnswer(next, host)['never'] === true) return;
    next[host.hostKey] = { at: this.now(), answer: answer === 'setUp' ? 'setup' : 'never', never: answer === 'never' };
    const rank = (key: string): [number, number] => {
      const r = record(next[key]);
      return [r['never'] === true ? 1 : 0, typeof r['at'] === 'number' ? r['at'] : 0];
    };
    const keys = Object.keys(next).sort((a, b) => {
      const [na, ta] = rank(a);
      const [nb, tb] = rank(b);
      return nb - na || tb - ta;
    });
    for (const key of keys.slice(MAX_HOSTS)) delete next[key];
    await this.deps.store.update(HOSTS_KEY, next);
  }

  /** `proceed()` is asked right before the setup starts; false cancels it. */
  async act(answer: PromptAnswer, proceed: () => boolean): Promise<PromptResult> {
    if (answer !== 'setUp') return answer;
    this.lookAgainIfMissing();
    if (await this.deps.lookup.tools()) {
      this.deps.log('ffmpeg prompt: ffmpeg is set up already');
      return 'alreadySetUp';
    }
    if (!proceed()) return 'skipped';
    await this.deps.setUp();
    return 'setUp';
  }

  private lookAgainIfMissing(): void {
    if (this.deps.lookup.state.kind === 'missing') this.deps.lookup.refresh();
  }

  /** Any record here keeps the setup guide from opening by itself (src/walkthrough.js shouldOpenGuide). */
  private storeLocal(choice: LocalChoice): PromiseLike<void> {
    return this.deps.store.update(LOCAL_KEY, { at: this.now(), choice });
  }
}

export class SetupPrompt implements Disposable {
  private shownCount = 0;
  private decisionCount = 0;
  private disposed = false;
  private looking = false;
  private shows = 0;
  private readonly slot: NoticeSlot;
  private readonly spec: SetupPromptSpec;

  constructor(private readonly deps: SetupPromptDeps) {
    const now = deps.now ?? Date.now;
    this.slot = new NoticeSlot(deps.port, now);
    this.spec = new SetupPromptSpec(deps, now);
  }

  /** For our other popups: this prompt shows, unanswered, for at most STALE_MS of focused window. */
  get pending(): boolean {
    return this.slot.busy;
  }

  get shown(): number {
    return this.shownCount;
  }

  get decisions(): number {
    return this.decisionCount;
  }

  /** Also while an earlier one is unanswered: VS Code closes an identical notification when one is added (its
   * NotificationsModel.addNotification), so one shows, and the earlier one settles undefined, as 'replaced'. */
  async ask(subject = ''): Promise<PromptResult> {
    const host = this.deps.host();
    if (this.disposed || this.looking || !this.spec.eligible(host) || this.deps.othersPending()) {
      return this.decided('skipped');
    }
    this.looking = true;
    let installed: boolean;
    try {
      installed = await this.spec.installed();
    } catch (e) {
      this.decisionCount++;
      throw e;
    } finally {
      this.looking = false;
    }
    if (installed) {
      await this.spec.found(host);
      return this.decided('found');
    }
    if (this.disposed || !this.spec.eligible(host) || this.deps.othersPending()) return this.decided('skipped');
    this.shownCount++;
    this.decisionCount++;
    const tag = subject ? `[${subject}] ` : '';
    this.deps.log(`${tag}ffmpeg prompt: no ffmpeg found on ${host.label}, asking to set it up`);
    const claim = this.slot.claim();
    const showing = ++this.shows;
    try {
      const chosen = await this.deps.port.show(this.spec.render(host));
      if (this.disposed) return 'skipped';
      if (chosen === undefined && showing !== this.shows) {
        this.deps.log(`${tag}ffmpeg prompt: replaced by a newer one`);
        return REPLACED;
      }
      const answer = chosen ?? 'closed';
      claim.release();
      await this.spec.record(host, answer);
      this.deps.log(`ffmpeg prompt: ${LOGGED[answer]}`);
      return await this.spec.act(answer, () => !this.disposed);
    } finally {
      claim.release();
    }
  }

  private decided(result: PromptResult): PromptResult {
    this.decisionCount++;
    return result;
  }

  declinedHere(): boolean {
    return this.spec.declined(this.deps.host());
  }

  declineHere(): Promise<void> {
    return this.spec.record(this.deps.host(), 'never');
  }

  resetSession(): void {
    this.shownCount = 0;
    this.decisionCount = 0;
  }

  dispose(): void {
    this.disposed = true;
    this.slot.dispose();
  }
}
