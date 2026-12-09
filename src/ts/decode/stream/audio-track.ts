// The stream's sound: its own ffmpeg (Opus or s16 PCM), paused when the page holds enough, and its fallbacks.
import { run } from '../../ffmpeg';
import type { RunTool } from '../../ffmpeg';
import { AUDIO_RATE } from '../../stream-buffer';
import { encoderCacheKey } from '../../transcode_probe';
import type { EncoderTools } from '../../transcode_probe';
import type { StreamView } from './stream-view';

// Opus budget includes the 80 ms seek preroll repeated in each half-second batch.
export const PCM_KBPS = AUDIO_RATE * 4 * 8 / 1000;
export const OPUS_KBPS = 128;
const audioEncoders = new Map<string, Promise<string | null>>();

export function opusArgs(encoder: string): string[] {
  return ['-c:a', encoder, '-strict', '-2', '-b:a', '96k',
    ...(encoder === 'libopus' ? ['-vbr', 'off', '-frame_duration', '20'] : [])];
}

/** The Opus encoder this ffmpeg has ('libopus' or the native 'opus'), or null; probed once per installation. */
export async function audioEncoderFor(tools: EncoderTools, exec: RunTool = run): Promise<string | null> {
  const key = encoderCacheKey(tools);
  let found = audioEncoders.get(key);
  if (!found) {
    let transient = false;
    found = (async () => {
      for (const encoder of ['libopus', 'opus']) {
        const r = await exec(tools.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i',
          'anullsrc=r=48000:cl=stereo', '-t', '0.04', ...opusArgs(encoder), '-f', 'null', '-'], 10000);
        if (r.code === 0) return encoder;
        if (r.code === null || r.code === -1) transient = true;
      }
      return null;
    })();
    const probe = found;
    audioEncoders.set(key, probe);
    probe.then((encoder) => {
      if (!encoder && transient && audioEncoders.get(key) === probe) audioEncoders.delete(key);
    }, () => {
      if (audioEncoders.get(key) === probe) audioEncoders.delete(key);
    });
  }
  return found;
}

/** Stops the sound process and forgets it (its late callbacks see another process). */
function dropAudioProc(s: StreamView): void {
  const proc = s.audioProc;
  s.audioProc = null;
  s.stopProcess(proc);
  s.audioPaused = false;
}

export function spawnAudio(s: StreamView, t: number, exact = false): void {
  if (s.audioProc) {
    const old = s.audioProc;
    s.audioProc = null;
    s.stopProcess(old);
  }
  let proc;
  try { proc = s.launch(t, true, { exactAudio: exact }); } catch (e) { s.audioFailed((e as Error).message); return; }
  s.audioProc = proc;
  proc.stdout.on('data', (d) => {
    if (proc !== s.audioProc) return;
    try { s.addAudio(d); } catch (e) { s.audioFailed((e as Error).message); }
    s.answer();
  });
  s.onExit(proc, (code, signal) => {
    if (proc !== s.audioProc) return;
    s.audioProc = null;
    if (code !== 0 || signal) {
      s.audioFailed(s.exitReason(proc, code, signal));
      s.answer();
      return;
    }
    s.audioEnded = true;
    if (s.videoEnded) s.prepareLoop();
    s.answer();
  });
}

/** Opus failed on the page or in ffmpeg: s16 PCM from where the sound got to. */
export function audioFallback(s: StreamView, why: string): void {
  if (!s.audioEncoder) return;
  s.log(`live transcode: Opus failed (${why}); using s16 PCM`);
  s.audioEncoder = null;
  s.buf.setConfiguration('');
  dropAudioProc(s);
  s.buf.resetAudio(s.aNext);
  s.audioEnded = !s.wantsAudio;
  if (!s.hidden && s.wantsAudio) s.spawnAudio(s.base + s.aNext / AUDIO_RATE, true);
}

/** Compare: only the sound tile streams sound. `t` is the page's playhead: sound starts there. */
export function setWantsAudio(s: StreamView, on: boolean, t?: number): void {
  if (on === s.wantsAudio) return;
  s.wantsAudio = on;
  s.buf.wantsAudio = on;
  if (!s.buf.hasAudio || s.disposed || s.failed) return;
  if (!on) {
    dropAudioProc(s);
    s.audioEnded = true;
    s.answer();
    return;
  }
  s.audioEnded = false;
  s.audioPaused = false;
  if (!s.fps || !s.spawns || s.hidden || (!s.proc && (s.startTimer || s.admission))) return; // the next start spawns it with the picture
  if (t !== undefined && Number.isFinite(t)) s.aNext = Math.max(0, Math.round((t - s.base) * AUDIO_RATE));
  s.buf.resetAudio(s.aNext);
  s.spawnAudio(s.base + s.aNext / AUDIO_RATE, true);
}

export function audioFailed(s: StreamView, why: string): void {
  if (s.audioEncoder) { s.audioFallback(why); return; }
  dropAudioProc(s);
  s.buf.hasAudio = false;
  s.buf.setConfiguration('');
  s.audioEnded = true;
  s.notice('audio', `No sound: ${why}`);
  if (s.videoEnded) s.prepareLoop();
}

export function addAudio(s: StreamView, d: Buffer): void {
  if (!s.buf.addAudio(d)) return;
  s.audioPaused = true;
  s.audioProc?.stdout.pause();
}
