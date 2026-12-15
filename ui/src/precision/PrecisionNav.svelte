<script lang="ts">
  import ChevronsLeft from '@lucide/svelte/icons/chevrons-left';
  import ChevronsRight from '@lucide/svelte/icons/chevrons-right';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import { knownTiming, type RulerTiming, type RulerUnit } from '../lib/detailRuler';
  import * as N from '../lib/precisionNav';
  import IconButton from '../primitives/IconButton.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';

  interface Props {
    timing: RulerTiming;
    frame: number;
    unit: RulerUnit;
    jump: N.JumpSize;
    canUndo: boolean;
    onJump: (size: N.JumpSize) => void;
    onSeek: (frame: number) => void;
    onUndo: () => void;
  }

  let { timing, frame, unit, jump, canUndo, onJump, onSeek, onUndo }: Props = $props();

  const known = $derived(knownTiming(timing));
  const shown = $derived(known ? N.formatPosition(frame, timing, unit) : 'Timing unknown');

  let draft = $state<string | null>(null);
  let error = $state<string | null>(null);

  function cancel(): void {
    draft = null;
    error = null;
  }

  function commit(): void {
    if (draft === null) return;
    const parsed = N.parsePosition(draft, timing, unit);
    if (!parsed.ok) {
      error = parsed.reason;
      return;
    }
    cancel();
    onSeek(parsed.frame);
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Tab') return;
    // Every other key is the field's: none may reach the player's shortcuts (Space, M, I, arrows).
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      commit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
    }
  }

  function jumpBy(direction: 1 | -1): void {
    const to = N.jumpTarget(frame, direction, jump, timing);
    if (to !== null) onSeek(to);
  }
</script>

<div data-precision-nav class="flex h-[30px] w-full shrink-0 items-center gap-1 bg-bg px-2 pb-[4px] font-sans text-fg">
  <input
    type="text" inputmode="decimal" autocomplete="off" spellcheck="false"
    aria-label={unit === 'frames' ? 'Position in frames' : 'Position in time'}
    aria-invalid={error ? 'true' : undefined} aria-describedby="vpe-position-error"
    title={error ?? 'Type a time (1:02.250, 2.5) or a frame (#45), then Enter'}
    disabled={!known} data-position-input
    value={draft ?? shown}
    oninput={(event) => { draft = event.currentTarget.value; error = null; }}
    onfocus={(event) => event.currentTarget.select()}
    onblur={cancel} onkeydown={onKeyDown}
    class="vpe-focus-ring h-[24px] w-[11ch] min-w-0 rounded-btn border border-bd-subtle bg-transparent px-1 text-center font-mono text-[12px] tabular-nums text-fg disabled:opacity-60 aria-[invalid=true]:border-warning"
  />
  <span id="vpe-position-error" role="status" class="sr-only">{error ?? ''}</span>
  <IconButton size="sm" label="Jump back" disabled={!known || frame <= 0} onclick={() => jumpBy(-1)}>
    <ChevronsLeft />
  </IconButton>
  <SegmentedControl label="Jump size" value={jump} options={N.JUMP_SIZES} onChange={onJump} />
  <IconButton size="sm" label="Jump forward" disabled={!known || frame >= timing.maxFrame} onclick={() => jumpBy(1)}>
    <ChevronsRight />
  </IconButton>
  <IconButton size="sm" label="Undo seek" disabled={!canUndo} onclick={onUndo}>
    <Undo2 />
  </IconButton>
</div>
