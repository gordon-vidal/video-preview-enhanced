const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
const ATTACHMENTS = 0x1941a469;
const VOID = 0xec;
/** The longest header one Void element can have: its ID and an 8-byte size. */
const VOID_HEADER_MAX = 9;

interface Element {
  readonly id: number;
  readonly at: number;
  /** Where its content starts. */
  readonly body: number;
  /** null: unknown, as a live recording writes it. */
  readonly size: number | null;
}

function elementAt(bytes: Uint8Array, at: number): Element | null {
  const idLength = Math.clz32(bytes[at] ?? 0) - 23;
  const sizeAt = at + idLength;
  const sizeLength = Math.clz32(bytes[sizeAt] ?? 0) - 23;
  if (idLength > 4 || sizeLength > 8 || sizeAt + sizeLength > bytes.length) return null;
  let id = 0;
  for (let i = at; i < sizeAt; i++) id = id * 256 + bytes[i]!;
  let size = bytes[sizeAt]! & (0xff >> sizeLength);
  let unknown = size === 0xff >> sizeLength;
  for (let i = sizeAt + 1; i < sizeAt + sizeLength; i++) {
    unknown &&= bytes[i] === 0xff;
    size = size * 256 + bytes[i]!;
  }
  return { id, at, body: sizeAt + sizeLength, size: unknown ? null : size };
}

function writeVoid(bytes: Uint8Array, at: number, header: number, size: number): void {
  bytes[at] = VOID;
  let rest = size;
  for (let i = at + header - 1; i > at; i--) {
    bytes[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  bytes[at + 1]! |= 0x80 >> (header - 2);
}

/**
 * Turns a Matroska file's attachments into a Void element of the same length, in the file's first bytes `head`: the
 * demuxer reads every attachment into memory on open, 25 MB of fonts in a common episode, and nothing here uses them.
 * Returns the bytes no longer read, 0 when there is nothing to skip.
 */
export function skipAttachments(head: Uint8Array): number {
  const ebml = elementAt(head, 0);
  if (ebml?.id !== EBML || ebml.size === null) return 0;
  const segment = elementAt(head, ebml.body + ebml.size);
  if (segment?.id !== SEGMENT) return 0;
  let at = segment.body;
  while (at < head.length) {
    const e = elementAt(head, at);
    if (!e || e.size === null || e.id === CLUSTER) return 0;
    if (e.id === ATTACHMENTS) {
      const header = e.body - e.at;
      const lead = header > VOID_HEADER_MAX ? Math.max(2, header - VOID_HEADER_MAX) : 0;
      if (lead) writeVoid(head, e.at, 2, lead - 2);
      writeVoid(head, e.at + lead, header - lead, e.size);
      return e.size;
    }
    at = e.body + e.size;
  }
  return 0;
}
