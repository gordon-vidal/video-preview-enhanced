<script lang="ts">
  import Button from '../../src/primitives/Button.svelte';

  interface Props {
    theme?: string;
    onPress?: (name: string) => void;
  }

  let { theme = 'vpe-theme-vscode-dark', onPress }: Props = $props();
</script>

<div class={[theme, 'vpe-card flex gap-2 p-2']}>
  <Button size="sm" variant="primary" onclick={() => onPress?.('main')}>Set up ffmpeg</Button>
  <Button size="sm" onclick={() => onPress?.('later')}>Later</Button>
  <Button size="md" onclick={() => onPress?.('panel')}>Exit compare</Button>
  <Button size="md" disabled>Disabled</Button>
  <span data-testid="button-probe" class="bg-(--vpe-button-bg)"></span>
  <span data-testid="button-fg-probe" class="bg-(--vpe-button-fg)"></span>
</div>
