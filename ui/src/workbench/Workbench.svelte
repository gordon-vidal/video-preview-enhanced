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
    { id: 'spotlight', label: 'Spotlight' },
    { id: 'adding', label: 'Adding' },
    { id: 'rail', label: 'FolderRail' },
    { id: 'settings', label: 'Settings' },
    { id: 'transcoding', label: 'Transcoding' },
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

  let theme = $state<Theme>('vscode-dark');
  let width = $state<Width>(embedded ? '700' : '1100');
  let error = $state<LifecycleError | null>(null);
  let log = $state<readonly string[]>([]);
  let scopesMode = $state<'off' | 'float' | 'dock'>('off');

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

  function run(id: ScenarioId): void {
    error = id === 'error' ? ERROR : null;
    transcode.setActive(id === 'transcoding');
    tracks.setMulti(id === 'tracks');
    session.scenario(id === 'transcoding' || id === 'tracks' ? 'single' : id);
  }

  const SCOPES_OPTS = [
    { value: 'off', label: 'Scopes: Off' },
    { value: 'float', label: 'Float HUD' },
    { value: 'dock', label: 'Bottom Dock' },
  ] as const;

  const extraQuickActions = [
    { id: 'scopes-float', group: 'Inspect', shortcut: 'W', label: 'Scopes (Floating HUD)', run: () => { scopesMode = scopesMode === 'float' ? 'off' : 'float'; } },
    { id: 'scopes-dock', group: 'Inspect', label: 'Scopes (Bottom Dock)', run: () => { scopesMode = scopesMode === 'dock' ? 'off' : 'dock'; } },
  ] as const;

  const extraTools = [
    { id: 'pixel-inspector', label: 'Pixel Inspector', shortcut: 'P', run: () => session.execute({ type: 'showToast', text: 'Pixel Inspector toggled [P]', ms: 1200 }) },
    { id: 'scopes-float', label: 'Scopes (Float)', shortcut: 'W', run: () => { scopesMode = scopesMode === 'float' ? 'off' : 'float'; } },
    { id: 'scopes-dock', label: 'Scopes (Dock)', run: () => { scopesMode = scopesMode === 'dock' ? 'off' : 'dock'; } },
    { id: 'stats', label: 'Video Stats', shortcut: 'S', run: () => session.execute({ type: 'showToast', text: 'Stats overlay toggled [S]', ms: 1200 }) },
  ] as const;

  const player: Attachment<HTMLElement> = (root) => {
    const scope = new MountLifetime({
      setTimeout: (callback, ms) => window.setTimeout(callback, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
    });
    const handle = createSvelteMount({
      folder, subtitles, tracks, transcode, error, extraQuickActions, extraTools, onAction: (id) => write(`action ${id}`),
    })({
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

<div class={[
  'flex flex-col gap-2 font-sans text-[12px] text-fg',
  embedded ? 'vpe-theme-vscode-dark' : 'vpe-theme-web-dark min-h-screen bg-bg p-4 text-[13px]',
]}>
  <header class="flex flex-wrap items-center gap-2">
    {#if !embedded}<h1 class="m-0 text-[15px] font-semibold">VPE UI workbench</h1>{/if}
    <SegmentedControl label="Theme" value={theme} options={THEMES} onChange={(next) => { theme = next; }} />
    <SegmentedControl label="Width" value={width} options={WIDTHS} onChange={(next) => { width = next; }} />
    <SegmentedControl label="Scopes preview" value={scopesMode} options={SCOPES_OPTS} onChange={(next) => { scopesMode = next; }} />
  </header>
  <nav aria-label="Scenarios" class="flex flex-wrap gap-1.5">
    {#each SCENARIOS as scenario (scenario.id)}
      <Button onclick={() => run(scenario.id)}>{scenario.label}</Button>
    {/each}
  </nav>
  <div class="flex min-h-0 flex-wrap items-start gap-3">
    <div class={[`vpe-theme-${theme}`, FRAME[width], 'relative box-border flex max-w-full flex-col overflow-hidden rounded-card border border-divider bg-bg']}>
      <div class="min-h-0 flex-1" {@attach player}></div>
      {#if scopesMode === 'float'}
        <div
          data-scopes-preview="float"
          class="vpe-card pointer-events-auto absolute right-2 bottom-[62px] z-[8] flex w-[184px] flex-col gap-1 p-1.5 font-mono text-[10px] shadow-low"
        >
          <div class="flex items-center justify-between text-dim">
            <span>Waveform · Luma</span>
            <button type="button" onclick={() => { scopesMode = 'off'; }} class="cursor-pointer border-0 bg-transparent px-1 text-fg">×</button>
          </div>
          <svg viewBox="0 0 170 52" class="h-[52px] w-full rounded-[3px] bg-bg/80">
            <path d="M0 42 Q25 14 55 28 T110 18 T170 30" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.85" />
            <path d="M0 36 Q35 28 70 16 T135 34 T170 22" fill="none" stroke="currentColor" stroke-width="1" opacity="0.4" />
          </svg>
        </div>
      {:else if scopesMode === 'dock'}
        <div
          data-scopes-preview="dock"
          class="flex h-[84px] shrink-0 flex-col gap-1 border-t border-divider bg-(--vpe-widget-bg,var(--vpe-bg)) px-2.5 py-1.5 font-mono text-[10px]"
        >
          <div class="flex items-center justify-between text-dim">
            <span>Analysis Dock · Waveform | Vectorscope | Packet X-ray</span>
            <button type="button" onclick={() => { scopesMode = 'off'; }} class="cursor-pointer border-0 bg-transparent px-1 text-fg">×</button>
          </div>
          <svg viewBox="0 0 400 50" preserveAspectRatio="none" class="h-[50px] w-full rounded-[3px] bg-bg/80">
            <path d="M0 40 Q60 12 120 26 T240 16 T400 28" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.85" />
            <path d="M0 34 Q80 26 160 14 T310 32 T400 20" fill="none" stroke="currentColor" stroke-width="1" opacity="0.4" />
          </svg>
        </div>
      {/if}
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
