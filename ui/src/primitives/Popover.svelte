<script lang="ts">
  import { Popover } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { claimEscape, keepKeysLocal } from '../lib/keys';
  import { useOverlayHost } from '../lib/overlay';
  import IconButton from './IconButton.svelte';

  type Side = 'top' | 'right' | 'bottom' | 'left';
  type Align = 'start' | 'center' | 'end';

  interface Props {
    open?: boolean;
    label: string;
    icon: Snippet;
    children: Snippet;
    dot?: boolean;
    side?: Side;
    align?: Align;
    class?: string;
  }

  let {
    open = $bindable(false), label, icon, children, dot = false, side = 'top', align = 'center', class: className,
  }: Props = $props();

  const host = useOverlayHost();
  const keepOpenKeys = keepKeysLocal([' ', 'Enter']);

  $effect(() => (open ? claimEscape(window) : undefined));
</script>

<Popover.Root bind:open>
  <Popover.Trigger onkeydown={keepOpenKeys}>
    {#snippet child({ props })}
      <IconButton {...props} {label} {dot}>{@render icon()}</IconButton>
    {/snippet}
  </Popover.Trigger>
  <Popover.Portal to={host.portalTarget}>
    <!-- trapFocus stays off: the player's hotkeys must keep working while a popover is open. -->
    <Popover.Content
      {side}
      {align}
      sideOffset={6}
      collisionPadding={8}
      collisionBoundary={host.collisionBoundary}
      trapFocus={false}
      aria-label={label}
      class={['vpe-card box-border z-50 overflow-auto p-2 font-sans text-[13px] outline-none',
        'max-h-(--bits-floating-available-height) max-w-(--bits-floating-available-width)', className]}
    >
      {@render children()}
    </Popover.Content>
  </Popover.Portal>
</Popover.Root>
