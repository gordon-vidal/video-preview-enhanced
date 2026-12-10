import type { HostContext } from '../host-context';
import type { Notice, NoticeAnswer, RenderedNotice, Verdict } from './coordinator';
import type { AnswerStore } from './ffmpeg-prompt';

/** The GPU test never runs by itself (docs/PRODUCT.md). */
export const OFFER_KEY = 'videoPreviewEnhanced.gpuTestOffer';
export const OFFER_TEXT =
  'This video is playing slower than normal. ' +
  'Test ffmpeg on this computer (about 20 seconds) to find the fastest way to play on your GPU?';
export const RUN = 'Run test';
export const LATER = 'Not now';
export const NEVER = "Don't Show Again";
export const SETTINGS = 'Settings';
/** Consecutive slow samples, about 3 s each. */
const SLOW_SAMPLES = 2;
/** One sample this far below real time is enough: 4K HEVC/AV1/VP9 in WebAssembly run at 0.05-0.2x. */
const HOPELESS = 0.5;

export type OfferActionId = 'run' | 'later' | 'never' | 'settings';
const LABELS: Readonly<Record<OfferActionId, string>> = { run: RUN, later: LATER, never: NEVER, settings: SETTINGS };

export interface OfferRecord {
  readonly shownAt?: number;
  readonly answer?: string;
  readonly never?: boolean;
}

export interface SlowSession {
  readonly name: string;
  readonly slowRun: number;
}

export interface SpeedSample {
  readonly ratio: number;
  readonly native?: boolean;
}

export interface GpuTestOfferDeps<Tools> {
  readonly store: AnswerStore;
  host(): HostContext;
  trusted(): boolean;
  gpuDecoding(): boolean;
  probeRunning(): boolean;
  /** No lookup is started in remote or untrusted windows. */
  settledTools(): Promise<Tools | null>;
  hasProbeRecord(tools: Tools): boolean;
  runTest(tools: Tools, session: SlowSession): Promise<unknown>;
  openSettings(settingId: string): void;
  log(line: string): void;
  readonly now?: () => number;
}

export const isSlowEnough = (slowRun: number, ratio: number): boolean =>
  slowRun >= SLOW_SAMPLES || (slowRun >= 1 && ratio > 0 && ratio < HOPELESS);

export function recordAnswer(offer: unknown, answer: NoticeAnswer<OfferActionId>, now: number): OfferRecord {
  const before = offer && typeof offer === 'object' ? (offer as OfferRecord) : {};
  const next: OfferRecord = { ...before, shownAt: now, answer: answer === 'closed' ? 'dismissed' : LABELS[answer] };
  return answer === 'never' ? { ...next, never: true } : next;
}

export class GpuTestOffer<Tools> {
  private shownThisSession = false;
  private readonly now: () => number;

  constructor(private readonly deps: GpuTestOfferDeps<Tools>) {
    this.now = deps.now ?? Date.now;
  }

  request(session: SlowSession, sample: SpeedSample, alive: () => boolean = () => true): Notice<OfferActionId> {
    let tools: Tools | null = null;
    let shown = false;
    return {
      name: `[${session.name}] GPU test offer`,
      kind: 'gpuTest',
      key: 'gpuTest',
      priority: 'tip',
      reask: 'once',
      eligible: () => {
        if (!shown) {
          if (!alive()) return 'tab closed';
          if (this.declined()) return 'declined';
          if (this.shownThisSession) return 'offered this session';
          if (!isSlowEnough(session.slowRun, sample.ratio)) return 'not slow enough';
        }
        return this.applies(tools);
      },
      prepare: async () => {
        tools = await this.deps.settledTools();
        return tools ? true : 'no ffmpeg';
      },
      render: () => this.render(),
      shown: () => {
        shown = true;
        this.shownThisSession = true;
        const decoder = sample.native ? 'native ffmpeg' : 'built-in decoder';
        this.deps.log(
          `[${session.name}] ${decoder} at ${sample.ratio.toFixed(2)}x (sample ${session.slowRun}), no GPU test yet: offering it`,
        );
      },
      answered: async (answer, { stillApplies }) => {
        await this.deps.store.update(OFFER_KEY, recordAnswer(this.deps.store.get(OFFER_KEY), answer, this.now()));
        this.deps.log(`GPU test offer: ${answer === 'closed' ? 'dismissed' : LABELS[answer]}`);
        if (answer === 'settings') {
          this.deps.openSettings('videoPreviewEnhanced.gpuDecoding');
          return null;
        }
        return answer === 'run' && stillApplies && tools ? this.deps.runTest(tools, session) : null;
      },
    };
  }

  resetSession(): void {
    this.shownThisSession = false;
  }

  private declined(): boolean {
    const offer = this.deps.store.get(OFFER_KEY);
    return !!offer && typeof offer === 'object' && (offer as OfferRecord).never === true;
  }

  /** What still holds once it is shown; the trigger (this tab, slow enough, once per session, a decline) only decides
   * showing. */
  private applies(tools: Tools | null): Verdict {
    if (this.deps.host().policyRemoteName) return 'remote window';
    if (!this.deps.trusted()) return 'Restricted Mode';
    if (!this.deps.gpuDecoding()) return 'GPU decoding off';
    if (this.deps.probeRunning()) return 'the test runs';
    return tools && this.deps.hasProbeRecord(tools) ? 'tested already' : true;
  }

  private render(): RenderedNotice<OfferActionId> {
    return {
      severity: 'info',
      text: OFFER_TEXT,
      actions: (['run', 'later', 'never', 'settings'] as const).map((id) => ({ id, label: LABELS[id] })),
    };
  }
}
