<script lang="ts">
  import Pause from '@lucide/svelte/icons/pause';
  import Play from '@lucide/svelte/icons/play';
  import StepBack from '@lucide/svelte/icons/step-back';
  import StepForward from '@lucide/svelte/icons/step-forward';
  import type { StepSizeControls } from '../lib/host';
  import { ICON_SIZE } from '../lib/icons';
  import { fromSignal } from '../lib/signal.svelte';
  import { bindTransport, ownStepSize, resolveStepSize, stepChoice, type TransportBindingDeps } from '../lib/transport';
  import IconButton from '../primitives/IconButton.svelte';

  interface Props extends Omit<TransportBindingDeps, 'stepSize'> {
    /** The page keeps the step size (shared by every tab, and the `stepButtons` setting); without it the group keeps its own. */
    stepSize?: StepSizeControls | undefined;
  }

  let { session, clock, stepSize, onNeighbour, onFeedback }: Props = $props();

  const ownStep = ownStepSize();
  const steps = $derived(stepSize ?? ownStep);
  const controls = $derived(bindTransport({ session, clock, stepSize: steps, onNeighbour, onFeedback }));
  const now = $derived(fromSignal(clock));
  const stepState = $derived(fromSignal(steps.state));
  const stepMode = $derived(fromSignal(steps.mode));
  const stepCtrl = $derived(fromSignal(steps.ctrlJump));
  const playing = $derived(now.current.playing);
  const step = $derived(stepChoice(resolveStepSize(stepState.current, stepMode.current, stepCtrl.current)));
  const stepIsFrame = $derived(step.value === 'frame');
</script>

{#snippet stepBadge(reveal: string)}
  <button
    type="button"
    data-step-badge
    aria-label="Step size: {step.name} (click to change)"
    title="Step size: {step.name} · click: 1f / 5f / 1s / 5s / 10s"
    onclick={() => controls.cycleStepSize()}
    class={[
      'vpe-focus-ring absolute -top-[7px] left-1/2 z-divider inline-flex h-[13px] -translate-x-1/2 cursor-pointer items-center',
      'rounded-full border border-sep bg-bg px-1 font-mono text-[9px] leading-none text-dim tabular-nums',
      'transition-opacity duration-150 hover:border-bd-active hover:text-fg focus-visible:opacity-100',
      stepIsFrame ? ['opacity-0', reveal] : 'opacity-100',
    ]}
  >
    {step.text}
  </button>
{/snippet}

<span class="group/prev relative inline-flex shrink-0">
  <IconButton data-testid="prev" label={!stepIsFrame ? `Back ${step.name}` : 'Previous frame'}
    oncontextmenu={(e) => { e.preventDefault(); e.stopPropagation(); controls.neighbour(-1); }}
    onclick={() => controls.step(-1)}>
    <StepBack size={ICON_SIZE} />
  </IconButton>
  {@render stepBadge('group-hover/prev:opacity-100 group-focus-within/prev:opacity-100')}
</span>
<IconButton data-testid="play" label={playing ? 'Pause' : 'Play'} onclick={() => controls.togglePlay()}>
  {#if playing}<Pause size={ICON_SIZE} />{:else}<Play size={ICON_SIZE} />{/if}
</IconButton>
<span class="group/next relative inline-flex shrink-0">
  <IconButton data-testid="next" label={!stepIsFrame ? `Forward ${step.name}` : 'Next frame'}
    oncontextmenu={(e) => { e.preventDefault(); e.stopPropagation(); controls.neighbour(1); }}
    onclick={() => controls.step(1)}>
    <StepForward size={ICON_SIZE} />
  </IconButton>
  {@render stepBadge('group-hover/next:opacity-100 group-focus-within/next:opacity-100')}
</span>
