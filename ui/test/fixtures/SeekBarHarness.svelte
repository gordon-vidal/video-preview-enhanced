<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import SeekBar from '../../src/features/SeekBar.svelte';
  import type { PlaybackClockSnapshot } from '../../src/lib/clock';
  import type { ISessionController } from '../../src/lib/session';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
    preview?: (target: HTMLCanvasElement, seconds: number) => boolean;
    leavePreview?: (immediate: boolean) => void;
    chapters?: readonly { readonly start: number; readonly title?: string }[];
    /** Pane width in CSS px; 20 px padding on each side. */
    width?: number;
    /** Room above the bar in CSS px, like a player whose bar sits at the bottom of the pane. */
    above?: number;
  }

  let { session, clock, preview, leavePreview, chapters, width = 400, above = 20 }: Props = $props();
</script>

<div class="vpe-theme-vscode-dark box-border p-[20px]" style:width="{width}px" style:padding-top="{above}px">
  <SeekBar {session} {clock} {preview} {leavePreview} {chapters} />
</div>
