<script lang="ts">
  import { DropdownMenu } from 'bits-ui';
  import type { Snippet } from 'svelte';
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
</script>

<DropdownMenu.Root bind:open>
  <DropdownMenu.Trigger>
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
      class="vpe-card box-border z-50 min-w-[180px] p-1 font-sans text-[13px] outline-none"
    >
      {@render children()}
    </DropdownMenu.Content>
  </DropdownMenu.Portal>
</DropdownMenu.Root>
