import { LOCAL_KEY as PROMPT_LOCAL_KEY } from '../notices/ffmpeg-prompt';
import type { WalkthroughStep } from '../walkthrough';
import { EXT_ID, type Core } from './core';
import { fireAndLog } from '../best-effort';
import { setupStepArg } from './command-args';
import type { Notices } from './notices';

interface ContributedSetting {
  readonly default?: string;
  readonly enum?: readonly string[];
  readonly enumDescriptions?: readonly string[];
}

interface Contributes {
  readonly walkthroughs: readonly { readonly steps: readonly WalkthroughStep[] }[];
  readonly configuration:
    | { readonly properties?: Readonly<Record<string, ContributedSetting>> }
    | readonly { readonly properties?: Readonly<Record<string, ContributedSetting>> }[];
}

const contributesOf = (core: Core): Contributes =>
  (core.context.extension.packageJSON as { readonly contributes: Contributes }).contributes;

/** The setup walkthrough: opening it on a first start, its steps, and the transcode choice it offers. */
export class SetupGuide {
  constructor(
    private readonly core: Core,
    private readonly notices: () => Notices,
  ) {}

  openGuide(): Thenable<unknown> {
    return this.core.vscode.commands.executeCommand(
      'workbench.action.openWalkthrough',
      `${EXT_ID}#${this.core.modules.walkthrough.WALKTHROUGH_ID}`,
      false,
    );
  }

  maybeOpen(): void {
    const {
      vscode,
      state,
      log,
      modules: { walkthrough },
    } = this.core;
    const ctx = {
      opened: state.get(walkthrough.GUIDE_KEY),
      onboarding: state.get(PROMPT_LOCAL_KEY),
      openOnInstall: vscode.workspace.getConfiguration('workbench.welcomePage').get('walkthroughs.openOnInstall'),
    };
    if (!walkthrough.shouldOpenGuide(ctx)) return;
    fireAndLog(state.update(walkthrough.GUIDE_KEY, Date.now()), 'state update', log);
    log('first start: opening the setup guide');
    fireAndLog(vscode.commands.executeCommand('videoPreviewEnhanced.openSetupGuide'), 'setup guide', log);
  }

  async next(id: unknown, { skipped = true }: { readonly skipped?: boolean } = {}): Promise<void> {
    const {
      vscode,
      modules: { walkthrough },
    } = this.core;
    const done = setupStepArg(id);
    if (done === undefined) return;
    if ((done === 'ffmpeg' || done === 'remote') && skipped) await this.notices().ffmpegPrompt.decline();
    await vscode.commands.executeCommand('setContext', walkthrough.doneKey(done), true);
    const steps = contributesOf(this.core).walkthroughs[0]?.steps ?? [];
    const step = walkthrough.nextStep(steps, done, this.core.host().remoteName);
    if (!step) {
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      return;
    }
    await vscode.commands.executeCommand(
      'workbench.action.openWalkthrough',
      { category: `${EXT_ID}#${walkthrough.WALKTHROUGH_ID}`, step },
      false,
    );
  }

  async chooseTranscode(): Promise<void> {
    const { vscode } = this.core;
    // contributes.configuration may be one object or a list of them
    const groups = ([] as { readonly properties?: Readonly<Record<string, ContributedSetting>> }[]).concat(
      contributesOf(this.core).configuration,
    );
    const props = groups.reduce<Readonly<Record<string, ContributedSetting>>>(
      (all, g) => ({ ...all, ...g.properties }),
      {},
    );
    const spec = props['videoPreviewEnhanced.transcode'] ?? {};
    const now = vscode.workspace.getConfiguration('videoPreviewEnhanced').get('transcode', spec.default);
    const names: Readonly<Record<string, string>> = { auto: 'Auto (recommended)', always: 'Always', off: 'Off' };
    const label = (v: string | undefined): string => (v !== undefined && names[v]) || String(v);
    const pick = await vscode.window.showQuickPick(
      (spec.enum ?? []).map((v, i) => ({
        value: v,
        label: label(v),
        description: v === now ? 'current' : '',
        detail: spec.enumDescriptions?.[i],
      })),
      { title: 'Live transcode: when should a lighter copy be streamed?', placeHolder: `Now: ${label(now)}` },
    );
    if (!pick || pick.value === now) return;
    await vscode.workspace
      .getConfiguration('videoPreviewEnhanced')
      .update('transcode', pick.value, vscode.ConfigurationTarget.Global);
  }
}
