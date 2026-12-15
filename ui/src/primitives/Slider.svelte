<script lang="ts">
  import { Slider } from 'bits-ui';
  import { ARROW_KEYS, EDGE_KEYS, PAGE_KEYS, keepKeysLocal } from '../lib/keys';

  interface Props {
    value?: number;
    label: string;
    valueText?: string;
    min?: number;
    max?: number;
    step?: number;
    disabled?: boolean;
    onChange?: (value: number) => void;
  }

  let { label, valueText, min = 0, max = 100, value = $bindable(min), step = 1, disabled = false, onChange }: Props = $props();

  const keepSliderKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS, ...PAGE_KEYS, ' ', 'Enter']);

  // Bits UI's slider ignores PageUp/PageDown; ARIA sliders step a larger amount on them.
  function onThumbKey(event: KeyboardEvent): void {
    keepSliderKeys(event);
    const dir = event.key === 'PageUp' ? 1 : event.key === 'PageDown' ? -1 : 0;
    if (!dir || disabled) return;
    event.preventDefault();
    const page = Math.max(step, Math.round((max - min) / 10 / step) * step);
    const raw = Math.min(max, Math.max(min, value + dir * page));
    const maxStep = min + Math.floor((max - min) / step) * step;
    const decimals = (String(step).split('.')[1] ?? '').length;
    const next = Number(Math.min(maxStep, Math.max(min, min + Math.round((raw - min) / step) * step)).toFixed(decimals));
    if (next === value) return;
    value = next;
    onChange?.(next);
  }
</script>

<Slider.Root
  type="single"
  bind:value
  {min}
  {max}
  {step}
  {disabled}
  onValueChange={(next) => onChange?.(next)}
  class="relative flex h-[20px] w-full touch-none items-center select-none data-[disabled]:opacity-40"
>
  <span class="relative h-[3px] w-full grow overflow-hidden rounded-full bg-bd-subtle">
    <Slider.Range class="absolute h-full bg-fg" />
  </span>
  <Slider.Thumb
    index={0}
    aria-label={label}
    aria-valuetext={valueText}
    onkeydown={onThumbKey}
    class={[
      'block size-[12px] cursor-pointer rounded-full bg-fg shadow-low',
      'focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-focus focus-visible:outline-solid',
    ]}
  />
</Slider.Root>
