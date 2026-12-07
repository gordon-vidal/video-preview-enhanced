<script lang="ts">
  import Tabs from '../../src/primitives/Tabs.svelte';

  interface Props {
    value?: string;
  }

  let { value = $bindable('') }: Props = $props();

  const tabs = [
    { id: 'video', label: 'Video' },
    { id: 'audio', label: 'Audio' },
    { id: 'subs', label: 'Subtitles', disabled: true },
    { id: 'info', label: 'Info' },
  ];
</script>

<div class="vpe-theme-vscode-dark box-border w-[320px] bg-bg p-2 text-fg">
  <Tabs {tabs} bind:value label="Track kinds">
    {#snippet panel(id)}<p data-testid="panel">Panel {id}</p>{/snippet}
  </Tabs>
</div>
