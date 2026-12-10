// Budgets every encoded stream on this Extension Host shares: fills, encode numbers, failed tone-mappers, CPU sharp frames.

// Each encode holds a GPU encoder session; consumer NVIDIA cards allow a handful.
export const MAX_FILLS = 2;
export const MAX_CPU_SHARP = 2;

/** A sharp frame waiting for one of the host's CPU slots; the priority tile's goes first. */
export interface CpuSharpJob {
  readonly priority: boolean;
  readonly run: () => void;
  cancelled: boolean;
}

export class TranscodeHostState {
  fillsRunning = 0;
  // Same frame times from two encodes have different reference pictures (skipHeld, media/engine/packet-cache.ts).
  encodeSeq = 0;
  // libplacebo without a Vulkan device fails after ~1 s: later streams on this ffmpeg skip what failed.
  readonly badTonemaps = new WeakMap<object, Set<string>>();
  cpuSharpActive = 0;
  readonly cpuSharpQueue: CpuSharpJob[] = [];

  constructor(
    readonly maxFills: number = MAX_FILLS,
    readonly maxCpuSharp: number = MAX_CPU_SHARP,
  ) {}

  nextEncode(): number {
    return ++this.encodeSeq;
  }

  /** The tone-mappers that failed on this ffmpeg installation (one set per located tools object). */
  badTonemapFor(tools: unknown): Set<string> {
    if (!tools || typeof tools !== 'object') return new Set();
    let bad = this.badTonemaps.get(tools);
    if (!bad) {
      bad = new Set();
      this.badTonemaps.set(tools, bad);
    }
    return bad;
  }

  /** A fill slot, or false when MAX_FILLS run already. */
  startFill(): boolean {
    if (this.fillsRunning >= this.maxFills) return false;
    this.fillsRunning++;
    return true;
  }

  endFill(): void {
    this.fillsRunning = Math.max(0, this.fillsRunning - 1);
  }

  queueCpuSharp(job: CpuSharpJob): void {
    this.cpuSharpQueue.push(job);
    this.drainCpuSharp();
  }

  /** Drops a job that has not started. */
  dropCpuSharp(job: CpuSharpJob): void {
    const i = this.cpuSharpQueue.indexOf(job);
    if (i >= 0) this.cpuSharpQueue.splice(i, 1);
  }

  releaseCpuSharp(): void {
    this.cpuSharpActive = Math.max(0, this.cpuSharpActive - 1);
    this.drainCpuSharp();
  }

  /** Starts queued sharp frames up to the slot limit, the priority tile's first. */
  drainCpuSharp(): void {
    while (this.cpuSharpActive < this.maxCpuSharp && this.cpuSharpQueue.length) {
      const idx = this.cpuSharpQueue.findIndex((q) => q.priority);
      const job = this.cpuSharpQueue.splice(idx >= 0 ? idx : 0, 1)[0];
      if (!job || job.cancelled) continue;
      this.cpuSharpActive++;
      job.run();
    }
  }
}

/** The one this Extension Host's streams share unless a test hands a stream its own. */
export const transcodeHostState = new TranscodeHostState();
