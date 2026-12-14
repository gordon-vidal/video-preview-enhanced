<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import PlayerBar from '../../src/features/PlayerBar.svelte';
  import OverlayRoot from '../../src/primitives/OverlayRoot.svelte';
  import type { PlaybackClockSnapshot } from '../../src/lib/clock';
  import type { ISessionController } from '../../src/lib/session';
  import type { StepSizeControls, TimeDisplayControls } from '../../src/lib/host';
  import type { InspectionPort } from '../../src/lib/inspect';
  import type { SubtitleControls } from '../../src/lib/subtitles';
  import type { TrackControls } from '../../src/lib/tracks';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
    width?: 320 | 360 | 480 | 720 | 1100;
    theme?: string;
    tracks?: TrackControls;
    subtitles?: SubtitleControls;
    timeDisplay?: TimeDisplayControls;
    stepSize?: StepSizeControls;
    onFeedback?: (label: string, shortcut?: string) => void;
    onNeighbour?: (direction: 1 | -1) => void;
    inspection?: InspectionPort;
    floating?: boolean;
  }

  let { session, clock, width = 480, theme = 'vpe-theme-vscode-dark', tracks, subtitles, timeDisplay, stepSize, onFeedback, onNeighbour, inspection, floating = false }: Props = $props();

  const WIDTHS = { 320: 'w-[320px]', 360: 'w-[360px]', 480: 'w-[480px]', 720: 'w-[720px]', 1100: 'w-[1100px]' } as const;
</script>

<div class="vpe-theme-web-light box-border p-[20px]">
  <div data-testid="player" class={[theme, WIDTHS[width], 'box-border h-[300px] bg-bg']}>
    <OverlayRoot class="box-border flex h-full w-full flex-col justify-end">
      <PlayerBar {session} {clock} {tracks} {subtitles} {timeDisplay} {stepSize} {onFeedback} {onNeighbour} {inspection} {floating} />
    </OverlayRoot>
    <span data-testid="focus-probe" class="bg-focus"></span>
    <span data-testid="button-probe" class="bg-(--vpe-button-bg)"></span>
  </div>
</div>
