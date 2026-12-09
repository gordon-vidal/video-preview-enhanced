export type TrackMode = 'webcodecs' | 'soft' | 'none';

export interface RemoteOpusItem {
  readonly kind: 'opus';
  readonly t: number;
  readonly head: Uint8Array;
  readonly packets: readonly Uint8Array[];
  readonly skip: number;
  readonly samples: number;
}

export interface RemotePcmItem {
  readonly kind: 'pcm';
  readonly t: number | null;
  readonly sampleRate: number;
  readonly planes: readonly Float32Array[];
}

export type RemoteAudioItem = RemoteOpusItem | RemotePcmItem;

export type WorkerCommand =
  | { readonly type: 'init'; readonly loader: string; readonly wasmurl: string; readonly variant: string; readonly toImport?: unknown; readonly wasmModule?: unknown; readonly freeBytes?: number; readonly strictFreeBytes?: boolean }
  | { readonly type: 'open'; readonly size: number; readonly role?: string }
  | { readonly type: 'block'; readonly pos: number; readonly data: Uint8Array }
  | { readonly type: 'config'; readonly video: TrackMode; readonly audio: TrackMode; readonly deep?: boolean; readonly keepStreams?: boolean }
  | { readonly type: 'more'; readonly gen: number; readonly limit?: number }
  | { readonly type: 'seek'; readonly gen: number; readonly t: number; readonly fast?: boolean; readonly iid?: number }
  | { readonly type: 'video'; readonly on: boolean }
  | { readonly type: 'selectAudio'; readonly id: number; readonly mode: TrackMode; readonly t?: number }
  | { readonly type: 'selectSub'; readonly id: number | null; readonly t?: number }
  | { readonly type: 'skipNonRef'; readonly on: boolean }
  | { readonly type: 'fastDecode'; readonly on: boolean }
  | { readonly type: 'videoMode' }
  | { readonly type: 'rereadVideo'; readonly gen: number; readonly t: number }
  | { readonly type: 'recycle'; readonly bufs: readonly ArrayBuffer[] }
  | { readonly type: 'remoteAudio'; readonly id: number; readonly audio: readonly RemoteAudioItem[] }
  | { readonly type: 'segment'; readonly sid: number; readonly gen: number; readonly mode: 'max' | 'min'; readonly t: number; readonly start: number; readonly next: number; readonly first?: boolean; readonly lo?: number; readonly hi?: number | null; readonly allow?: number; readonly limit?: number }
  | { readonly type: 'segctl'; readonly sid: number; readonly cancel?: boolean; readonly allow?: number; readonly next?: number; readonly hi?: number | null };

export type WorkerCommandType = WorkerCommand['type'];

export type WorkerEvent =
  | { readonly type: 'log'; readonly msg: string }
  | { readonly type: 'ready'; readonly mode: string }
  | { readonly type: 'streams'; readonly info: unknown }
  | { readonly type: 'configured'; readonly video: TrackMode; readonly audio: TrackMode; readonly videoError?: string; readonly audioError?: string }
  | { readonly type: 'read'; readonly pos: number; readonly len: number }
  | { readonly type: 'batch'; readonly gen: number; readonly eof: boolean; readonly video: readonly unknown[]; readonly audio: readonly unknown[] }
  | { readonly type: 'vframes'; readonly sid: number; readonly gen: number; readonly frames: readonly unknown[]; readonly keys: readonly (number | null)[]; readonly done: boolean; readonly eof: boolean; readonly K?: number | null }
  | { readonly type: 'seeked'; readonly gen: number; readonly iid?: number }
  | { readonly type: 'subs'; readonly id: number; readonly cues: readonly unknown[]; readonly prescan?: boolean; readonly bitmap?: boolean; readonly span?: number; readonly gen?: number }
  | { readonly type: 'videoMode'; readonly video: TrackMode; readonly error?: string }
  | { readonly type: 'videoReread'; readonly gen: number; readonly rewound: boolean }
  | { readonly type: 'audioSelected'; readonly id: number; readonly audio: TrackMode; readonly audioError?: string; readonly rewound: boolean }
  | { readonly type: 'subSelected'; readonly id: number; readonly kind: 'text' | 'bitmap' | null; readonly rewound: boolean; readonly error?: string }
  | { readonly type: 'remoteAudio'; readonly id: number; readonly audio: readonly unknown[] }
  | { readonly type: 'error'; readonly where: string; readonly message: string; readonly id?: number; readonly gen?: number; readonly sid?: number; readonly stack?: string };

export type WorkerEventType = WorkerEvent['type'];

const COMMAND_TYPES: Readonly<Record<WorkerCommandType, true>> = {
  init: true, open: true, block: true, config: true, more: true, seek: true, video: true, selectAudio: true, selectSub: true,
  skipNonRef: true, fastDecode: true, videoMode: true, rereadVideo: true, recycle: true, remoteAudio: true, segment: true, segctl: true,
};

export const WORKER_COMMAND_TYPES: readonly WorkerCommandType[] = Object.freeze(Object.keys(COMMAND_TYPES) as WorkerCommandType[]);

export function assertNever(value: never): never {
  throw new Error(`unhandled worker message: ${JSON.stringify(value)}`);
}

export function isWorkerCommand(raw: unknown): raw is WorkerCommand {
  return typeof raw === 'object' && raw !== null && typeof (raw as { type?: unknown }).type === 'string'
    && Object.prototype.hasOwnProperty.call(COMMAND_TYPES, (raw as { type: string }).type);
}

/** What the worker logs for a message it cannot route, so a mistyped or forgotten type shows up instead of vanishing. */
export function describeUnknownWorkerMessage(raw: unknown): string {
  if (typeof raw !== 'object' || raw === null) return `malformed message (${raw === null ? 'null' : typeof raw}) ignored`;
  const type = (raw as { type?: unknown }).type;
  return typeof type === 'string' ? `unknown message type ${JSON.stringify(type)} ignored` : 'message without a string type ignored';
}

export type WorkerCommandHandlers<R> = {
  readonly [K in WorkerCommandType]: (message: Extract<WorkerCommand, { type: K }>) => R;
};

export type DispatchResult<R> =
  | { readonly handled: true; readonly value: R }
  | { readonly handled: false; readonly reason: string };

/** Routes one worker command; every command type needs its handler (checked by the compiler) and anything else is reported, not dropped. */
export function dispatchWorkerCommand<R>(raw: unknown, handlers: WorkerCommandHandlers<R>): DispatchResult<R> {
  if (!isWorkerCommand(raw)) return { handled: false, reason: describeUnknownWorkerMessage(raw) };
  switch (raw.type) {
    case 'init': return { handled: true, value: handlers.init(raw) };
    case 'open': return { handled: true, value: handlers.open(raw) };
    case 'block': return { handled: true, value: handlers.block(raw) };
    case 'config': return { handled: true, value: handlers.config(raw) };
    case 'more': return { handled: true, value: handlers.more(raw) };
    case 'seek': return { handled: true, value: handlers.seek(raw) };
    case 'video': return { handled: true, value: handlers.video(raw) };
    case 'selectAudio': return { handled: true, value: handlers.selectAudio(raw) };
    case 'selectSub': return { handled: true, value: handlers.selectSub(raw) };
    case 'skipNonRef': return { handled: true, value: handlers.skipNonRef(raw) };
    case 'fastDecode': return { handled: true, value: handlers.fastDecode(raw) };
    case 'videoMode': return { handled: true, value: handlers.videoMode(raw) };
    case 'rereadVideo': return { handled: true, value: handlers.rereadVideo(raw) };
    case 'recycle': return { handled: true, value: handlers.recycle(raw) };
    case 'remoteAudio': return { handled: true, value: handlers.remoteAudio(raw) };
    case 'segment': return { handled: true, value: handlers.segment(raw) };
    case 'segctl': return { handled: true, value: handlers.segctl(raw) };
    default: return assertNever(raw);
  }
}
