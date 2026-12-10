import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export interface MachineIdSources {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Synchronous: a 33-byte file, read once per extension host. */
  readFile(path: string): string | undefined;
}

const ID_FILES = ['/etc/machine-id', '/var/lib/dbus/machine-id'];
const VALID = /^[0-9a-f]{32}$/i;

/** A short hash, never the raw id: it ends up in globalState keys. Undefined where there is none (then the hostname). */
export function machineId(src: MachineIdSources): string | undefined {
  if (src.platform !== 'linux') return undefined;
  const id = ID_FILES.map((f) => (src.readFile(f) ?? '').trim()).find((s) => VALID.test(s));
  const distro = src.env['WSL_DISTRO_NAME'] || '';
  if (!id && !distro) return undefined;
  return createHash('sha256')
    .update(`vpe-machine\0${(id ?? '').toLowerCase()}\0${distro}`)
    .digest('hex')
    .slice(0, 12);
}

export const nodeMachineIdSources = (env: NodeJS.ProcessEnv = process.env): MachineIdSources => ({
  platform: process.platform,
  env,
  readFile(path) {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  },
});
