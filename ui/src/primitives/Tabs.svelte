<script lang="ts">
  import { Tabs } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { ARROW_KEYS, EDGE_KEYS, keepKeysLocal } from '../lib/keys';

  export interface TabItem {
    readonly id: string;
    readonly label: string;
    readonly disabled?: boolean;
  }

  interface Props {
    tabs: readonly TabItem[];
    /** The selected tab's id; '' until one is chosen, then the first enabled tab. */
    value?: string;
    /** Names the tab list. */
    label: string;
    /** The panel of the selected tab. */
    panel: Snippet<[string]>;
    class?: string;
  }

  let { tabs, value = $bindable(''), label, panel, class: className }: Props = $props();

  const keepTabKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS]);

  $effect(() => {
    if (!tabs.some((tab) => tab.id === value && !tab.disabled)) value = tabs.find((tab) => !tab.disabled)?.id ?? '';
  });
</script>

<Tabs.Root bind:value class={['flex min-w-0 flex-col gap-2 font-sans text-[12px]', className]}>
  <Tabs.List aria-label={label} onkeydown={keepTabKeys} class="flex shrink-0 gap-1 border-b border-sep">
    {#each tabs as tab (tab.id)}
      <Tabs.Trigger
        value={tab.id}
        disabled={tab.disabled}
        class={[
          'vpe-focus-ring -mb-px cursor-pointer rounded-t-btn border-0 border-b-2 border-transparent bg-transparent px-2.5 py-1',
          'font-sans text-[12px] text-dim hover:text-fg data-[state=active]:border-focus data-[state=active]:text-fg',
          'disabled:cursor-default disabled:opacity-40',
        ]}
      >{tab.label}</Tabs.Trigger>
    {/each}
  </Tabs.List>
  {#each tabs as tab (tab.id)}
    <Tabs.Content value={tab.id} class="min-w-0 outline-none">
      {#if value === tab.id}{@render panel(tab.id)}{/if}
    </Tabs.Content>
  {/each}
</Tabs.Root>
