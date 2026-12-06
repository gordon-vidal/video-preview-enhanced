<script lang="ts">
  import Check from '@lucide/svelte/icons/check';
  import { DropdownMenu } from 'bits-ui';
  import { ICON_SIZE } from '../lib/icons';

  interface Props {
    label: string;
    shortcut?: string;
    /** Set for a toggle row (menuitemcheckbox); leave undefined for a plain action. */
    checked?: boolean;
    disabled?: boolean;
    onSelect?: () => void;
  }

  let { label, shortcut, checked, disabled = false, onSelect }: Props = $props();

  const rowClass = [
    'box-border grid cursor-default grid-cols-[16px_1fr_auto] items-center gap-2 rounded-btn px-2 py-[5px] text-panel-fg',
    'outline-none select-none data-[highlighted]:bg-row-hover data-[disabled]:opacity-40',
    'focus-visible:outline-1 focus-visible:outline-focus',
  ];
</script>

{#snippet row(on: boolean)}
  <span class="flex items-center justify-center" aria-hidden="true">
    {#if on}<Check size={ICON_SIZE} />{/if}
  </span>
  <span class="truncate">{label}</span>
  <span class="font-mono text-[11px] text-dim">{shortcut ?? ''}</span>
{/snippet}

{#if checked === undefined}
  <DropdownMenu.Item class={rowClass} {disabled} onSelect={() => onSelect?.()}>
    {@render row(false)}
  </DropdownMenu.Item>
{:else}
  <DropdownMenu.CheckboxItem class={rowClass} {disabled} {checked} onCheckedChange={() => onSelect?.()}>
    {#snippet children({ checked: on })}
      {@render row(on)}
    {/snippet}
  </DropdownMenu.CheckboxItem>
{/if}
