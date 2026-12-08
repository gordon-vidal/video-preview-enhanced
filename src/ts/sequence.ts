import * as fs from 'node:fs';
import * as path from 'node:path';

export interface ImageSequence {
  readonly dir: string;
  readonly name: string;
  readonly files: string[];
}

interface Numbered {
  readonly prefix: string;
  readonly digits: string;
  readonly ext: string;
}

export const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif|avif)$/i;
const NUMBERED = /^(.*?)(\d+)(\.[^.]+)$/;

function numbered(name: string): Numbered | null {
  const m = NUMBERED.exec(name);
  return m ? { prefix: m[1] ?? '', digits: m[2] ?? '', ext: m[3] ?? '' } : null;
}

function groupKey(name: string): string | null {
  const m = numbered(name);
  return m ? `${m.prefix}\u0000${m.ext.toLowerCase()}` : null;
}

export async function findSequence(target: string): Promise<ImageSequence | null> {
  const st = await fs.promises.stat(target);
  const dir = st.isDirectory() ? target : path.dirname(target);
  const names = (await fs.promises.readdir(dir)).filter((n) => IMAGE_EXT.test(n));
  const groups = new Map<string, string[]>();
  for (const n of names) {
    const k = groupKey(n);
    if (!k) continue;
    let group = groups.get(k);
    if (!group) {
      group = [];
      groups.set(k, group);
    }
    group.push(n);
  }
  let pick: string[] | null = null;
  if (st.isDirectory()) {
    for (const g of groups.values()) if (!pick || g.length > pick.length) pick = g;
  } else {
    const key = groupKey(path.basename(target));
    pick = (key !== null && groups.get(key)) || null;
  }
  if (!pick || pick.length < 2) return null;
  const num = (n: string): number => Number(numbered(n)?.digits);
  pick.sort((a, b) => num(a) - num(b));
  const first = numbered(pick[0] ?? '');
  if (!first) return null;
  return {
    dir,
    name: `${first.prefix}${'#'.repeat(first.digits.length)}${first.ext}`,
    files: pick.map((n) => path.join(dir, n)),
  };
}
