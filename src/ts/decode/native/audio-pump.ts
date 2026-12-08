// ffmpeg's f32le stereo from fd 3: collected as it comes, cut into whole samples, trimmed to where the page listens.

// ffmpeg resamples better than Web Audio; a rate told mid-run applies from the next ffmpeg start.
export const AUDIO_RATE = 48000;
const SAMPLE_BYTES = 8; // stereo float32, interleaved

/** The decoder fields the audio pump reads and moves. */
export interface AudioView {
  audioChunks: Buffer[];
  audioBytes: number;
  /** Samples sent since the run's start. */
  samples: number;
  readonly rate: number;
  /** Sound before this time (seconds) is not sent. */
  readonly audioFrom: number;
}

export interface AudioPacket {
  /** Seconds of the first sample sent. */
  readonly t: number;
  readonly rate: number;
  readonly n: number;
  readonly data: Uint8Array;
}

export function pushAudio(view: AudioView, d: Buffer): void {
  view.audioChunks.push(Buffer.from(d));
  view.audioBytes += d.length;
}

/** Takes every whole sample waiting; `start` is the run's first sample time. Null when nothing is left to send. */
export function takeAudio(view: AudioView, start: number): AudioPacket | null {
  if (view.audioBytes < SAMPLE_BYTES) return null;
  const all = Buffer.concat(view.audioChunks, view.audioBytes);
  const n = Math.floor(all.length / SAMPLE_BYTES);
  const rest = all.subarray(n * SAMPLE_BYTES);
  view.audioChunks = rest.length ? [Buffer.from(rest)] : [];
  view.audioBytes = rest.length;
  // A copy, not a per-sample loop: the page splits the channels.
  const t = start + view.samples / view.rate;
  view.samples += n;
  const skip = view.audioFrom > t ? Math.min(n, Math.round((view.audioFrom - t) * view.rate)) : 0;
  if (skip === n) return null;
  const data = new Uint8Array((n - skip) * SAMPLE_BYTES);
  data.set(all.subarray(skip * SAMPLE_BYTES, n * SAMPLE_BYTES));
  return { t: t + skip / view.rate, rate: view.rate, n: n - skip, data };
}
