<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import { keepKeysLocal } from '../lib/keys';

  interface Props extends Omit<HTMLButtonAttributes, 'children'> {
    label: string;
    pressed?: boolean;
    /** A quiet "mode is on" mark (Adding); never a filled accent button. */
    dot?: boolean;
    /** md: the 30 px bar button; sm: 24 px; xs: 20 px with a 12 px icon, for tile overlays. */
    size?: 'md' | 'sm' | 'xs';
    children: Snippet;
  }

  let { label, pressed, dot = false, size = 'md', children, class: className, type = 'button', onkeydown, ...rest }: Props = $props();

  const keepActivation = keepKeysLocal([' ', 'Enter']);

  const SIZES = {
    md: 'h-[30px] min-w-[30px] px-[7px] [&_svg]:size-4',
    sm: 'h-[24px] min-w-[24px] px-1 [&_svg]:size-4',
    xs: 'h-[20px] min-w-[20px] px-0.5 [&_svg]:size-3',
  } as const;
</script>

<button
  {type}
  aria-label={label}
  title={label}
  aria-pressed={pressed}
  data-pressed={pressed ? '' : undefined}
  class={[
    'vpe-focus-ring relative inline-flex shrink-0 cursor-pointer items-center justify-center',
    'gap-1 rounded-btn border border-transparent bg-transparent font-sans text-fg',
    'hover:bg-hover disabled:cursor-default disabled:opacity-40 [&_svg]:shrink-0',
    SIZES[size],
    'data-[pressed]:border-divider data-[pressed]:bg-hover data-[state=open]:bg-hover',
    className,
  ]}
  {...rest}
  onkeydown={(event) => {
    keepActivation(event);
    onkeydown?.(event);
  }}
>
  {@render children()}
  {#if dot}
    <span data-dot aria-hidden="true" class="pointer-events-none absolute top-[3px] right-[3px] size-[7px] rounded-full bg-focus"></span>
  {/if}
</button>
