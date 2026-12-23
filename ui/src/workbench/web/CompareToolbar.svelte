<script lang="ts">
  import ArrowLeftRight from '@lucide/svelte/icons/arrow-left-right';
  import Volume2 from '@lucide/svelte/icons/volume-2';
  import { formatOffset } from '../../lib/offset';
  import type { ISessionController, LayoutMode, TileView } from '../../lib/session';
  import { fromSignal } from '../../lib/signal.svelte';
  import Button from '../../primitives/Button.svelte';
  import IconButton from '../../primitives/IconButton.svelte';
  import SegmentedControl from '../../primitives/SegmentedControl.svelte';

  interface Props {
    session: ISessionController;
    /** The clip that moves against the clock clip. */
    follower: TileView;
    aligning: boolean;
    /** Side by side needs a screen wider than high; the Compare sheet still offers it on others. */
    layouts: boolean;
    onAlign: () => void;
  }

  let { session, follower, aligning, layouts, onAlign }: Props = $props();

  const LAYOUTS: readonly { value: LayoutMode; label: string }[] = [
    { value: 'split', label: 'Split wipe' },
    { value: 'grid', label: 'Side by side' },
  ];

  const layout = $derived(fromSignal(session.layout));
  const sounds = $derived(layout.current.tiles.map((t) => ({ value: t.clipId, label: t.letter })));
</script>

<div role="toolbar" aria-label="Compare" class="web-toolbar">
  {#if layouts}
    <SegmentedControl label="Layout" value={layout.current.layout} options={LAYOUTS}
      onChange={(next) => session.execute({ type: 'setLayout', layout: next })} />
  {/if}
  <span class="web-sound">
    <Volume2 size={16} aria-hidden="true" />
    <SegmentedControl label="Sound from" value={layout.current.soundId ?? ''} options={sounds}
      onChange={(clipId) => session.execute({ type: 'setSound', clipId })} />
  </span>
  <Button aria-pressed={aligning} onclick={onAlign}>
    Match frames<span data-offset-readout class="web-mono web-dim">{formatOffset(follower.offset)}</span>
  </Button>
  <span class="web-spacer"></span>
  <IconButton label="Swap A and B" onclick={() => session.execute({ type: 'swapSides' })}><ArrowLeftRight size={16} /></IconButton>
  {#if layouts}
    <Button onclick={() => session.execute({ type: 'leaveCompare' })}>Back to one clip</Button>
  {/if}
</div>
