export interface TarEntry {
  readonly name: string;
  readonly data?: string;
  /** ustar type flag: '0' file, '1' hard link, '2' symlink, '5' folder. */
  readonly type?: '0' | '1' | '2' | '5';
  readonly link?: string;
}

/** A plain ustar archive, which both GNU tar and Windows' bsdtar read. */
export const ustar = (entries: readonly TarEntry[]): Buffer => {
  const header = (e: TarEntry, size: number): Buffer => {
    const h = Buffer.alloc(512);
    const put = (s: string, off: number, len: number): void => {
      h.write(s, off, Math.min(len, Buffer.byteLength(s)), 'latin1');
    };
    const oct = (n: number, len: number): string => `${n.toString(8).padStart(len - 1, '0')}\0`;
    put(e.name, 0, 100);
    put(oct(0o755, 8), 100, 8);
    put(oct(0, 8), 108, 8);
    put(oct(0, 8), 116, 8);
    put(oct(size, 12), 124, 12);
    put(oct(1700000000, 12), 136, 12);
    h.fill(0x20, 148, 156);
    put(e.type ?? '0', 156, 1);
    put(e.link ?? '', 157, 100);
    put('ustar\0', 257, 6);
    put('00', 263, 2);
    let sum = 0;
    for (const b of h) sum += b;
    put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
    return h;
  };
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.type && e.type !== '0' ? '' : (e.data ?? ''));
    parts.push(header(e, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
};
