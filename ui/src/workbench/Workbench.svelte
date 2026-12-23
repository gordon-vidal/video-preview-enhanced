<script lang="ts">
  import { signal } from '@preact/signals-core';
  import { onDestroy, untrack } from 'svelte';
  import './workbench.css';
  import type { Attachment } from 'svelte/attachments';
  import { MountLifetime } from '../../../media/ui/ViewShell';
  import type { LifecycleError } from '../features/LifecycleOverlay.svelte';
  import type { OverlayTrack, PictureTiming } from '../lib/overlayTrack';
  import type { ClipId } from '../lib/session';
  import { createSvelteMount } from '../mount';
  import Button from '../primitives/Button.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';
  import { DemoSession, DemoSurfaces, demoFolder, demoPlatform, demoSubtitles, demoTracks, demoTranscode, type ScenarioId } from './demo';
  import { DemoInspection, demoMediaInfo, demoQuality, demoSourceActions } from './demoInspect';
  import { demoDetections } from './demoVision';
  import WebMock from './web/WebMock.svelte';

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
    { id: 'vision-qa', label: 'Vision QA' },
  ];
  const WEB_SCENARIOS: readonly { id: ScenarioId; label: string }[] = [
    { id: 'web-mobile', label: 'Web mobile' },
    { id: 'web-compare', label: 'Web compare' },
  ];
  const TIMINGS: readonly { value: PictureTiming; label: string }[] = [
    { value: 'source', label: 'Source timing' },
    { value: 'resampled', label: 'Live transcode timing' },
  ];
  /** `window` fills the real browser window, without the workbench around it: for a phone or a screenshot. */
  type Device = 'small' | 'phone' | 'large' | 'landscape' | 'desktop' | 'window';
  const DEVICES: readonly { value: Device; label: string; w?: number; h?: number }[] = [
    { value: 'small', label: '360×780', w: 360, h: 780 },
    { value: 'phone', label: '375×812', w: 375, h: 812 },
    { value: 'large', label: '430×932', w: 430, h: 932 },
    { value: 'landscape', label: '812×375', w: 812, h: 375 },
    { value: 'desktop', label: '1280×800 (mouse)', w: 1280, h: 800 },
    { value: 'window', label: 'This window' },
  ];
  const ERROR: LifecycleError = {
    message: 'This video could not be opened.',
    detail: 'The built-in decoder does not support ProRes 4444 XQ.',
    action: { id: 'setupFfmpeg', label: 'Set up ffmpeg' },
    secondary: [{ id: 'retry', label: 'Retry' }],
  };

  const bodyData = (key: string): string | undefined => (typeof document !== 'undefined' ? document.body?.dataset?.[key] : undefined);
  const initialTheme = THEMES.find((option) => option.value === bodyData('initialTheme'))?.value ?? 'vscode-dark';
  /** `#web-compare/desktop` opens a scenario on a device, in the dev server and in a generated mock-up alike. */
  const [hashScenario, hashDevice] = typeof location === 'undefined' ? [] : location.hash.slice(1).split('/');
  const initialScenario = [...SCENARIOS, ...WEB_SCENARIOS]
    .find((option) => option.id === (hashScenario || bodyData('initialScenario')))?.id ?? 'single';

  let theme = $state<Theme>(initialTheme);
  let width = $state<Width>(embedded ? '700' : '1100');
  let scenario = $state<ScenarioId>(initialScenario);
  let device = $state<Device>(DEVICES.find((option) => option.value === hashDevice)?.value ?? 'phone');
  const web = $derived(scenario === 'web-mobile' ? 'player' : scenario === 'web-compare' ? 'compare' : null);
  const webTheme = $derived(theme.endsWith('light') ? 'web-light' : 'web-dark');
  const screenSize = $derived(DEVICES.find((option) => option.value === device));
  const coarse = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches;
  const touch = $derived(device === 'window' ? coarse : device !== 'desktop');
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
  const NO_OVERLAYS: ReadonlyMap<ClipId, readonly OverlayTrack[]> = new Map();
  const overlays = signal(NO_OVERLAYS);
  let timing = $state<PictureTiming>('source');

  function setTiming(next: PictureTiming): void {
    timing = next;
    surfaces.setTiming(next);
  }

  function run(id: ScenarioId): void {
    scenario = id;
    if (id === 'web-mobile' || id === 'web-compare') return;
    error = id === 'error' ? ERROR : null;
    transcode.setActive(id === 'transcoding');
    tracks.setMulti(id === 'tracks');
    quality.setRemote(id === 'stream');
    surfaces.setUpright('clip-1', id === 'vision-qa');
    setTiming('source');
    overlays.value = id === 'vision-qa' ? demoDetections() : NO_OVERLAYS;
    session.scenario(id === 'transcoding' || id === 'tracks' || id === 'stream' ? 'single' : id);
  }

  run(initialScenario);

  const player: Attachment<HTMLElement> = (root) => {
    const scope = new MountLifetime({
      setTimeout: (callback, ms) => window.setTimeout(callback, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
    });
    const handle = createSvelteMount({
      folder, subtitles, tracks, transcode, error, inspection, mediaInfo, quality, sourceActions, overlays, onAction: (id) => write(`action ${id}`),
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

<!-- A generated mock-up has no viewport of its own: without this a phone lays the page out 980 px wide. -->
<svelte:head>
  {#if web && device === 'window'}<meta name="viewport" content="width=device-width, initial-scale=1" />{/if}
</svelte:head>

{#snippet webMock()}
  {#if web}
    {#key `${web} ${device}`}<WebMock page={web} {touch} log={write} />{/key}
  {/if}
{/snippet}

{#if web && device === 'window'}
  <div class={[`vpe-theme-${webTheme}`, 'fixed inset-0']}>{@render webMock()}</div>
{:else}
<div class={[
  'flex flex-col gap-2 font-sans text-[12px] text-fg',
  embedded ? 'vpe-theme-vscode-dark' : 'vpe-theme-web-dark min-h-screen bg-bg p-4 text-[13px]',
]}>
  <header class="flex flex-wrap items-center gap-2">
    {#if !embedded}<h1 class="m-0 text-[15px] font-semibold">VPE UI workbench</h1>{/if}
    <SegmentedControl label="Theme" value={theme} options={THEMES} onChange={(next) => { theme = next; }} />
    {#if web}
      <SegmentedControl label="Device" value={device} options={DEVICES} onChange={(next) => { device = next; }} />
    {:else}
      <SegmentedControl label="Width" value={width} options={WIDTHS} onChange={(next) => { width = next; }} />
    {/if}
    {#if scenario === 'vision-qa'}
      <SegmentedControl label="Picture timing" value={timing} options={TIMINGS} onChange={setTiming} />
    {/if}
  </header>
  <nav aria-label="Scenarios" class="flex flex-wrap gap-1.5">
    {#each [...SCENARIOS, ...WEB_SCENARIOS] as option (option.id)}
      <Button onclick={() => run(option.id)}>{option.label}</Button>
    {/each}
  </nav>
  <div class="flex min-h-0 flex-wrap items-start gap-3">
    {#if web}
      <div class={[`vpe-theme-${webTheme}`, 'relative box-content shrink-0 overflow-hidden rounded-card border border-divider bg-bg']}
        style:width="{screenSize?.w}px" style:height="{screenSize?.h}px">{@render webMock()}</div>
    {:else}
      <div class={[`vpe-theme-${theme}`, FRAME[width], 'relative box-border flex max-w-full flex-col overflow-hidden rounded-card border border-divider bg-bg']}>
        <div class="min-h-0 flex-1" {@attach player}></div>
      </div>
    {/if}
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
{/if}
