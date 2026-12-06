<script lang="ts">
  import { Switch } from 'bits-ui';
  import { keepKeysLocal } from '../lib/keys';

  interface Props {
    checked?: boolean;
    label: string;
    description?: string;
    disabled?: boolean;
    onChange?: (checked: boolean) => void;
  }

  let { checked = $bindable(false), label, description, disabled = false, onChange }: Props = $props();

  const id = $props.id();
  const keepToggleKeys = keepKeysLocal([' ', 'Enter']);
</script>

<!-- The whole 30px row is the hit area; aria-labelledby keeps the description out of the name. -->
<label class="flex min-h-[30px] cursor-pointer items-center gap-2 font-sans text-[13px] text-fg has-disabled:cursor-default">
  <Switch.Root
    aria-labelledby="{id}-label"
    bind:checked
    {disabled}
    onCheckedChange={(next) => onChange?.(next)}
    onkeydown={keepToggleKeys}
    aria-describedby={description ? `${id}-desc` : undefined}
    class={[
      'vpe-focus-ring relative box-border inline-flex h-[18px] w-[32px] shrink-0 cursor-pointer appearance-none items-center',
      'rounded-[9px] p-0',
      'border border-bd-subtle bg-fill-subtle transition-colors data-[state=checked]:bg-bd-active',
      'disabled:cursor-default disabled:opacity-40',
    ]}
  >
    <Switch.Thumb
      class="pointer-events-none block size-[12px] translate-x-[2px] rounded-full bg-fg transition-transform data-[state=checked]:translate-x-[16px]"
    />
  </Switch.Root>
  <div class="flex flex-col">
    <span id="{id}-label">{label}</span>
    {#if description}
      <span id="{id}-desc" class="text-[12px] text-dim">{description}</span>
    {/if}
  </div>
</label>
