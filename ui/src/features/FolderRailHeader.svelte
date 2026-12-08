<script lang="ts">
  import Folder from '@lucide/svelte/icons/folder';
  import LayoutGrid from '@lucide/svelte/icons/layout-grid';
  import List from '@lucide/svelte/icons/list';
  import PanelLeft from '@lucide/svelte/icons/panel-left';
  import PanelLeftClose from '@lucide/svelte/icons/panel-left-close';
  import PanelLeftOpen from '@lucide/svelte/icons/panel-left-open';
  import PanelRight from '@lucide/svelte/icons/panel-right';
  import PanelRightClose from '@lucide/svelte/icons/panel-right-close';
  import PanelRightOpen from '@lucide/svelte/icons/panel-right-open';
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
  import X from '@lucide/svelte/icons/x';
  import type { RailDock, RailSide, SidebarTab } from '../lib/folder';
  import type { ISessionController } from '../lib/session';
  import IconButton from '../primitives/IconButton.svelte';

  interface Props {
    session: ISessionController;
    showTools: boolean;
    toolsOnly: boolean;
    activeTab: SidebarTab;
    onPick: (tab: SidebarTab) => void;
    crumb: string;
    side: RailSide;
    dock: RailDock;
    mustFloat: boolean;
    grid: boolean;
    onClose: () => void;
  }

  let {
    session, showTools, toolsOnly, activeTab, onPick, crumb, side = $bindable(), dock: dockMode = $bindable(), mustFloat,
    grid, onClose,
  }: Props = $props();
</script>

<header class="flex h-[32px] min-w-0 shrink-0 items-center justify-between gap-1 border-b border-sep pb-1">
  {#if showTools}
    <div role="tablist" aria-label="Sidebar sections" class="flex min-w-0 items-center gap-1">
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'tools'}
        onclick={() => onPick('tools')}
        class={[
          'vpe-focus-ring inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1.5 rounded-btn border-0 px-2 font-sans text-[12px] whitespace-nowrap',
          activeTab === 'tools' ? 'bg-hover font-medium text-fg' : 'bg-transparent text-dim hover:bg-row-hover hover:text-fg',
        ]}
      >
        <SlidersHorizontal size={13} aria-hidden="true" />
        <span>Tools</span>
      </button>
      {#if !toolsOnly}
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === 'folder'}
        onclick={() => onPick('folder')}
        class={[
          'vpe-focus-ring inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1.5 rounded-btn border-0 px-2 font-sans text-[12px] whitespace-nowrap',
          activeTab === 'folder' ? 'bg-hover font-medium text-fg' : 'bg-transparent text-dim hover:bg-row-hover hover:text-fg',
        ]}
      >
        <Folder size={13} aria-hidden="true" />
        <span>Folder</span>
      </button>
      {/if}
    </div>
  {:else}
    <span class="min-w-0 flex-1 truncate px-1" title={crumb}>{crumb}</span>
  {/if}
  <div class="flex shrink-0 items-center gap-0.5">
    {#if showTools}
      <IconButton
        size="sm"
        label={side === 'right' ? 'Move sidebar to the left' : 'Move sidebar to the right'}
        onclick={() => { side = side === 'right' ? 'left' : 'right'; }}
      >
        {#if side === 'right'}<PanelLeft size={13} />{:else}<PanelRight size={13} />{/if}
      </IconButton>
      <IconButton
        size="sm"
        label={dockMode === 'float' ? 'Dock sidebar' : 'Float sidebar over video'}
        title={mustFloat ? 'Floating automatically (narrow pane)' : dockMode === 'float' ? 'Dock sidebar beside video' : 'Float sidebar over video'}
        pressed={dockMode === 'float'}
        onclick={() => { dockMode = dockMode === 'dock' ? 'float' : 'dock'; }}
      >
        {#if side === 'right'}
          {#if dockMode === 'float'}<PanelRightClose size={13} />{:else}<PanelRightOpen size={13} />{/if}
        {:else if dockMode === 'float'}<PanelLeftClose size={13} />{:else}<PanelLeftOpen size={13} />{/if}
      </IconButton>
    {:else}
      <IconButton size="sm" label={grid ? 'Show as list' : 'Show as grid'}
        onclick={() => session.execute({ type: 'setRailLayout', layout: grid ? 'list' : 'grid' })}>
        {#if grid}<List size={14} />{:else}<LayoutGrid size={14} />{/if}
      </IconButton>
    {/if}
    <IconButton
      size="md"
      label="Close folder"
      title="Close sidebar"
      class="h-[28px] min-w-[28px] bg-hover/35 px-1 text-fg hover:bg-hover [&_svg]:size-[18px]"
      onclick={() => onClose()}
    >
      <X size={18} strokeWidth={2.25} />
    </IconButton>
  </div>
</header>
