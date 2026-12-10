import type { CheckedTools, LocatorState } from '../ffmpeg-locator';
import type { HostContext } from '../host-context';
import type { Notice, NoticeAnswer, RenderedNotice } from './coordinator';

export const LOCAL_KEY = 'videoPreviewEnhanced.onboarding';
export const HOSTS_KEY = 'videoPreviewEnhanced.remoteFfmpegOffer';
export const HINT_KEY = 'videoPreviewEnhanced.setupHint';
export const SET_UP = 'Set up ffmpeg';
export const NEVER = "Don't Show Again";
const MAX_HOSTS = 20;

export type LocalChoice = 'ffmpeg' | 'builtin' | 'dismissed' | 'had-ffmpeg';
export type PromptActionId = 'setUp' | 'never';
export type PromptAnswer = NoticeAnswer<PromptActionId>;
export type PromptResult = 'skipped' | 'alreadySetUp' | PromptAnswer;
export type DecoderSetting = 'auto' | 'builtin' | 'ffmpeg';
export type TranscodeSetting = 'auto' | 'always' | 'off';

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

export interface FfmpegPromptDeps {
  readonly store: AnswerStore;
  readonly lookup: ToolsLookup;
  host(): HostContext;
  settings(): PromptSettings;
  downloadMB(host: HostContext): number | null;
  setUp(): Promise<unknown>;
  log(line: string): void;
  readonly now?: () => number;
}

export function promptText(host: HostContext, mb: number | null): string {
  const download = mb ? `optional download (about ${mb} MB) or ` : '';
  if (host.kind === 'remote') {
    return (
      `No ffmpeg found on ${host.label}. With it, Live transcode streams 4K, HDR, ` +
      `HEVC, AV1 and ProRes to this window as light H.264. Set up ffmpeg: ${download || 'install it or use '}one already there.`
    );
  }
  const where = host.kind === 'wsl' ? 'in WSL' : 'on this computer';
  return (
    `No ffmpeg found ${where}. With it, 4K, HDR, HEVC, AV1 and ProRes play smoothly, on your GPU when available. ` +
    `Set up ffmpeg: ${download || 'use '}one you have.`
  );
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/** An answer stored under the hostname alone (before the machine id) counts until this machine stores its own. Never
 * copied: entries the map would have to evict. */
const hostAnswer = (answers: Record<string, unknown>, host: HostContext): Record<string, unknown> =>
  record(answers[host.hostKey] ?? answers[host.legacyHostKey]);

const LOGGED: Readonly<Record<PromptAnswer, string>> = { setUp: 'set up', never: "don't show again", closed: 'closed' };

export class FfmpegPrompt {
  private readonly now: () => number;

  constructor(private readonly deps: FfmpegPromptDeps) {
    this.now = deps.now ?? Date.now;
  }

  request(subject = ''): Notice<PromptActionId> {
    const host = this.deps.host();
    const name = `${subject ? `[${subject}] ` : ''}ffmpeg prompt`;
    let shown = false;
    return {
      name,
      kind: 'ffmpeg',
      key: `ffmpeg@${host.hostKey}`,
      priority: 'setup',
      reask: 'replace',
      eligible: () => this.eligible(host) ?? (!shown && this.declined(host) ? 'declined' : true),
      prepare: async () => {
        if (!(await this.installed())) return true;
        await this.found(host);
        return 'ffmpeg found';
      },
      render: () => this.render(host),
      shown: () => {
        shown = true;
        this.deps.log(`${name}: no ffmpeg found on ${host.label}, asking to set it up`);
      },
      answered: async (answer, { stillApplies, alive }) => {
        await this.record(host, answer);
        this.deps.log(`ffmpeg prompt: ${LOGGED[answer]}`);
        return stillApplies ? this.act(answer, alive) : 'skipped';
      },
    };
  }

  declined(host = this.deps.host()): boolean {
    if (host.kind !== 'local') return hostAnswer(record(this.deps.store.get(HOSTS_KEY)), host)['never'] === true;
    return (
      record(this.deps.store.get(LOCAL_KEY))['choice'] === 'builtin' ||
      record(this.deps.store.get(HINT_KEY))['never'] === true
    );
  }

  decline(host = this.deps.host()): Promise<void> {
    return this.record(host, 'never');
  }

  /** A decline only stops asking: "Set up ffmpeg" chosen in another window still runs. */
  private eligible(host: HostContext): string | null {
    const s = this.deps.settings();
    if (!s.trusted) return 'Restricted Mode';
    if (s.decoder === 'builtin') return 'built-in decoder chosen';
    if (host.kind === 'remote' && s.transcode === 'off') return 'Live transcode off';
    return null;
  }

  private render(host: HostContext): RenderedNotice<PromptActionId> {
    return {
      severity: 'info',
      text: promptText(host, this.deps.downloadMB(host)),
      actions: [
        { id: 'setUp', label: SET_UP },
        { id: 'never', label: NEVER },
      ],
    };
  }

  private async installed(): Promise<boolean> {
    this.lookAgainIfMissing();
    return !!(await this.deps.lookup.settled());
  }

  private async found(host: HostContext): Promise<void> {
    if (host.kind !== 'remote' && this.deps.store.get(LOCAL_KEY) === undefined) await this.storeLocal('had-ffmpeg');
  }

  private async record(host: HostContext, answer: PromptAnswer): Promise<void> {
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

  private async act(answer: PromptAnswer, alive: () => boolean): Promise<PromptResult> {
    if (answer !== 'setUp') return answer;
    this.lookAgainIfMissing();
    if (await this.deps.lookup.tools()) {
      this.deps.log('ffmpeg prompt: ffmpeg is set up already');
      return 'alreadySetUp';
    }
    if (!alive()) return 'skipped';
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
