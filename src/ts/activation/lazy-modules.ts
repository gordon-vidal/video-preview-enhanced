import type * as AgentInstructions from '../agent-instructions';
import type * as ClipExport from '../clipexport';
import type * as ExclusiveWrite from '../exclusivewrite';
import type * as GpuSessionArbiter from '../gpu-session-arbiter';
import type * as LocalFf from '../localff';
import type * as Probe from '../probe';
import type * as ProxyModule from '../proxy';
import type * as RangeCmd from '../rangecmd';
import type * as RemoteFf from '../remoteff';
import type * as RemoteStream from '../remotestream';
import type * as Setup from '../setup';
import type * as SetupList from '../setup-list';
import type * as TranscodeArgs from '../transcode_args';
import type * as TranscodePolicy from '../transcode_policy';
import type * as TranscodeProbe from '../transcode_probe';
import type * as UrlSource from '../urlsource';
import type * as Walkthrough from '../walkthrough';

/** Modules a window start never needs: loaded on first use, so activation stays fast. */
export interface LazyModules {
  readonly setup: typeof Setup;
  readonly setupList: typeof SetupList;
  readonly remotestream: typeof RemoteStream;
  readonly transcodePolicy: typeof TranscodePolicy;
  readonly transcodeProbe: typeof TranscodeProbe;
  readonly transcodeArgs: typeof TranscodeArgs;
  readonly probe: typeof Probe;
  readonly localff: typeof LocalFf;
  readonly remoteff: typeof RemoteFf;
  readonly walkthrough: typeof Walkthrough;
  readonly agentInstructions: typeof AgentInstructions;
  readonly proxy: typeof ProxyModule;
  readonly rangecmd: typeof RangeCmd;
  readonly exclusiveWrite: typeof ExclusiveWrite;
  readonly clipExport: typeof ClipExport;
  readonly urlsource: typeof UrlSource;
  readonly gpuSessions: typeof GpuSessionArbiter;
}

/** The proxy forwards property reads to the real module, loading it on the first read. */
export function lazy<T extends object>(load: () => T): T {
  let loaded: T | undefined;
  const target = {};
  return new Proxy(target, { get: (_, key) => Reflect.get((loaded ??= load()), key) as unknown }) as T;
}

// A require inside each loader is what keeps the module lazy (an import would load it with this one).
export function nodeLazyModules(): LazyModules {
  return {
    setup: lazy(() => require('../setup') as typeof Setup),
    setupList: lazy(() => require('../setup-list') as typeof SetupList),
    remotestream: lazy(() => require('../remotestream') as typeof RemoteStream),
    transcodePolicy: lazy(() => require('../transcode_policy') as typeof TranscodePolicy),
    transcodeProbe: lazy(() => require('../transcode_probe') as typeof TranscodeProbe),
    transcodeArgs: lazy(() => require('../transcode_args') as typeof TranscodeArgs),
    probe: lazy(() => require('../probe') as typeof Probe),
    localff: lazy(() => require('../localff') as typeof LocalFf),
    remoteff: lazy(() => require('../remoteff') as typeof RemoteFf),
    walkthrough: lazy(() => require('../walkthrough') as typeof Walkthrough),
    agentInstructions: lazy(() => require('../agent-instructions') as typeof AgentInstructions),
    proxy: lazy(() => require('../proxy') as typeof ProxyModule),
    rangecmd: lazy(() => require('../rangecmd') as typeof RangeCmd),
    exclusiveWrite: lazy(() => require('../exclusivewrite') as typeof ExclusiveWrite),
    clipExport: lazy(() => require('../clipexport') as typeof ClipExport),
    urlsource: lazy(() => require('../urlsource') as typeof UrlSource),
    gpuSessions: lazy(() => require('../gpu-session-arbiter') as typeof GpuSessionArbiter),
  };
}
