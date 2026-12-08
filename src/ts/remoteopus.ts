import { Buffer } from 'node:buffer';

/** One Opus packet: its first sample `s` (after pre-skip), its sample count `n` and its bytes. */
export interface OggOpusPacket {
  s: number;
  n: number;
  b: Buffer;
}

const FRAME_SIZES = [480, 960, 1920, 2880] as const;

function frameSamples(config: number): number {
  if (config >= 16) return 120 << (config & 3);
  if (config >= 12) return 480 << (config & 1);
  return FRAME_SIZES[config & 3] ?? 0;
}

function packetSamples(packet: Buffer): number {
  const toc = packet[0] ?? 0;
  const code = toc & 3;
  const frames = code === 0 ? 1 : code === 3 ? (packet[1] ?? 0) & 63 : 2;
  return frameSamples(toc >> 3) * frames;
}

// Encoder delay and the exact final sample count come from ffmpeg's Ogg transport: keep them on the host.
export class OggOpus {
  head: Uint8Array | undefined;
  private rest: Buffer = Buffer.alloc(0);
  private parts: Buffer[] = [];
  private samples = 0;
  private preSkip = 0;

  constructor(private readonly onPacket: (packet: OggOpusPacket) => void) {}

  push(data: Buffer | Uint8Array): void {
    this.rest = Buffer.concat([this.rest, data]);
    while (this.rest.length >= 27) {
      const b = this.rest;
      if (b.toString('ascii', 0, 4) !== 'OggS' || b[4] !== 0) throw new Error('Invalid Ogg page');
      const count = b[26] ?? 0;
      if (b.length < 27 + count) return;
      const sizes = b.subarray(27, 27 + count);
      const length = 27 + count + sizes.reduce((n, x) => n + x, 0);
      if (b.length < length) return;
      let at = 27 + count;
      for (let i = 0; i < count; i++) {
        const size = sizes[i] ?? 0;
        this.parts.push(b.subarray(at, at + size));
        at += size;
        if (size === 255) continue;
        const packet = Buffer.concat(this.parts);
        this.parts = [];
        const magic = packet.subarray(0, 8).toString();
        if (magic === 'OpusHead') this.readHead(packet);
        else if (magic !== 'OpusTags') this.readAudio(packet, i === count - 1 && ((b[5] ?? 0) & 4) !== 0, b);
      }
      this.rest = Buffer.from(b.subarray(length));
    }
  }

  private readHead(packet: Buffer): void {
    if (packet.length !== 19 || packet[9] !== 2 || packet[18] !== 0) throw new Error('Unsupported Opus header');
    this.preSkip = packet.readUInt16LE(10);
    this.head = new Uint8Array(packet);
    this.head[10] = this.head[11] = 0;
  }

  private readAudio(packet: Buffer, lastOfFinalPage: boolean, page: Buffer): void {
    if (!this.head || !packet.length) throw new Error('Opus packet before header');
    const duration = packetSamples(packet);
    if (!duration || duration > 5760) throw new Error('Invalid Opus duration');
    const s = this.samples - this.preSkip;
    this.samples += duration;
    // On the final page the granule trims encoder padding, even for a partial frame.
    const end = lastOfFinalPage ? Math.min(this.samples, Number(page.readBigUInt64LE(6))) : this.samples;
    this.onPacket({ s, n: Math.max(0, end - this.preSkip - s), b: packet });
  }
}
