import type { Buffer } from 'node:buffer';

/** One Opus packet: its first sample `s` (after pre-skip), its sample count `n` and its bytes. */
export interface OggOpusPacket {
  s: number;
  n: number;
  b: Buffer;
}

export class OggOpus {
  constructor(onPacket: (packet: OggOpusPacket) => void);
  head: Uint8Array | undefined;
  push(data: Buffer | Uint8Array): void;
}
