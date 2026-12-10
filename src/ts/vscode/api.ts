// The one place that bridges @types/vscode@1.82.0 and the host's structural ports.
import type * as vscode from 'vscode';
import type { ClipExportVscode } from '../clipexport';
import type { LinkVsCode, LinkWebview } from '../framelink';
import type { ViewerUri, WebviewPort } from '../viewer/ports';

export type Vscode = typeof vscode;

// @types/vscode@1.82.0 declares Thenable without PromiseLike's null callbacks (later versions extend PromiseLike);
// the API hands back real Promises, so the host's PromiseLike ports accept them.
declare global {
  interface Thenable<T> {
    then<R1 = T, R2 = never>(
      onfulfilled?: ((value: T) => R1 | PromiseLike<R1>) | null,
      onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
    ): PromiseLike<R1 | R2>;
  }
}

/** Clip and link URIs are the vscode.Uri objects this host made; the ports only see their structural view. */
export const toUri = (uri: ViewerUri): vscode.Uri => uri as vscode.Uri;

/** Test doubles of the API may lack tab groups (VS Code itself has them since 1.67). */
export function tabGroupsOf(api: Vscode): vscode.TabGroups | undefined {
  const window: Partial<Pick<Vscode['window'], 'tabGroups'>> = api.window;
  return window.tabGroups;
}

/** Test doubles may lack the event. */
export function onActiveEditorChange(api: Vscode): Vscode['window']['onDidChangeActiveTextEditor'] | undefined {
  const window: Partial<Pick<Vscode['window'], 'onDidChangeActiveTextEditor'>> = api.window;
  return window.onDidChangeActiveTextEditor;
}

/** Test doubles may lack workspace.fs.stat. */
export function statOf(api: Vscode): ((uri: vscode.Uri) => Thenable<vscode.FileStat>) | undefined {
  const fs: Partial<Pick<vscode.FileSystem, 'stat'>> = api.workspace.fs;
  return typeof fs.stat === 'function' ? fs.stat.bind(api.workspace.fs) : undefined;
}

export function symlinkType(api: Vscode): number {
  const types: Partial<Pick<Vscode['FileType'], 'SymbolicLink'>> = api.FileType;
  return types.SymbolicLink ?? 64;
}

/** env.remoteAuthority is proposed API (absent from the 1.82 types, throws when read without the proposal). */
interface ProposedEnv {
  readonly remoteAuthority?: string;
}

/** The link helpers' view: every read is live (tests switch remoteName after activation). */
export function linkApi(api: Vscode): LinkVsCode {
  const env = api.env as Vscode['env'] & ProposedEnv;
  return {
    get Uri() {
      return api.Uri;
    },
    env: {
      get uriScheme() {
        return api.env.uriScheme;
      },
      get remoteName() {
        return api.env.remoteName;
      },
      get remoteAuthority() {
        return env.remoteAuthority;
      },
    },
  };
}

/** Clip export passes back only the URIs the API gave it (its ExportUri is their structural view). */
export const clipExportApi = (api: Vscode): ClipExportVscode => api as unknown as ClipExportVscode;

/** Codicon tab icons for webview panels are newer than the 1.82 types (VS Code ignores what it cannot show). */
export function setPanelIcon(panel: vscode.WebviewPanel, icon: vscode.ThemeIcon): void {
  (panel as { iconPath?: unknown }).iconPath = icon;
}

/** A panel's webview is the API's Webview: the link helpers read the remote authority off its resource URIs. */
export const linkWebview = (webview: WebviewPort): LinkWebview => webview as unknown as LinkWebview;
