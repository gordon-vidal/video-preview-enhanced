<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import './workbench.css';
  import type { Attachment } from 'svelte/attachments';
  import { MountLifetime } from '../../../media/ui/ViewShell';
  import type { LifecycleError } from '../features/LifecycleOverlay.svelte';
  import { createSvelteMount } from '../mount';
  import Button from '../primitives/Button.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';
  import { DemoSession, DemoSurfaces, demoFolder, demoPlatform, demoSubtitles, demoTracks, demoTranscode, type ScenarioId } from './demo';
  import { DemoInspection, demoMediaInfo, demoQuality, demoSourceActions } from './demoInspect';

  type Theme = 'vscode-dark' | 'vscode-light' | 'vscode-hc' | 'web-dark' | 'web-light';
  type Width = '480' | '700' | '1100' | 'full';

  const embedded = typeof document !== 'undefined' && document.body?.dataset?.['embed'] === '1';

  const THEMES: readonly { value: Theme; label: string }[] = embedded
    ? [
        { value: 'vscode-dark', label: 'Dark' },
        { value: 'vscode-light', label: 'Light' },
        { value: 'vscode-hc', label: 'HC' },
      ]
    : [
        { value: 'vscode-dark', label: 'VS Code Dark' },
        { value: 'vscode-light', label: 'VS Code Light' },
        { value: 'vscode-hc', label: 'VS Code HC' },
        { value: 'web-dark', label: 'Web Dark' },
        { value: 'web-light', label: 'Web Light' },
      ];
  const WIDTHS: readonly { value: Width; label: string }[] = embedded
    ? [{ value: '480', label: '480px' }, { value: '700', label: '700px' }]
    : [{ value: '480', label: '480px' }, { value: '700', label: '720px' }, { value: '1100', label: '1100px' }, { value: 'full', label: 'Full' }];
  const FRAME: Readonly<Record<Width, string>> = {
    480: 'w-[480px] h-[300px]',
    700: 'w-[700px] h-[400px]',
    1100: 'w-[1100px] h-[620px]',
    full: 'w-full h-[760px]',
  };
  const SCENARIOS: readonly { id: ScenarioId; label: string }[] = [
    { id: 'single', label: 'Single clip' },
    { id: 'split', label: '2-up Split' },
    { id: 'grid', label: '3-up Grid' },
    { id: 'dense', label: '16-up Sync' },
    { id: 'spotlight', label: 'Spotlight' },
    { id: 'adding', label: 'Adding' },
    { id: 'rail', label: 'FolderRail' },
    { id: 'settings', label: 'Settings' },
    { id: 'transcoding', label: 'Transcoding' },
    { id: 'stream', label: 'Remote stream' },
    { id: 'tracks', label: 'Tracks & Subs' },
    { id: 'compare', label: 'Compare' },
    { id: 'shortcuts', label: 'Shortcuts' },
    { id: 'messages', label: 'Notice' },
    { id: 'error', label: 'Error card' },
  ];
  const ERROR: LifecycleError = {
    message: 'This video could not be opened.',
    detail: 'The built-in decoder does not support ProRes 4444 XQ.',
    action: { id: 'setupFfmpeg', label: 'Set up ffmpeg' },
    secondary: [{ id: 'retry', label: 'Retry' }],
  };

  const bodyData = (key: string): string | undefined => (typeof document !== 'undefined' ? document.body?.dataset?.[key] : undefined);
  const initialTheme = THEMES.find((option) => option.value === bodyData('initialTheme'))?.value ?? 'vscode-dark';
  const initialScenario = SCENARIOS.find((option) => option.id === bodyData('initialScenario'))?.id ?? 'single';

  let theme = $state<Theme>(initialTheme);
  let width = $state<Width>(embedded ? '700' : '1100');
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
  const tracks = demoTracks(session, write);
  const transcode = demoTranscode(session, write);
  const inspection = new DemoInspection(session, surfaces, write);
  const mediaInfo = demoMediaInfo(session, transcode.state, () => transcode.useOriginal(), write);
  const quality = demoQuality(write);
  const sourceActions = demoSourceActions(session, write);

  function run(id: ScenarioId): void {
    error = id === 'error' ? ERROR : null;
    transcode.setActive(id === 'transcoding');
    tracks.setMulti(id === 'tracks');
    quality.setRemote(id === 'stream');
    session.scenario(id === 'transcoding' || id === 'tracks' || id === 'stream' ? 'single' : id);
  }

  run(initialScenario);

  const player: Attachment<HTMLElement> = (root) => {
    const scope = new MountLifetime({
      setTimeout: (callback, ms) => window.setTimeout(callback, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
    });
    const handle = createSvelteMount({
      folder, subtitles, tracks, transcode, error, inspection, mediaInfo, quality, sourceActions, onAction: (id) => write(`action ${id}`),
    })({
      root, session, platform, surfaces, scope,
    });
    return () => {
      handle.dispose();
      scope.dispose();
    };
  };

  onDestroy(() => {
    inspection.dispose();
    surfaces.dispose();
    session.dispose();
  });
</script>

<div class={[
  'flex flex-col gap-2 font-sans text-[12px] text-fg',
  embedded ? 'vpe-theme-vscode-dark' : 'vpe-theme-web-dark min-h-screen bg-bg p-4 text-[13px]',
]}>
  <header class="flex flex-wrap items-center gap-2">
    {#if !embedded}<h1 class="m-0 text-[15px] font-semibold">VPE UI workbench</h1>{/if}
    <SegmentedControl label="Theme" value={theme} options={THEMES} onChange={(next) => { theme = next; }} />
    <SegmentedControl label="Width" value={width} options={WIDTHS} onChange={(next) => { width = next; }} />
  </header>
  <nav aria-label="Scenarios" class="flex flex-wrap gap-1.5">
    {#each SCENARIOS as scenario (scenario.id)}
      <Button onclick={() => run(scenario.id)}>{scenario.label}</Button>
    {/each}
  </nav>
  <div class="flex min-h-0 flex-wrap items-start gap-3">
    <div class={[`vpe-theme-${theme}`, FRAME[width], 'relative box-border flex max-w-full flex-col overflow-hidden rounded-card border border-divider bg-bg']}>
      <div class="min-h-0 flex-1" {@attach player}></div>
    </div>
    {#if !embedded}
      <section aria-label="Commands" class="flex min-w-[240px] flex-1 flex-col gap-1">
        <h2 class="m-0 text-[12px] font-semibold text-dim">Commands and reports</h2>
        <ol class="m-0 max-h-[620px] list-none overflow-y-auto p-0 font-mono text-[11px] text-dim">
          {#each log as line, i (i)}<li class="truncate">{line}</li>{/each}
        </ol>
      </section>
    {/if}
  </div>
</div>
