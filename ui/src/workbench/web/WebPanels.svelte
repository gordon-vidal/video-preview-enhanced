<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import type { Snippet } from 'svelte';
  import ComparePanel from '../../features/ComparePanel.svelte';
  import FolderRailTools from '../../features/FolderRailTools.svelte';
  import SettingsPanel from '../../features/SettingsPanel.svelte';
  import type { PlaybackClockSnapshot } from '../../lib/clock';
  import type { InspectionPort } from '../../lib/inspect';
  import type { ISessionController } from '../../lib/session';
  import { fromSignal } from '../../lib/signal.svelte';
  import Panel from '../../primitives/Panel.svelte';
  import SegmentedControl from '../../primitives/SegmentedControl.svelte';
  import BottomSheet from './BottomSheet.svelte';
  import type { TouchControlId, TouchControls } from './controls.svelte';
  import TouchControl from './TouchControl.svelte';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
    inspection: InspectionPort;
    controls: TouchControls;
    /** Holds the panels in a sheet; without it they float over the stage as in the editor. */
    sheet: { readonly side: boolean; readonly height: number } | null;
    overflow: readonly TouchControlId[];
    /** What the page has no room for while the player fills the screen: the file slots. */
    files?: Snippet;
  }

  let { session, clock, inspection, controls, sheet, overflow, files }: Props = $props();

  type Page = 'settings' | 'compare' | 'inspect';
  const CAPTIONS: Readonly<Record<TouchControlId, string>> = {
    time: 'Time', step: 'Step', volume: 'Volume', full: 'Fullscreen', zoom: 'Zoom', speed: 'Speed', ruler: 'Ruler',
  };

  const layout = $derived(fromSignal(session.layout));
  const chrome = $derived(fromSignal(session.chrome));
  const panel = $derived(chrome.current.panel?.id ?? null);
  const comparing = $derived(layout.current.mode === 'compare');
  const pages = $derived<readonly { value: Page; label: string }[]>([
    { value: 'settings', label: 'Settings' },
    ...(comparing ? [{ value: 'compare' as const, label: 'Compare' }] : []),
    { value: 'inspect', label: 'Tools' },
  ]);

  let infoExpanded = $state(false);
  let compareExpanded = $state(false);
  let abExpanded = $state(true);
  const close = (): void => session.execute({ type: 'closePanel' });
</script>

{#snippet panels()}
  <SettingsPanel {session} />
  <ComparePanel {session} />
  <Panel open={panel === 'inspect'} label="Tools" class="w-[300px]" onClose={close}>
    <FolderRailTools {session} activeTab="tools" extraTools={[]} abActions={[]} {inspection}
      bind:infoExpanded bind:compareExpanded bind:abExpanded onFeedback={controls.feedback} />
  </Panel>
{/snippet}

{#if !sheet}
  {@render panels()}
{:else if panel}
  <BottomSheet side={sheet.side} height={sheet.height} onClose={close}>
    <SegmentedControl label="Sheet page" value={panel as Page} options={pages}
      onChange={(next) => session.execute({ type: 'openPanel', panel: next })} />
    {#if overflow.length}
      <div role="group" aria-label="More controls" class="web-more">
        {#each overflow as id (id)}
          <span class="web-more-item"><TouchControl {id} {session} {clock} {controls} /><span aria-hidden="true">{CAPTIONS[id]}</span></span>
        {/each}
      </div>
    {/if}
    {@render files?.()}
    {@render panels()}
  </BottomSheet>
{/if}
