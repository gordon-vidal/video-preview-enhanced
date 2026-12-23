// A clip from a file (stat, rotation, the native / Live transcode decision) or from a URL or image sequence.
import * as crypto from 'node:crypto';
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import { sourceKindOf } from '../unified-session';
import type { ClipDecision, FileClip, NativeFor, ViewerClip, ViewerUri } from './ports';
import { messageOf } from '../activation/errors';

/** Schemes whose fsPath is the real file for this (workspace) extension host: local, WSL, Remote-SSH. */
const FS_SCHEMES = new Set(['file', 'vscode-remote']);

export const isViewable = (uri: unknown): uri is ViewerUri =>
  !!uri && typeof uri === 'object' && FS_SCHEMES.has(String((uri as { scheme?: unknown }).scheme));

export const fileKey = (uri: ViewerUri): string => uri.with({ query: '', fragment: '' }).toString();

const sha = (s: string): string => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

// No part of the path: the page never learns where a file is.
export const clipIdOf = (uri: ViewerUri, suffix = ''): string => `c${sha(fileKey(uri))}${suffix}`;

const positive = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;

export const isFileClip = (c: ViewerClip | null | undefined): c is FileClip =>
  !!c && sourceKindOf(c) === 'file' && !!c.fsPath && !!c.uri;

export interface PrepareDeps {
  readonly fs?: { stat(p: string): Promise<{ size: number; mtimeMs?: number }> };
  readonly rotationOf?: ((file: string) => Promise<number>) | undefined;
  readonly nativeFor?: NativeFor | null | undefined;
  readonly transport?: (() => string) | undefined;
  readonly log?: ((m: string) => void) | undefined;
  readonly streams?: boolean;
  readonly skipNative?: boolean;
  readonly compare?: boolean;
  /** What the measured link has for this video. */
  readonly linkKbps?: number | undefined;
}

export async function prepareClip(uri: ViewerUri, deps: PrepareDeps): Promise<FileClip> {
  const file = uri.fsPath;
  const fs = deps.fs || nodeFs.promises;
  const [st, rotation] = await Promise.all([fs.stat(file), deps.rotationOf ? deps.rotationOf(file).catch(() => 0) : 0]);
  let decision: ClipDecision | null | undefined = null;
  if (deps.nativeFor && !deps.skipNative) {
    try {
      const transport = deps.transport ? deps.transport() : 'message';
      decision = await deps.nativeFor(file, transport, null, {
        compare: !!deps.compare,
        ...(deps.linkKbps === undefined ? {} : { linkKbps: deps.linkKbps }),
      });
    } catch (e) {
      if (deps.log) deps.log(`native check failed for ${path.basename(file)}: ${messageOf(e)}`);
    }
  }
  const native = !!(decision && decision.tools && !decision.stream);
  const transcode = !!(decision && decision.tools && decision.stream && deps.streams);
  const video = decision?.probed?.video;
  return {
    id: clipIdOf(uri),
    uri,
    fsPath: file,
    label: path.basename(file),
    size: st.size,
    rotation: Number(rotation) || 0,
    ...(typeof st.mtimeMs === 'number' && Number.isFinite(st.mtimeMs) ? { mtime: st.mtimeMs } : {}),
    native: native || transcode,
    transcode,
    decision: (native || transcode) && decision ? decision : null,
    ...(decision?.previews ? { previews: decision.previews, hostPreviews: true } : {}),
    width: positive(video?.width),
    height: positive(video?.height),
    fps: positive(video?.fps),
    duration: positive(decision?.probed?.duration),
  };
}

// key only makes the id; it is never sent to the page.
export function sourceClip(kind: 'url' | 'sequence', key: string, more: Partial<ViewerClip> = {}): ViewerClip {
  return {
    size: 0,
    rotation: 0,
    native: true,
    decision: null,
    label: kind === 'url' ? 'video' : 'sequence',
    ...more,
    id: `${kind === 'url' ? 'u' : 's'}${sha(`${kind}:${key}`)}`,
    kind,
    sourceKind: kind,
    fsPath: '',
    uri: undefined,
  };
}
