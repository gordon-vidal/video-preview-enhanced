import { describe, expect, it } from 'vitest';
import {
  AGENT_SNIPPET,
  GUIDE_KEY,
  SKILL_COMMAND,
  WALKTHROUGH_ID,
  doneKey,
  isShown,
  nextStep,
  shouldOpenGuide,
} from '../../src/ts/walkthrough';
import type { WalkthroughStep } from '../../src/ts/walkthrough';

describe('constants', () => {
  it('names the walkthrough and its state keys under the extension id', () => {
    expect(WALKTHROUGH_ID).toBe('videoPreviewEnhanced.setup');
    expect(GUIDE_KEY).toBe('videoPreviewEnhanced.setupGuideOpened');
  });

  it('keeps the agent snippet to the two link shapes and the skill command to the global install', () => {
    expect(AGENT_SNIPPET.startsWith('## Video inspection links (VS Code)')).toBe(true);
    expect(AGENT_SNIPPET).toContain('vscode://gordon-vidal.video-preview-enhanced/open?');
    expect(AGENT_SNIPPET).toContain('vscode://gordon-vidal.video-preview-enhanced/compare?');
    expect(AGENT_SNIPPET).toContain('uri=<URL_ENCODED_vscode-remote://...>');
    expect(SKILL_COMMAND).toBe('npx skills add gordon-vidal/video-preview-enhanced --skill video-preview-links -g');
  });
});

describe('shouldOpenGuide', () => {
  it('opens only when nothing opened it yet and VS Code does not do it on install', () => {
    expect(shouldOpenGuide({})).toBe(true);
    expect(shouldOpenGuide({ opened: false, onboarding: false, openOnInstall: true })).toBe(true);
    expect(shouldOpenGuide({ opened: true })).toBe(false);
    expect(shouldOpenGuide({ onboarding: true })).toBe(false);
    expect(shouldOpenGuide({ openOnInstall: false })).toBe(false);
  });

  it('treats an unset openOnInstall as on and any other value as on too', () => {
    expect(shouldOpenGuide({ openOnInstall: undefined })).toBe(true);
    expect(shouldOpenGuide({ openOnInstall: 0 })).toBe(true);
    expect(shouldOpenGuide({ openOnInstall: null })).toBe(true);
  });
});

describe('isShown', () => {
  it('shows a step without a when-clause everywhere', () => {
    expect(isShown(undefined, undefined)).toBe(true);
    expect(isShown(null, 'wsl')).toBe(true);
    expect(isShown('', 'ssh-remote')).toBe(true);
  });

  it('reads remoteName and !remoteName', () => {
    expect(isShown('!remoteName', undefined)).toBe(true);
    expect(isShown('!remoteName', 'wsl')).toBe(false);
    expect(isShown('remoteName', 'wsl')).toBe(true);
    expect(isShown('remoteName', undefined)).toBe(false);
  });

  it('reads == and != against a quoted remote name', () => {
    expect(isShown("remoteName == 'wsl'", 'wsl')).toBe(true);
    expect(isShown("remoteName == 'wsl'", 'ssh-remote')).toBe(false);
    expect(isShown("remoteName == 'wsl'", undefined)).toBe(false);
    expect(isShown("remoteName != 'wsl'", 'ssh-remote')).toBe(true);
    expect(isShown("remoteName != 'wsl'", undefined)).toBe(true);
    expect(isShown("remoteName != 'wsl'", 'wsl')).toBe(false);
    expect(isShown("remoteName == ''", undefined)).toBe(false);
  });

  it('binds && tighter than ||', () => {
    const when = "remoteName && remoteName != 'wsl' || !remoteName";
    expect(isShown(when, undefined)).toBe(true);
    expect(isShown(when, 'ssh-remote')).toBe(true);
    expect(isShown(when, 'wsl')).toBe(false);
    expect(isShown('!remoteName && remoteName', undefined)).toBe(false);
  });

  it('tolerates spaces around the terms', () => {
    expect(isShown("  !remoteName  ||  remoteName == 'wsl' ", 'wsl')).toBe(true);
  });

  it('throws on a clause shape the walkthrough does not use, so a new one fails a test', () => {
    expect(() => isShown('isWindows', undefined)).toThrow('walkthrough: unsupported when-clause term "isWindows"');
    expect(() => isShown('remoteName =~ /wsl/', undefined)).toThrow(/unsupported when-clause term/);
    expect(() => isShown('!remoteName && config.x', undefined)).toThrow(/unsupported when-clause term "config.x"/);
  });

  it('does not evaluate terms after a satisfied alternative', () => {
    expect(isShown('!remoteName || isWindows', undefined)).toBe(true);
    expect(() => isShown('remoteName || isWindows', undefined)).toThrow();
  });
});

describe('nextStep', () => {
  const steps: WalkthroughStep[] = [
    { id: 'a' },
    { id: 'b', when: 'remoteName' },
    { id: 'c', when: '!remoteName' },
    { id: 'd', when: null },
  ];

  it('answers the next step that is shown for this remote', () => {
    expect(nextStep(steps, 'a', undefined)).toBe('c');
    expect(nextStep(steps, 'a', 'wsl')).toBe('b');
    expect(nextStep(steps, 'b', 'wsl')).toBe('d');
    expect(nextStep(steps, 'c', undefined)).toBe('d');
  });

  it('answers null after the last shown step and for an unknown id', () => {
    expect(nextStep(steps, 'd', undefined)).toBeNull();
    expect(nextStep(steps, 'zzz', undefined)).toBeNull();
    expect(nextStep([], 'a', undefined)).toBeNull();
    expect(nextStep([{ id: 'x' }, { id: 'y', when: 'remoteName' }], 'x', undefined)).toBeNull();
  });
});

describe('doneKey', () => {
  it('builds the per-step state key', () => {
    expect(doneKey('ffmpeg')).toBe('videoPreviewEnhanced.setupDone.ffmpeg');
    expect(doneKey('')).toBe('videoPreviewEnhanced.setupDone.');
  });
});
