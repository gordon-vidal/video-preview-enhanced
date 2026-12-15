<script lang="ts">
  import Activity from '@lucide/svelte/icons/activity';
  import Crosshair from '@lucide/svelte/icons/crosshair';
  import Gauge from '@lucide/svelte/icons/gauge';
  import type { SidebarTab, SidebarToolAction } from '../lib/folder';
  import type { InspectionPort, MediaInfoControls, SourceActions } from '../lib/inspect';
  import type { ISessionController } from '../lib/session';
  import FolderRailAbLoop from './FolderRailAbLoop.svelte';
  import FolderRailCompare from './FolderRailCompare.svelte';
  import InspectSection from './inspect/InspectSection.svelte';
  import MediaInfoCard from './inspect/MediaInfoCard.svelte';
  import SourceSection from './inspect/SourceSection.svelte';

  interface Props {
    session: ISessionController;
    activeTab: SidebarTab;
    extraTools: readonly SidebarToolAction[];
    abActions: readonly SidebarToolAction[];
    inspection?: InspectionPort;
    mediaInfo?: MediaInfoControls;
    sourceActions?: SourceActions;
    infoExpanded: boolean;
    compareExpanded: boolean;
    abExpanded: boolean;
    onFeedback?: (label: string, shortcut?: string) => void;
  }

  let {
    session, activeTab, extraTools, abActions, inspection, mediaInfo, sourceActions, infoExpanded = $bindable(),
    compareExpanded = $bindable(), abExpanded = $bindable(), onFeedback,
  }: Props = $props();
</script>

<div role="tabpanel" aria-label="Tools" hidden={activeTab !== 'tools'}
  class={['min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-1', activeTab === 'tools' ? 'flex' : 'hidden']}>
  {#if mediaInfo}
    <MediaInfoCard info={mediaInfo} bind:expanded={infoExpanded} />
  {/if}
  <section aria-label={session.capabilities.maxVideos > 1 ? 'Compare' : 'Playback'} data-tools-compare class="flex flex-col gap-0.5">
    <div class="px-1.5 py-0.5 text-[11px] font-semibold tracking-wider text-dim uppercase">Playback</div>
    {#if session.capabilities.maxVideos > 1}
      <FolderRailCompare {session} bind:expanded={compareExpanded} {onFeedback} />
    {/if}

    <FolderRailAbLoop {session} bind:expanded={abExpanded} {abActions} {onFeedback} />
  </section>

  {#if inspection}
    <InspectSection {inspection} />
  {:else if extraTools.length}
    <section class="flex flex-col gap-0.5">
      <div class="px-1.5 py-0.5 text-[11px] font-semibold tracking-wider text-dim uppercase">Inspect</div>
      {#each extraTools as tool (tool.id)}
        <button
          type="button"
          onclick={tool.run}
          class={[
            'vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[12px] text-fg hover:bg-row-hover',
            tool.active ? 'border-bd-active bg-hover' : 'bg-transparent',
          ]}
        >
          <span class="flex items-center gap-1.5">
            {#if tool.id.includes('scope')}<Activity size={14} aria-hidden="true" />
            {:else if tool.id.includes('pixel')}<Crosshair size={14} aria-hidden="true" />
            {:else}<Gauge size={14} aria-hidden="true" />{/if}
            {tool.label}
          </span>
          {#if tool.shortcut}<kbd class="font-mono text-[11px] text-dim">{tool.shortcut}</kbd>{/if}
        </button>
      {/each}
    </section>
  {/if}
  {#if sourceActions}
    <SourceSection source={sourceActions} />
  {/if}
</div>
