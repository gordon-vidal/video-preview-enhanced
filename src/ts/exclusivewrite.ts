import { promises as fsp } from 'node:fs';

export type WriteOutcome = 'written' | 'exists';

/** The part of a vscode.Uri this module reads. */
export interface WriteUri {
  readonly scheme: string;
  readonly fsPath?: string;
  toString(): string;
}

/** The part of vscode.workspace.fs this module uses; `writeFileExclusive` is a test or remote-fs extra. */
export interface WorkspaceWriteFs {
  writeFile(uri: WriteUri, data: Uint8Array): PromiseLike<void>;
  writeFileExclusive?(uri: WriteUri, data: Uint8Array): PromiseLike<WriteOutcome>;
  stat?(uri: WriteUri): PromiseLike<unknown>;
}

export interface NodeWriteFs {
  writeFile(path: string, data: Uint8Array, options: { readonly flag: string }): Promise<void>;
}

export interface WriteNewOptions {
  readonly overwrite?: boolean;
  readonly nodeFs?: NodeWriteFs;
}

// vscode.workspace.fs has no O_EXCL: local files use 'wx'; other schemes serialize per URI and stat inside the lock.
const inFlight = new Map<string, Promise<unknown>>();

export function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = inFlight.get(key) ?? Promise.resolve();
  const run = prev.then(task, task);
  const tail: Promise<void> = run
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      if (inFlight.get(key) === tail) inFlight.delete(key);
    });
  inFlight.set(key, tail);
  return run;
}

const codeOf = (e: unknown): unknown =>
  typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
const isNotFound = (e: unknown): boolean => codeOf(e) === 'FileNotFound' || codeOf(e) === 'ENOENT';

export async function writeNew(
  wsFs: WorkspaceWriteFs,
  uri: WriteUri,
  data: Uint8Array,
  { overwrite = false, nodeFs = fsp }: WriteNewOptions = {},
): Promise<WriteOutcome> {
  if (overwrite) {
    await wsFs.writeFile(uri, data);
    return 'written';
  }
  if (typeof wsFs.writeFileExclusive === 'function') return wsFs.writeFileExclusive(uri, data);
  if (uri.scheme === 'file' && uri.fsPath) {
    try {
      await nodeFs.writeFile(uri.fsPath, data, { flag: 'wx' });
      return 'written';
    } catch (e) {
      if (codeOf(e) === 'EEXIST') return 'exists';
      throw e;
    }
  }
  return serialize(uri.toString(), async (): Promise<WriteOutcome> => {
    if (typeof wsFs.stat === 'function') {
      try {
        await wsFs.stat(uri);
        return 'exists';
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
    await wsFs.writeFile(uri, data);
    return 'written';
  });
}
