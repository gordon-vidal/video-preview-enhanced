<script lang="ts">
  import { ContextMenu, mergeProps } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { ARROW_KEYS, EDGE_KEYS, PAGE_KEYS, claimEscape, keepKeysLocal } from '../lib/keys';
  import { useOverlayHost } from '../lib/overlay';

  interface Props {
    open?: boolean;
    label: string;
    disabled?: boolean;
    /** The area a right-click opens the menu on; it keeps its own layout (the wrapper adds none). */
    children: Snippet;
    /** MenuRow children. */
    menu: Snippet;
    /** Runs on the right-click before the menu opens, for what the rows need to know about where it landed. */
    onOpenAt?: (event: MouseEvent) => void;
    class?: string;
  }

  let { open = $bindable(false), label, disabled = false, children, menu, onOpenAt, class: className }: Props = $props();

  const host = useOverlayHost();
  const keepMenuKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS, ...PAGE_KEYS, ' ', 'Enter']);

  $effect(() => (open ? claimEscape(window) : undefined));

  /** The stage's own context menu must not open under this one. */
  function onContextMenu(event: MouseEvent): void {
    if (disabled) return;
    event.stopPropagation();
    onOpenAt?.(event);
  }
</script>

<ContextMenu.Root bind:open>
  <ContextMenu.Trigger {disabled}>
    {#snippet child({ props })}
      <div
        {...mergeProps({ oncontextmenu: onContextMenu }, props)}
        class="contents"
      >
        {@render children()}
      </div>
    {/snippet}
  </ContextMenu.Trigger>
  <ContextMenu.Portal to={host.portalTarget}>
    <ContextMenu.Content
      collisionPadding={8}
      collisionBoundary={host.collisionBoundary}
      aria-label={label}
      onkeydown={keepMenuKeys}
      oncontextmenu={(event) => event.stopPropagation()}
      class={[
        'vpe-card z-context-menu box-border min-w-[min(176px,var(--bits-floating-available-width))] overflow-auto p-1',
        'max-h-(--bits-floating-available-height) max-w-(--bits-floating-available-width) font-sans text-[12px] outline-none',
        className,
      ]}
    >
      {@render menu()}
    </ContextMenu.Content>
  </ContextMenu.Portal>
</ContextMenu.Root>
