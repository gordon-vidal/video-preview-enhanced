<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import { keepKeysLocal } from '../lib/keys';

  interface Props extends Omit<HTMLButtonAttributes, 'children'> {
    /** primary: the one main action of a surface, in VS Code's button colour. */
    variant?: 'secondary' | 'primary';
    /** sm: 24px, on the picture (notices, error card); md: 28px, in panels. */
    size?: 'sm' | 'md';
    children: Snippet;
  }

  let {
    variant = 'secondary', size = 'md', children, class: className, type = 'button', onkeydown, ...rest
  }: Props = $props();

  const keepActivation = keepKeysLocal([' ', 'Enter']);
</script>

<button
  {type}
  data-variant={variant}
  class={[
    'vpe-focus-ring m-0 box-border inline-flex shrink-0 cursor-pointer appearance-none items-center justify-center gap-1',
    'rounded-btn border px-3 py-0 font-sans text-[12px] leading-none font-normal whitespace-nowrap',
    'disabled:cursor-default disabled:opacity-40',
    size === 'sm' ? 'h-[24px]' : 'h-[28px]',
    variant === 'primary'
      ? 'border-transparent bg-(--vpe-button-bg) text-(--vpe-button-fg) enabled:hover:bg-(--vpe-button-hover-bg)'
      : 'border-bd-subtle bg-transparent text-[inherit] enabled:hover:bg-hover aria-pressed:border-bd-active aria-pressed:bg-hover',
    className,
  ]}
  {...rest}
  onkeydown={(event) => {
    keepActivation(event);
    onkeydown?.(event);
  }}
>
  {@render children()}
</button>
