// Keep free of the vscode module: unit tests load it to check package.json and docs/agents.md stay in sync.

export const WALKTHROUGH_ID = 'videoPreviewEnhanced.setup';

export const AGENT_SNIPPET = [
  '## Video inspection links (VS Code)',
  '',
  'When you generate, transcode, or compare video files, include clickable `vscode://` links so I can inspect them directly in Video Preview Enhanced:',
  '',
  '- Single video (optional `frame` is 1-based, `t` is seconds):',
  '  `vscode://gordon-vidal.video-preview-enhanced/open?frame=<N>&file=<URL_ENCODED_ABS_PATH>`',
  '- Synced comparison of 2+ videos (optional `frame`, `t`, `mode=split|grid|spotlight`):',
  '  `vscode://gordon-vidal.video-preview-enhanced/compare?frame=<N>&mode=split&file=<URL_ENCODED_ABS_PATH_A>&file=<URL_ENCODED_ABS_PATH_B>`',
  '',
  'URL-encode every path (spaces, `#`, `?`, `&`, and Windows backslashes/colons). In a Remote-SSH or WSL workspace, use `uri=<URL_ENCODED_vscode-remote://...>` instead of `file=`.',
  '',
  'Use `vscode://` links in terminals, Markdown reports (Markdown Preview), and external apps. If a chat panel blocks `vscode://`, link directly to the video file or folder instead.',
].join('\n');

export const SKILL_COMMAND = 'npx skills add gordon-vidal/video-preview-enhanced --skill video-preview-links -g';

export const GUIDE_KEY = 'videoPreviewEnhanced.setupGuideOpened';

export interface GuideContext {
  readonly opened?: unknown;
  readonly onboarding?: unknown;
  readonly openOnInstall?: unknown;
}

// VS Code opens a walkthrough itself only after an install from the Extensions view (not VSIX, CLI, SSH or Sync).
export function shouldOpenGuide(ctx: GuideContext): boolean {
  return !ctx.opened && !ctx.onboarding && ctx.openOnInstall !== false;
}

// Only the when-clause shapes the walkthrough uses; throws on anything else so a new clause fails the unit test.
export function isShown(when: string | null | undefined, remoteName: string | undefined): boolean {
  if (!when) return true;
  return when.split('||').some((alt) =>
    alt.split('&&').every((term) => {
      const t = term.trim();
      if (t === '!remoteName') return !remoteName;
      if (t === 'remoteName') return !!remoteName;
      const m = /^remoteName\s*(==|!=)\s*'([^']*)'$/.exec(t);
      if (!m) throw new Error(`walkthrough: unsupported when-clause term "${t}"`);
      return (m[1] === '==') === (remoteName === m[2]);
    }),
  );
}

export interface WalkthroughStep {
  readonly id: string;
  readonly when?: string | null | undefined;
}

export function nextStep(steps: readonly WalkthroughStep[], id: string, remoteName: string | undefined): string | null {
  const at = steps.findIndex((s) => s.id === id);
  if (at < 0) return null;
  const next = steps.slice(at + 1).find((s) => isShown(s.when, remoteName));
  return next ? next.id : null;
}

export const doneKey = (id: string): string => `videoPreviewEnhanced.setupDone.${id}`;
