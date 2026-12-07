<script lang="ts">
  import X from '@lucide/svelte/icons/x';
  import type { Snippet } from 'svelte';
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

  $effect(() => (open ? claimEscape(window, () => onClose()) : undefined));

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
</script>

{#if open}
  <div
    bind:this={panel}
    role="dialog"
    tabindex="-1"
    aria-label={label}
    data-vpe-panel
    onkeydown={keepPanelKeys}
    class={[
      'vpe-card absolute right-2 bottom-2 z-panel box-border flex max-h-[calc(100%-16px)] max-w-[calc(100%-16px)] flex-col',
      'gap-1.5 overflow-x-hidden overflow-y-auto overscroll-contain p-2.5 font-sans text-[12px] outline-none',
      className,
    ]}
  >
    <header class="flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-sep pb-1">
      <h2 class="m-0 truncate text-[13px] font-medium">{label}</h2>
      <IconButton label="Close" class="h-[24px] min-w-[24px] px-0" onclick={onClose}><X size={14} /></IconButton>
    </header>
    {@render children()}
  </div>
{/if}
