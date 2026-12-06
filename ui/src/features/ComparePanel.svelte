<script lang="ts">
  import ArrowLeftRight from '@lucide/svelte/icons/arrow-left-right';
  import Clock from '@lucide/svelte/icons/clock';
  import Maximize2 from '@lucide/svelte/icons/maximize-2';
  import Minus from '@lucide/svelte/icons/minus';
  import Plus from '@lucide/svelte/icons/plus';
  import Volume2 from '@lucide/svelte/icons/volume-2';
  import X from '@lucide/svelte/icons/x';
  import { ICON_SIZE } from '../lib/icons';
  import { describeOffset, formatOffset } from '../lib/offset';
  import type { ISessionController, LayoutMode } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import Button from '../primitives/Button.svelte';
  import IconButton from '../primitives/IconButton.svelte';
  import Panel from '../primitives/Panel.svelte';
  import PanelRow from '../primitives/PanelRow.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';
  import Switch from '../primitives/Switch.svelte';

  interface Props {
    session: ISessionController;
    /** Overrides the session's chrome.panel. */
    open?: boolean;
    /** Renders the controls in place (the sidebar's Tools tab) instead of as a floating panel. */
    inline?: boolean;
  }

  let { session, open, inline = false }: Props = $props();

  const layout = $derived(fromSignal(session.layout));
  const chrome = $derived(fromSignal(session.chrome));

  const tiles = $derived(layout.current.tiles);
  const pair = $derived(tiles.length === 2);
  const comparing = $derived(layout.current.mode === 'compare' && tiles.length > 1);
  const requested = $derived(open ?? chrome.current.panel?.id === 'compare');
  const shown = $derived(requested && comparing);
  const syncing = $derived(layout.current.syncMode);

  const adding = $derived(chrome.current.capture);
  const layouts = $derived<readonly { value: LayoutMode; label: string; disabled?: boolean }[]>([
    { value: 'split', label: 'Split', disabled: !pair },
    { value: 'grid', label: 'Grid' },
    { value: 'spotlight', label: 'Spotlight' },
  ]);

  const small = $derived(inline ? 'h-[24px] min-w-[24px] px-0 [&_svg]:size-[13px]' : undefined);

  // The session keeps the panel id when Compare ends (Exit, or removing down to one clip): close it once.
  $effect(() => {
    if (inline) return;
    if (!comparing && chrome.current.panel?.id === 'compare') session.execute({ type: 'closePanel' });
  });
</script>

{#snippet body()}
  <PanelRow label="Layout">
    <SegmentedControl label="Compare layout" value={layout.current.layout} options={layouts}
      onChange={(next) => session.execute({ type: 'setLayout', layout: next })} />
  </PanelRow>
  <div class="flex shrink-0 flex-wrap items-center gap-2">
    <Button disabled={!pair} aria-keyshortcuts="X" onclick={() => pair && session.execute({ type: 'swapSides' })}>
      <ArrowLeftRight size={ICON_SIZE} aria-hidden="true" />Swap
      <kbd class="font-mono text-[11px] text-dim">X</kbd>
    </Button>
  </div>
  <div class="shrink-0">
    <Switch label="Edit sync offsets" checked={syncing}
      onChange={() => session.execute({ type: 'toggleSyncMode' })} />
  </div>
  <div class="h-px shrink-0 bg-sep" role="separator"></div>
  <ul aria-label="Videos" class="m-0 flex shrink-0 list-none flex-col gap-1 p-0">
    {#each tiles as tile (tile.clipId)}
      <li data-tile={tile.clipId} class="flex min-w-0 flex-col gap-0.5">
        <div class="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" class="w-[2ch] shrink-0 text-center font-mono text-[11px] text-dim">{tile.letter}</span>
          <span class="min-w-0 flex-1 truncate" title={tile.name}>{tile.name}</span>
          {#if tile.isSpotlight}<span data-spotlight-mark class="shrink-0 text-[11px] text-dim">Spotlight</span>{/if}
          <IconButton label="Remove {tile.letter}" class={small}
            onclick={() => session.execute({ type: 'removeClip', clipId: tile.clipId })}>
            <X size={ICON_SIZE} />
          </IconButton>
        </div>
        <div class="flex min-w-0 flex-wrap items-center gap-0.5 pl-[calc(2ch+0.5rem)]">
          <IconButton label="Clock {tile.letter}" pressed={tile.isClock} class={small}
            onclick={() => session.execute({ type: 'setClock', clipId: tile.clipId })}>
            <Clock size={ICON_SIZE} />
          </IconButton>
          <IconButton label="Sound {tile.letter}" pressed={tile.isSound} class={small}
            onclick={() => session.execute({ type: 'setSound', clipId: tile.clipId })}>
            <Volume2 size={ICON_SIZE} />
          </IconButton>
          <IconButton label="Spotlight {tile.letter}" pressed={tile.isSpotlight} class={small}
            onclick={() => session.execute({ type: 'toggleEnlarge', clipId: tile.clipId })}>
            <Maximize2 size={ICON_SIZE} />
          </IconButton>
          {#if syncing}
            <div role="group" aria-label="Offset {tile.letter}" data-offset class="ml-auto flex shrink-0 items-center">
              <IconButton label="Earlier {tile.letter}" class={small}
                onclick={() => session.execute({ type: 'nudgeOffset', clipId: tile.clipId, direction: -1 })}>
                <Minus size={ICON_SIZE} />
              </IconButton>
              <span class="min-w-[5ch] text-center font-mono text-[11px] tabular-nums"
                aria-label={describeOffset(tile.offset)}>{formatOffset(tile.offset)}</span>
              <IconButton label="Later {tile.letter}" class={small}
                onclick={() => session.execute({ type: 'nudgeOffset', clipId: tile.clipId, direction: 1 })}>
                <Plus size={ICON_SIZE} />
              </IconButton>
            </div>
          {/if}
        </div>
      </li>
    {/each}
  </ul>
  <div class="h-px shrink-0 bg-sep" role="separator"></div>
  <div class="flex shrink-0 flex-wrap items-center gap-2">
    <Button aria-pressed={adding} disabled={!layout.current.canAdd && !adding}
      onclick={() => session.execute({ type: 'toggleCapture' })}>
      <Plus size={ICON_SIZE} aria-hidden="true" />Add videos
    </Button>
    <Button onclick={() => session.execute({ type: 'leaveCompare' })}>Exit compare</Button>
  </div>
{/snippet}

{#if inline}
  {#if comparing}
    <div data-compare-inline class="flex min-w-0 flex-col gap-2 text-[12px]">{@render body()}</div>
  {/if}
{:else}
  <Panel open={shown} label="Compare" class="w-[320px]" onClose={() => session.execute({ type: 'closePanel' })}>
    {@render body()}
  </Panel>
{/if}
