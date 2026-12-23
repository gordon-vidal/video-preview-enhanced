<script lang="ts">
  import FolderOpen from '@lucide/svelte/icons/folder-open';
  import X from '@lucide/svelte/icons/x';
  import type { TileView } from '../../lib/session';
  import Button from '../../primitives/Button.svelte';
  import IconButton from '../../primitives/IconButton.svelte';

  interface Props {
    /** "Clip A"; '' on the page that plays one file. */
    label: string;
    tile: TileView | undefined;
    disabled?: boolean;
    /** Leaves the slot; absent when the player would have nothing left to show. */
    onRemove?: () => void;
    onFile: (name: string) => void;
  }

  let { label, tile, disabled = false, onRemove, onFile }: Props = $props();

  let input = $state<HTMLInputElement>();
  let over = $state(false);
  const what = $derived(label || 'video');

  function take(files: FileList | null | undefined): void {
    const file = files?.[0];
    if (file && !disabled) onFile(file.name);
  }

  function onPick(): void {
    take(input?.files);
    if (input) input.value = '';
  }

  function onDrop(event: DragEvent): void {
    event.preventDefault();
    over = false;
    take(event.dataTransfer?.files);
  }
</script>

<div role="group" aria-label={label || 'Video file'} data-file-slot={tile ? 'loaded' : 'empty'} data-over={over ? '' : undefined}
  ondragover={(event) => { event.preventDefault(); over = !disabled; }} ondragleave={() => { over = false; }} ondrop={onDrop}
  class="web-slot">
  {#if tile}
    {#if label}<span aria-hidden="true" class="web-letter">{tile.letter}</span>{/if}
    <span class="web-slot-name" title={tile.name}>{tile.name}</span>
    <IconButton label="Replace {what}" onclick={() => input?.click()}><FolderOpen size={16} /></IconButton>
    {#if onRemove}<IconButton label="Remove {what}" onclick={onRemove}><X size={16} /></IconButton>{/if}
  {:else}
    <Button {disabled} variant={disabled ? 'secondary' : 'primary'} onclick={() => input?.click()}>
      <FolderOpen size={16} aria-hidden="true" />Choose {what}…
    </Button>
    <span class="web-dim">{disabled ? 'Choose clip A first' : 'or drop a file here'}</span>
  {/if}
  <input bind:this={input} type="file" accept="video/*,.mkv,.mov,.avi" hidden tabindex="-1" aria-label="File for {what}" onchange={onPick} />
</div>
