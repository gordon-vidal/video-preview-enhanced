import * as fs from 'node:fs';

/** An HLS/DASH variant picked from the manifest; its bandwidth matches ffprobe's `variant_bitrate` stream tag. */
export interface UrlVariant {
  readonly bandwidth?: number | undefined;
}

export interface UrlInput {
  readonly url: string;
  readonly strictSSL?: boolean | undefined;
  readonly proxy?: string | undefined;
  readonly variant?: UrlVariant | null | undefined;
}

export type FfmpegInput = string | UrlInput;

// Never `file`: a remote playlist or manifest must not make ffmpeg read local files or UNC shares.
export const URL_PROTOCOLS = 'http,https,tcp,tls,crypto,httpproxy';
const URL_RW_TIMEOUT_US = 20000000;
const HTTP_URL = /^https?:\/\/[^\s]+$/i;

export function isUrlInput(input: unknown): input is UrlInput {
  return !!input && typeof input === 'object' && typeof (input as { url?: unknown }).url === 'string';
}

// -tls_verify only for https:// (http:// fails: "Option not found"); OpenSSL/GnuTLS builds skip cert checks by default.
export function inputArgs(input: FfmpegInput): string[] {
  if (isUrlInput(input)) {
    if (!HTTP_URL.test(input.url)) throw new Error('only http and https URLs can be opened');
    const args = ['-protocol_whitelist', URL_PROTOCOLS, '-rw_timeout', String(URL_RW_TIMEOUT_US)];
    if (input.strictSSL !== false && /^https:\/\//i.test(input.url)) args.push('-tls_verify', '1');
    if (input.proxy && HTTP_URL.test(input.proxy)) args.push('-http_proxy', input.proxy);
    return [...args, '-i', input.url];
  }
  if (typeof input !== 'string') throw new Error('no input');
  return ['-protocol_whitelist', 'file', '-i', input];
}

/** The `variant_bitrate` tag value of the picked HLS/DASH variant's streams; '' when none was picked. */
export function wantedVariant(input: FfmpegInput): string {
  if (!isUrlInput(input)) return '';
  const bandwidth = input.variant?.bandwidth;
  return typeof bandwidth === 'number' && bandwidth > 0 ? String(bandwidth) : '';
}

const BOX_TYPES = /^(ftyp|mdat|moov|free|skip|wide|pnot|uuid)$/;

// ffmpeg picks its demuxer by content: a DASH/HLS/ffconcat manifest named .mp4 would open local and UNC files.
export function looksLikePlaylist(head: Buffer): boolean {
  // An MP4/MOV box whose 32-bit size happens to start with white space, '<' or '#' is still a box.
  if (head.length >= 8 && BOX_TYPES.test(head.toString('latin1', 4, 8))) return false;
  let p = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0; // UTF-8 BOM
  while (p < head.length && isSpace(head[p] ?? 0)) p++;
  if (p >= head.length) return head.length > 0; // nothing but white space: XML may follow
  const text = head.toString('latin1', p, p + 8);
  return /^<[?!A-Za-z]/.test(text) || text.startsWith('#EXT') || text.startsWith('ffconcat');
}

const isSpace = (b: number): boolean => b === 0x20 || (b >= 0x09 && b <= 0x0d);

const PLAYLIST_HEAD = 4096;

export async function isPlaylistFile(file: string): Promise<boolean> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(file, 'r');
    const b = Buffer.alloc(PLAYLIST_HEAD);
    const { bytesRead } = await fh.read(b, 0, b.length, 0);
    return looksLikePlaylist(b.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}
