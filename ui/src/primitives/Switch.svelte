<script lang="ts">
  import { Switch } from 'bits-ui';

  interface Props {
    checked?: boolean;
    label: string;
    description?: string;
    disabled?: boolean;
    onChange?: (checked: boolean) => void;
  }

  let { checked = $bindable(false), label, description, disabled = false, onChange }: Props = $props();

  const id = $props.id();
</script>

<div class="flex items-start gap-2 font-sans text-[13px] text-fg">
  <Switch.Root
    id="{id}-switch"
    bind:checked
    {disabled}
    onCheckedChange={(next) => onChange?.(next)}
    aria-describedby={description ? `${id}-desc` : undefined}
    class={[
      'vpe-focus-ring relative mt-px inline-flex h-[18px] w-[32px] shrink-0 cursor-pointer items-center rounded-[9px]',
      'border border-bd-subtle bg-fill-subtle transition-colors data-[state=checked]:bg-bd-active',
      'disabled:cursor-default disabled:opacity-40',
    ]}
  >
    <Switch.Thumb
      class="pointer-events-none block size-[12px] translate-x-[2px] rounded-full bg-fg transition-transform data-[state=checked]:translate-x-[16px]"
    />
  </Switch.Root>
  <div class="flex flex-col">
    <label for="{id}-switch" class="cursor-pointer">{label}</label>
    {#if description}
      <span id="{id}-desc" class="text-[12px] text-dim">{description}</span>
    {/if}
  </div>
</div>
