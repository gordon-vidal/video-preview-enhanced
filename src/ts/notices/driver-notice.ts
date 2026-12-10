import type { HostContext } from '../host-context';
import type { Notice, RenderedNotice } from './coordinator';
import type { AnswerStore } from './ffmpeg-prompt';

export const DRIVER_NOTICE_KEY = 'videoPreviewEnhanced.nvencDriverNotice';
export const DRIVER_PAGE = 'https://www.nvidia.com/Download/index.aspx';
const SETUP = 'Set up matching ffmpeg';
const DRIVER = 'Update NVIDIA driver';
const KEEP_CPU = 'Keep CPU encoding';
const KEEP_OTHER = 'Keep current encoder';

export type DriverActionId = 'setup' | 'driver' | 'keep';

export interface NvencDriverFacts {
  readonly requiredApi?: string | null;
  readonly foundApi?: string | null;
  readonly minDriver?: string | null;
}

export interface DriverNoticeModel {
  readonly notice?: NvencDriverFacts | null;
  readonly installedDriver?: string | null;
  readonly host?: string | null;
  readonly otherGpuEncoder?: boolean;
}

const version = (v: string): string => v.replace(/\.0+$/, '');

/** Only NVENC encoding fails; GPU decoding still works, so the text must not say the GPU is broken. */
export function driverNotice(o: DriverNoticeModel = {}): RenderedNotice<DriverActionId> {
  const min = o.notice?.minDriver ? version(o.notice.minDriver) : null;
  const have = o.installedDriver || null;
  const where = o.host ? o.host : 'this computer';
  const cause = min
    ? `this ffmpeg needs NVIDIA driver ${min} or newer${have ? `, and ${where} has ${have}` : ''}`
    : `this ffmpeg needs a newer NVIDIA driver${have ? ` than ${o.host ? `${o.host}'s` : "this computer's"} ${have}` : ''}`;
  const effect = o.otherGpuEncoder
    ? 'Live transcode uses another GPU encoder instead, which may be slower.'
    : 'Live transcode encodes on the CPU instead, which is slower, uses more CPU and can stutter at 4K.';
  return {
    text: `GPU video encoding (NVENC) isn't available${o.host ? ` on ${o.host}` : ''}: ${cause}. ${effect}`,
    severity: 'warning',
    actions: [
      { id: 'setup', label: SETUP },
      { id: 'driver', label: DRIVER },
      { id: 'keep', label: o.otherGpuEncoder ? KEEP_OTHER : KEEP_CPU },
    ],
  };
}

export interface DriverTools {
  readonly ffmpeg: string;
  readonly version?: string;
}

export interface DriverNoticeDeps {
  readonly store: AnswerStore;
  host(): HostContext;
  /** The ffmpeg in use now: null when there is none, undefined while still looking. */
  currentTools(): DriverTools | null | undefined;
  setupFfmpeg(notice: NvencDriverFacts): Promise<unknown>;
  openDriverPage(): PromiseLike<unknown>;
  log(line: string): void;
  readonly now?: () => number;
}

/** Once per ffmpeg and NVIDIA driver: any answer, × included, means "not again for these". */
export class DriverNotice {
  private readonly now: () => number;

  constructor(private readonly deps: DriverNoticeDeps) {
    this.now = deps.now ?? Date.now;
  }

  request(
    tools: DriverTools,
    facts: NvencDriverFacts,
    nvidiaDriver: string | null | undefined,
    otherGpuEncoder: boolean,
  ): Notice<DriverActionId> {
    const seenKey = `${tools.ffmpeg}|${tools.version || ''}|${nvidiaDriver || ''}`;
    const here = this.deps.host();
    const model = driverNotice({
      notice: facts,
      installedDriver: nvidiaDriver,
      host: here.kind === 'remote' ? here.label : null,
      otherGpuEncoder,
    });
    let shown = false;
    return {
      name: 'NVENC driver notice',
      kind: 'nvencDriver',
      key: `nvencDriver:${seenKey}`,
      priority: 'problem',
      reask: 'once',
      eligible: () => {
        if (!shown && this.seen()[seenKey]) return 'shown for this ffmpeg and driver';
        const now = this.deps.currentTools();
        if (now === undefined) return true;
        return now && now.ffmpeg === tools.ffmpeg && (now.version || '') === (tools.version || '')
          ? true
          : 'ffmpeg changed';
      },
      render: () => model,
      shown: () => {
        shown = true;
        void Promise.resolve(this.deps.store.update(DRIVER_NOTICE_KEY, { ...this.seen(), [seenKey]: this.now() })).then(
          undefined,
          () => {},
        );
        const api = facts.requiredApi && facts.foundApi ? ` (NVENC API ${facts.requiredApi} vs ${facts.foundApi})` : '';
        this.deps.log(`[live transcode] ${model.text}${api}`);
      },
      answered: async (answer, { stillApplies }) => {
        if (!stillApplies) return answer === 'closed' ? null : answer;
        if (answer === 'setup') await this.deps.setupFfmpeg(facts);
        else if (answer === 'driver') await this.deps.openDriverPage();
        return answer === 'closed' ? null : answer;
      },
    };
  }

  private seen(): Record<string, unknown> {
    const stored = this.deps.store.get(DRIVER_NOTICE_KEY);
    return stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  }
}
