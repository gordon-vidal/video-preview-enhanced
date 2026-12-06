<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import './workbench.css';
  import type { Attachment } from 'svelte/attachments';
  import { MountLifetime } from '../../../media/ui/ViewShell';
  import type { LifecycleError } from '../features/LifecycleOverlay.svelte';
  import { createSvelteMount } from '../mount';
  import Button from '../primitives/Button.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';
  import { DemoSession, DemoSurfaces, demoFolder, demoPlatform, demoSubtitles, type ScenarioId } from './demo';

  type Theme = 'vscode-dark' | 'vscode-light' | 'vscode-hc' | 'web-dark' | 'web-light';
  type Width = '480' | '720' | '1100';

  const THEMES: readonly { value: Theme; label: string }[] = [
    { value: 'vscode-dark', label: 'VS Code Dark' },
    { value: 'vscode-light', label: 'VS Code Light' },
    { value: 'vscode-hc', label: 'VS Code HC' },
    { value: 'web-dark', label: 'Web Dark' },
    { value: 'web-light', label: 'Web Light' },
  ];
  const WIDTHS: readonly { value: Width; label: string }[] = [
    { value: '480', label: '480px' },
    { value: '720', label: '720px' },
    { value: '1100', label: '1100px' },
  ];
  const FRAME: Readonly<Record<Width, string>> = {
    480: 'w-[480px] h-[300px]',
    720: 'w-[720px] h-[420px]',
    1100: 'w-[1100px] h-[620px]',
  };
  const SCENARIOS: readonly { id: ScenarioId; label: string }[] = [
    { id: 'single', label: 'Single clip' },
    { id: 'split', label: '2-up Split' },
    { id: 'grid', label: '3-up Grid' },
    { id: 'spotlight', label: 'Spotlight' },
    { id: 'adding', label: 'Adding mode' },
    { id: 'rail', label: 'FolderRail' },
    { id: 'settings', label: 'Settings' },
    { id: 'compare', label: 'Compare Panel' },
    { id: 'shortcuts', label: 'Shortcuts' },
    { id: 'messages', label: 'Notice + Toast' },
    { id: 'error', label: 'Error card' },
  ];
  const ERROR: LifecycleError = {
    message: 'This video could not be opened.',
    detail: 'The built-in decoder does not support ProRes 4444 XQ.',
    action: { id: 'setupFfmpeg', label: 'Set up ffmpeg' },
    secondary: [{ id: 'retry', label: 'Retry' }],
  };

  let theme = $state<Theme>('vscode-dark');
  let width = $state<Width>('720');
  let error = $state<LifecycleError | null>(null);
  let log = $state<readonly string[]>([]);

  const write = (line: string): void => {
    log = [line, ...untrack(() => log)].slice(0, 40);
  };

  const session = new DemoSession(write);
  const surfaces = new DemoSurfaces(session);
  const platform = demoPlatform(write);
  const folder = demoFolder(write);
  const subtitles = demoSubtitles();

  function run(id: ScenarioId): void {
    error = id === 'error' ? ERROR : null;
    session.scenario(id);
  }

  const player: Attachment<HTMLElement> = (root) => {
    const scope = new MountLifetime({
      setTimeout: (callback, ms) => window.setTimeout(callback, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
    });
    const handle = createSvelteMount({ folder, subtitles, error, onAction: (id) => write(`action ${id}`) })({
      root, session, platform, surfaces, scope,
    });
    return () => {
      handle.dispose();
      scope.dispose();
    };
  };

  onDestroy(() => {
    surfaces.dispose();
    session.dispose();
  });
</script>

<div class="vpe-theme-web-dark flex min-h-screen flex-col gap-3 bg-bg p-4 font-sans text-[13px] text-fg">
  <header class="flex flex-wrap items-center gap-3">
    <h1 class="m-0 text-[15px] font-semibold">VPE UI workbench</h1>
    <SegmentedControl label="Theme" value={theme} options={THEMES} onChange={(next) => { theme = next; }} />
    <SegmentedControl label="Width" value={width} options={WIDTHS} onChange={(next) => { width = next; }} />
  </header>
  <nav aria-label="Scenarios" class="flex flex-wrap gap-2">
    {#each SCENARIOS as scenario (scenario.id)}
      <Button onclick={() => run(scenario.id)}>{scenario.label}</Button>
    {/each}
  </nav>
  <div class="flex min-h-0 flex-wrap items-start gap-4">
    <div class={[`vpe-theme-${theme}`, FRAME[width], 'box-border max-w-full overflow-hidden border border-divider bg-bg']}>
      <div class="size-full" {@attach player}></div>
    </div>
    <section aria-label="Commands" class="flex min-w-[240px] flex-1 flex-col gap-1">
      <h2 class="m-0 text-[12px] font-semibold text-dim">Commands and reports</h2>
      <ol class="m-0 max-h-[620px] list-none overflow-y-auto p-0 font-mono text-[11px] text-dim">
        {#each log as line, i (i)}<li class="truncate">{line}</li>{/each}
      </ol>
    </section>
  </div>
</div>
