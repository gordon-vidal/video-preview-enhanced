<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import { keepKeysLocal } from '../lib/keys';

  interface Props extends Omit<HTMLButtonAttributes, 'children'> {
    label: string;
    pressed?: boolean;
    /** A quiet "mode is on" mark (Adding); never a filled accent button. */
    dot?: boolean;
    children: Snippet;
  }

  let { label, pressed, dot = false, children, class: className, type = 'button', onkeydown, ...rest }: Props = $props();

  const keepActivation = keepKeysLocal([' ', 'Enter']);
</script>

<button
  {type}
  aria-label={label}
  title={label}
  aria-pressed={pressed}
  data-pressed={pressed ? '' : undefined}
  class={[
    'vpe-focus-ring relative inline-flex h-[30px] min-w-[30px] shrink-0 cursor-pointer items-center justify-center',
    'gap-1 rounded-btn border border-transparent bg-transparent px-[7px] font-sans text-fg',
    'hover:bg-hover disabled:cursor-default disabled:opacity-40 [&_svg]:size-4 [&_svg]:shrink-0',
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
