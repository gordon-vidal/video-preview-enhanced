<script lang="ts">
  import { Slider } from 'bits-ui';

  interface Props {
    value?: number;
    label: string;
    min?: number;
    max?: number;
    step?: number;
    disabled?: boolean;
    onChange?: (value: number) => void;
  }

  let { label, min = 0, max = 100, value = $bindable(min), step = 1, disabled = false, onChange }: Props = $props();

  const SLIDER_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

  // Bits UI handles these and lets them bubble; the player's document hotkeys would seek or change volume too.
  function keepSliderKeys(event: KeyboardEvent): void {
    if (SLIDER_KEYS.has(event.key)) event.stopPropagation();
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
    onkeydown={keepSliderKeys}
    class={[
      'block size-[12px] cursor-pointer rounded-full bg-fg shadow-low',
      'focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-focus focus-visible:outline-solid',
    ]}
  />
</Slider.Root>
