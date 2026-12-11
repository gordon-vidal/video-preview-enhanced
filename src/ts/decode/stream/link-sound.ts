import { OPUS_KBPS, PCM_KBPS, setWantsAudio } from './audio-track';
import type { LinkSoundPort, StreamView } from './stream-view';

const SOUND_OFF =
  'Slow connection: sound is off for this video so its picture keeps playing. The remote ffmpeg has no Opus encoder, and uncompressed sound needs about 1.5 Mb/s. Sound comes back when the connection allows.';

export class LinkSound implements LinkSoundPort {
  muted = false;
  private pageWants = true;

  constructor(private readonly s: StreamView) {}

  kbps(): number {
    const s = this.s;
    if (this.muted || !this.pageWants || !s.buf.hasAudio) return 0;
    return s.audioEncoder ? OPUS_KBPS : PCM_KBPS;
  }

  setPageWants(on: boolean, t?: number): void {
    this.pageWants = on;
    setWantsAudio(this.s, on && !this.muted, t);
  }

  mute(): boolean {
    const s = this.s;
    if (this.muted || !this.pageWants || !s.buf.hasAudio || s.audioEncoder) return false;
    this.muted = true;
    setWantsAudio(s, false);
    s.log('remote stream: sound off, uncompressed sound does not fit the link');
    s.notice('soundOff', SOUND_OFF);
    s.post({ type: 'transcodeInfo', transcode: s.transcodeInfo() });
    return true;
  }

  unmuteIf(room: (kbps: number) => boolean): void {
    const s = this.s;
    if (!this.muted || !room(PCM_KBPS)) return;
    this.muted = false;
    // The page is past where the sound stopped: it starts again with the last picture sent.
    const sent = s.vNext > 0 ? s.vAll[s.vNext - 1] : undefined;
    setWantsAudio(s, this.pageWants, sent?.t);
    s.log('remote stream: sound back on');
    s.post({ type: 'transcodeInfo', transcode: s.transcodeInfo() });
  }
}
