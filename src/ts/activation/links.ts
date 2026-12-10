import type * as vs from 'vscode';
import { isLocalVideo, type GotoTarget, type LinkUri } from '../framelink';
import { VIDEO_EXT, playerViewType } from '../open-video';
import type { UnifiedViewer } from '../viewer/ports';
import type { Core } from './core';
import { fileKey, type ViewerRegistry } from './viewer-registry';
import { fireAndLog } from '../best-effort';

const PENDING_GOTO_MS = 30e3; // a link's viewer normally opens within a second

export interface LinksDeps {
  readonly viewers: ViewerRegistry;
  readonly maxVideos: () => number;
  readonly openCompare: (uris: readonly vs.Uri[], o: { goto: GotoTarget | null }) => Promise<UnifiedViewer | null>;
}

/** vscode://…/open and /compare links (from a chat, a page, another window): local video files only. */
export class Links {
  private readonly pendingGoto = new Map<string, { readonly g: GotoTarget; readonly until: number }>();

  constructor(
    private readonly core: Core,
    private readonly deps: LinksDeps,
  ) {}

  /** The frame a link asked for, when this file's viewer is the one the link opened. */
  takeGoto(key: string): GotoTarget | null {
    const pending = this.pendingGoto.get(key);
    this.pendingGoto.delete(key);
    return pending && pending.until >= Date.now() ? pending.g : null;
  }

  private resolveTarget(rawTarget: LinkUri): { readonly target: vs.Uri } | { readonly error: string } {
    const target = this.core.links.localTarget(rawTarget) as vs.Uri | null;
    if (!target) {
      return {
        error: `Video Preview: this frame link is for ${rawTarget.authority || 'another machine'}. Open it in a window connected there.`,
      };
    }
    // Links come from anywhere (a chat, a web page): only video files on a real file
    // system, never a share on another machine (opening \\host\share reaches out to it).
    if (!isLocalVideo(target, VIDEO_EXT)) {
      this.core.log(`link refused: ${target.toString()}`);
      return { error: 'Video Preview: frame links only open video files (no network shares or other schemes).' };
    }
    return { target };
  }

  async openLink(link: vs.Uri): Promise<void> {
    const { vscode, log, links } = this.core;
    const { viewers } = this.deps;
    log(`link: ${link.toString(true)}`);
    if (link.path === '/compare') {
      const parsed = links.parseCompareLink(link.query);
      if (!parsed || parsed.targets.length < 2) {
        fireAndLog(
          vscode.window.showWarningMessage('Video Preview: a compare link needs at least two video files.'),
          'toast',
          log,
        );
        return;
      }
      const targets: vs.Uri[] = [];
      for (const raw of parsed.targets) {
        const r = this.resolveTarget(raw);
        if ('error' in r) {
          fireAndLog(vscode.window.showWarningMessage(r.error), 'toast', log);
          return;
        }
        targets.push(r.target);
      }
      const goto =
        parsed.goto || parsed.mode ? { ...(parsed.goto || {}), ...(parsed.mode ? { mode: parsed.mode } : {}) } : null;
      const keys = targets.slice(0, this.deps.maxVideos()).map(fileKey);
      const open = viewers
        .list()
        .find(
          (v) =>
            !v.disposed &&
            v.session.clips.length === keys.length &&
            v.session.clips.every((c, i) => c.uri && fileKey(c.uri) === keys[i]),
        );
      if (open) {
        open.panel.reveal?.();
        if (goto) open.goto(goto);
        return;
      }
      await this.deps.openCompare(targets, { goto });
      return;
    }
    if (link.path !== '/open') return;
    const parsed = links.parseLink(link.query);
    if (!parsed) {
      fireAndLog(vscode.window.showWarningMessage('Video Preview: the link names no file.'), 'toast', log);
      return;
    }
    const { goto: g } = parsed;
    const r = this.resolveTarget(parsed.target);
    if ('error' in r) {
      fireAndLog(vscode.window.showWarningMessage(r.error), 'toast', log);
      return;
    }
    const { target } = r;
    const key = target.with({ fragment: '' }).toString();
    const open = viewers.viewerOf(target);
    if (open) {
      open.panel.reveal?.();
      const c = open.session.clips.find((x) => x.uri && fileKey(x.uri) === fileKey(target));
      if (g) open.goto(g, c ? c.id : undefined);
      return;
    }
    const now = Date.now();
    for (const [k, p] of this.pendingGoto) if (p.until < now) this.pendingGoto.delete(k);
    // Only for the viewer this link opens: a file opened by hand later starts normally.
    if (g) this.pendingGoto.set(key, { g, until: now + PENDING_GOTO_MS });
    await vscode.commands.executeCommand('vscode.openWith', target, playerViewType(target));
  }
}
