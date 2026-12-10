import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serialize, writeNew } from '../../src/ts/exclusivewrite';
import type { NodeWriteFs, WorkspaceWriteFs, WriteUri } from '../../src/ts/exclusivewrite';

const fileUri = (fsPath: string): WriteUri => ({ scheme: 'file', fsPath, toString: () => `file:///${fsPath}` });
const virtualUri = (name: string): WriteUri => ({
  scheme: 'vscode-remote',
  toString: () => `vscode-remote://host/${name}`,
});
const notFound = (code = 'FileNotFound'): Error => Object.assign(new Error('nf'), { code });

const deferred = <T = void>(): { promise: Promise<T>; resolve: (v: T) => void } => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe('writeNew on a local file', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vpe_excl_'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const failingFs: WorkspaceWriteFs = {
    stat: async () => {
      throw notFound();
    },
    writeFile: async () => {
      throw new Error('the exclusive path must not use writeFile');
    },
  };

  it('creates a free name and refuses to overwrite it afterwards', async () => {
    const target = join(dir, 'fresh.png');
    expect(await writeNew(failingFs, fileUri(target), Uint8Array.of(2))).toBe('written');
    expect(await writeNew(failingFs, fileUri(target), Uint8Array.of(3))).toBe('exists');
    expect([...readFileSync(target)]).toEqual([2]);
  });

  it('keeps a file that appeared after the caller checked', async () => {
    const target = join(dir, 'raced.png');
    writeFileSync(target, 'theirs');
    expect(await writeNew(failingFs, fileUri(target), Uint8Array.of(1))).toBe('exists');
    expect(readFileSync(target, 'utf8')).toBe('theirs');
  });

  it('overwrites through the workspace fs when asked', async () => {
    const target = join(dir, 'approved.png');
    writeFileSync(target, 'old');
    const wsFs: WorkspaceWriteFs = {
      writeFile: async (u, d) => {
        writeFileSync(u.fsPath ?? '', d);
      },
    };
    expect(await writeNew(wsFs, fileUri(target), Uint8Array.of(7), { overwrite: true })).toBe('written');
    expect([...readFileSync(target)]).toEqual([7]);
  });

  it('propagates every error that is not EEXIST', async () => {
    mkdirSync(join(dir, 'sub'));
    await expect(writeNew(failingFs, fileUri(join(dir, 'missing', 'x.png')), Uint8Array.of(1))).rejects.toThrow(
      /ENOENT/,
    );
  });

  it('writes through the injected node fs with the wx flag', async () => {
    const calls: { path: string; flag: string }[] = [];
    const nodeFs: NodeWriteFs = {
      writeFile: async (path, _data, o) => {
        calls.push({ path, flag: o.flag });
      },
    };
    expect(await writeNew(failingFs, fileUri('/x/a.png'), Uint8Array.of(1), { nodeFs })).toBe('written');
    expect(calls).toEqual([{ path: '/x/a.png', flag: 'wx' }]);
  });

  it('maps an injected EEXIST to exists', async () => {
    const nodeFs: NodeWriteFs = {
      writeFile: async () => {
        throw Object.assign(new Error('x'), { code: 'EEXIST' });
      },
    };
    expect(await writeNew(failingFs, fileUri('/x/a.png'), Uint8Array.of(1), { nodeFs })).toBe('exists');
  });

  it('prefers the fs own exclusive write', async () => {
    const seen: string[] = [];
    const wsFs: WorkspaceWriteFs = {
      writeFile: async () => {
        throw new Error('unused');
      },
      writeFileExclusive: async (u) => {
        seen.push(u.toString());
        return 'exists';
      },
    };
    expect(await writeNew(wsFs, fileUri('/x/a.png'), Uint8Array.of(1))).toBe('exists');
    expect(seen).toEqual(['file:////x/a.png']);
  });

  it('serializes a file scheme without an fsPath like any other URI', async () => {
    const store = new Set<string>();
    const wsFs: WorkspaceWriteFs = {
      stat: async (u) => {
        if (!store.has(u.toString())) throw notFound();
        return {};
      },
      writeFile: async (u) => {
        store.add(u.toString());
      },
    };
    const uri: WriteUri = { scheme: 'file', toString: () => 'file://nopath' };
    expect(await writeNew(wsFs, uri, Uint8Array.of(1))).toBe('written');
    expect(await writeNew(wsFs, uri, Uint8Array.of(1))).toBe('exists');
  });
});

describe('writeNew on a non-file URI', () => {
  it('lets exactly one of several concurrent writers create the file, one at a time', async () => {
    const store = new Map<string, number>();
    let active = 0;
    let maxActive = 0;
    const tick = (): Promise<void> =>
      new Promise((r) => {
        setImmediate(r);
      });
    const wsFs: WorkspaceWriteFs = {
      stat: async (u) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await tick();
        active--;
        if (!store.has(u.toString())) throw notFound();
        return {};
      },
      writeFile: async (u, d) => {
        await tick();
        store.set(u.toString(), d[0] ?? -1);
      },
    };
    const uri = virtualUri('shot.png');
    const results = await Promise.all([1, 2, 3, 4].map((n) => writeNew(wsFs, uri, Uint8Array.of(n))));
    expect(results.filter((r) => r === 'written')).toHaveLength(1);
    expect(results.filter((r) => r === 'exists')).toHaveLength(3);
    expect(store.get(uri.toString())).toBe(1);
    expect(maxActive).toBe(1);
  });

  it('does not serialize different URIs against each other', async () => {
    const gate = deferred();
    const started: string[] = [];
    const wsFs: WorkspaceWriteFs = {
      stat: async (u) => {
        started.push(u.toString());
        await gate.promise;
        throw notFound();
      },
      writeFile: async () => undefined,
    };
    const both = Promise.all([
      writeNew(wsFs, virtualUri('a'), Uint8Array.of(1)),
      writeNew(wsFs, virtualUri('b'), Uint8Array.of(1)),
    ]);
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toHaveLength(2);
    gate.resolve();
    expect(await both).toEqual(['written', 'written']);
  });

  it('treats ENOENT like FileNotFound and rethrows other stat errors', async () => {
    const written: string[] = [];
    const ok: WorkspaceWriteFs = {
      stat: async () => {
        throw notFound('ENOENT');
      },
      writeFile: async (u) => {
        written.push(u.toString());
      },
    };
    expect(await writeNew(ok, virtualUri('enoent'), Uint8Array.of(1))).toBe('written');
    const denied: WorkspaceWriteFs = {
      stat: async () => {
        throw notFound('NoPermissions');
      },
      writeFile: async () => {
        throw new Error('unused');
      },
    };
    await expect(writeNew(denied, virtualUri('denied'), Uint8Array.of(1))).rejects.toThrow('nf');
    const odd: WorkspaceWriteFs = {
      stat: async () => {
        throw 'plain string';
      },
      writeFile: async () => {
        throw new Error('unused');
      },
    };
    await expect(writeNew(odd, virtualUri('odd'), Uint8Array.of(1))).rejects.toBe('plain string');
  });

  it('writes without checking when the fs cannot stat', async () => {
    const written: string[] = [];
    const wsFs: WorkspaceWriteFs = {
      writeFile: async (u) => {
        written.push(u.toString());
      },
    };
    expect(await writeNew(wsFs, virtualUri('nostat'), Uint8Array.of(1))).toBe('written');
    expect(written).toEqual(['vscode-remote://host/nostat']);
  });

  it('keeps the queue alive after a failed write', async () => {
    let calls = 0;
    const wsFs: WorkspaceWriteFs = {
      stat: async () => {
        throw notFound();
      },
      writeFile: async () => {
        if (++calls === 1) throw new Error('disk full');
      },
    };
    const uri = virtualUri('flaky');
    const first = writeNew(wsFs, uri, Uint8Array.of(1));
    const second = writeNew(wsFs, uri, Uint8Array.of(2));
    await expect(first).rejects.toThrow('disk full');
    expect(await second).toBe('written');
  });
});

describe('serialize', () => {
  it('runs tasks of one key in order and returns each result', async () => {
    const order: number[] = [];
    const gate = deferred();
    const a = serialize('k', async () => {
      await gate.promise;
      order.push(1);
      return 'a';
    });
    const b = serialize('k', async () => {
      order.push(2);
      return 'b';
    });
    gate.resolve();
    expect(await Promise.all([a, b])).toEqual(['a', 'b']);
    expect(order).toEqual([1, 2]);
  });

  it('runs the next task even when the previous one failed, and surfaces each outcome', async () => {
    const a = serialize('k2', async () => {
      throw new Error('boom');
    });
    const b = serialize('k2', async () => 'fine');
    await expect(a).rejects.toThrow('boom');
    expect(await b).toBe('fine');
  });

  it('forgets a key once its queue is idle', async () => {
    await serialize('k3', async () => 1);
    await Promise.resolve();
    const gate = deferred();
    const started: string[] = [];
    const run = serialize('k3', async () => {
      started.push('now');
      await gate.promise;
    });
    await Promise.resolve();
    expect(started).toEqual(['now']);
    gate.resolve();
    await run;
  });
});
