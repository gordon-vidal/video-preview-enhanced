<script lang="ts">
  import { DropdownMenu } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { ARROW_KEYS, EDGE_KEYS, PAGE_KEYS, claimEscape, keepKeysLocal } from '../lib/keys';
  import { useOverlayHost } from '../lib/overlay';
  import IconButton from './IconButton.svelte';

  interface Props {
    open?: boolean;
    label: string;
    icon: Snippet;
    children: Snippet;
    side?: 'top' | 'right' | 'bottom' | 'left';
    align?: 'start' | 'center' | 'end';
  }

  let { open = $bindable(false), label, icon, children, side = 'top', align = 'start' }: Props = $props();

  const host = useOverlayHost();
  const keepMenuKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS, ...PAGE_KEYS, ' ', 'Enter']);
  const keepOpenKeys = keepKeysLocal(['ArrowUp', 'ArrowDown', ' ', 'Enter']);

  $effect(() => (open ? claimEscape(window) : undefined));
</script>

<DropdownMenu.Root bind:open>
  <DropdownMenu.Trigger onkeydown={keepOpenKeys}>
    {#snippet child({ props })}
      <IconButton {...props} {label}>{@render icon()}</IconButton>
    {/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Portal to={host.portalTarget}>
    <DropdownMenu.Content
      {side}
      {align}
      sideOffset={6}
      collisionPadding={8}
      collisionBoundary={host.collisionBoundary}
      aria-label={label}
      onkeydown={keepMenuKeys}
      class={[
        'vpe-card box-border z-50 min-w-[min(180px,var(--bits-floating-available-width))] overflow-auto p-1',
        'max-h-(--bits-floating-available-height) max-w-(--bits-floating-available-width) font-sans text-[13px] outline-none',
      ]}
    >
      {@render children()}
    </DropdownMenu.Content>
  </DropdownMenu.Portal>
</DropdownMenu.Root>
