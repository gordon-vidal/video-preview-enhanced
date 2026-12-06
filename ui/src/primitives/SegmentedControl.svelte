<script lang="ts" generics="T extends string">
  import { ToggleGroup } from 'bits-ui';
  import { ARROW_KEYS, EDGE_KEYS, keepKeysLocal } from '../lib/keys';

  interface Option {
    readonly value: T;
    readonly label: string;
    readonly disabled?: boolean;
  }

  interface Props {
    value: T;
    options: readonly Option[];
    label: string;
    onChange?: (value: T) => void;
  }

  let { value = $bindable(), options, label, onChange }: Props = $props();

  const keepSegmentKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS, ' ', 'Enter']);

  function pick(next: string): void {
    const option = options.find((o) => o.value === next);
    if (!option || option.disabled || option.value === value) return;
    value = option.value;
    onChange?.(option.value);
  }
</script>

<!-- A segmented control always has one choice: pressing the active segment keeps it. -->
<ToggleGroup.Root
  type="single"
  bind:value={() => value, pick}
  aria-label={label}
  onkeydown={keepSegmentKeys}
  class="box-border inline-flex h-[30px] items-stretch gap-px rounded-btn border border-bd-subtle p-px"
>
  {#each options as option (option.value)}
    <ToggleGroup.Item
      value={option.value}
      disabled={option.disabled}
      class={[
        'vpe-focus-ring inline-flex min-w-[30px] cursor-pointer appearance-none items-center justify-center rounded-[3px]',
        'border-0 bg-transparent px-2 py-0',
        'font-sans text-[12px] text-dim hover:bg-hover hover:text-fg',
        'data-[state=on]:bg-hover data-[state=on]:text-fg disabled:cursor-default disabled:opacity-40',
      ]}
    >
      {option.label}
    </ToggleGroup.Item>
  {/each}
</ToggleGroup.Root>
