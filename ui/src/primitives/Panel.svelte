<script lang="ts">
  import X from '@lucide/svelte/icons/x';
  import type { Snippet } from 'svelte';
  import { ICON_SIZE } from '../lib/icons';
  import { ARROW_KEYS, EDGE_KEYS, PAGE_KEYS, claimEscape, keepKeysLocal } from '../lib/keys';
  import IconButton from './IconButton.svelte';

  interface Props {
    open: boolean;
    label: string;
    onClose: () => void;
    children: Snippet;
    class?: string;
  }

  let { open, label, onClose, children, class: className }: Props = $props();

  let panel = $state<HTMLElement>();
  const keepPanelKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS, ...PAGE_KEYS, ' ', 'Enter']);

  $effect(() => (open ? claimEscape(window) : undefined));

  $effect(() => {
    if (!open || !panel) return;
    const el = panel;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    el.focus({ preventScroll: true });
    return () => {
      const now = document.activeElement;
      const lost = !now || now === document.body || el.contains(now);
      if (lost && before?.isConnected) before.focus({ preventScroll: true });
    };
  });

  // claimEscape marked the key handled in the capture phase, so the player's document hotkeys skip it.
  function onWindowKey(event: KeyboardEvent): void {
    if (open && event.key === 'Escape') onClose();
  }
</script>

<svelte:window onkeydown={onWindowKey} />

{#if open}
  <div
    bind:this={panel}
    role="dialog"
    tabindex="-1"
    aria-label={label}
    onkeydown={keepPanelKeys}
    class={[
      'vpe-card absolute top-2 right-2 z-[7] box-border flex max-h-[calc(100%-16px)] max-w-[calc(100%-16px)] flex-col',
      'gap-2 overflow-x-hidden overflow-y-auto overscroll-contain p-3 font-sans text-[13px] outline-none',
      className,
    ]}
  >
    <header class="flex min-w-0 shrink-0 items-center justify-between gap-2">
      <h2 class="m-0 truncate text-[14px] font-normal">{label}</h2>
      <IconButton label="Close" onclick={onClose}><X size={ICON_SIZE} /></IconButton>
    </header>
    {@render children()}
  </div>
{/if}
