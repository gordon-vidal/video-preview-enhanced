<script lang="ts">
  import ArrowLeftRight from '@lucide/svelte/icons/arrow-left-right';
  import Columns2 from '@lucide/svelte/icons/columns-2';
  import LogOut from '@lucide/svelte/icons/log-out';
  import PanelRight from '@lucide/svelte/icons/panel-right';
  import { ICON_SIZE } from '../lib/icons';
  import { keepKeysLocal } from '../lib/keys';
  import type { ISessionController, LayoutMode, SessionCommand } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import Popover from '../primitives/Popover.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';
  import Switch from '../primitives/Switch.svelte';

  interface Props {
    session: ISessionController;
    open?: boolean;
  }

  let { session, open = $bindable(false) }: Props = $props();

  const keepActivation = keepKeysLocal([' ', 'Enter']);
  const layout = $derived(fromSignal(session.layout));
  const count = $derived(layout.current.tiles.length);
  const pair = $derived(count === 2);
  const layouts = $derived<readonly { value: LayoutMode; label: string; disabled?: boolean }[]>([
    { value: 'split', label: 'Split', disabled: !pair },
    { value: 'grid', label: 'Grid' },
    { value: 'spotlight', label: 'Spotlight' },
  ]);

  function act(command: SessionCommand, close: boolean): void {
    session.execute(command);
    if (close) open = false;
  }

  const rowClass = [
    'vpe-focus-ring box-border grid h-[30px] w-full cursor-pointer appearance-none grid-cols-[16px_1fr_auto] items-center',
    'gap-2 rounded-btn border-0 bg-transparent px-2 text-left font-sans text-[13px] text-panel-fg',
    'hover:bg-row-hover disabled:cursor-default disabled:opacity-40',
  ];
</script>

<Popover bind:open label="Compare options" side="top" align="center">
  {#snippet icon()}
    <Columns2 size={ICON_SIZE} />
    <span data-compare-count class="font-sans text-[12px] tabular-nums">{count}</span>
  {/snippet}
  <div class="flex w-[240px] max-w-full flex-col gap-2">
    <SegmentedControl
      label="Compare layout"
      value={layout.current.layout}
      options={layouts}
      onChange={(next) => session.execute({ type: 'setLayout', layout: next })}
    />
    <Switch
      label="Edit sync offsets"
      checked={layout.current.syncMode}
      onChange={() => session.execute({ type: 'toggleSyncMode' })}
    />
    <div class="h-px bg-sep" role="separator"></div>
    <div class="flex flex-col">
      <button type="button" class={rowClass} disabled={!pair} onkeydown={keepActivation}
        onclick={() => act({ type: 'swapSides' }, false)}>
        <ArrowLeftRight size={ICON_SIZE} aria-hidden="true" />
        <span class="truncate">Swap</span>
        <kbd class="font-mono text-[11px] text-dim">X</kbd>
      </button>
      <button type="button" class={rowClass} onkeydown={keepActivation}
        onclick={() => act({ type: 'openPanel', panel: 'compare' }, true)}>
        <PanelRight size={ICON_SIZE} aria-hidden="true" />
        <span class="truncate">Compare panel</span>
        <span></span>
      </button>
      <button type="button" class={rowClass} onkeydown={keepActivation}
        onclick={() => act({ type: 'leaveCompare' }, true)}>
        <LogOut size={ICON_SIZE} aria-hidden="true" />
        <span class="truncate">Exit compare</span>
        <span></span>
      </button>
    </div>
  </div>
</Popover>
