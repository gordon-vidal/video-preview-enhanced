<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import SeekBar from '../../src/features/SeekBar.svelte';
  import type { PlaybackClockSnapshot } from '../../src/lib/clock';
  import type { ISessionController } from '../../src/lib/session';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
  }

  let { session, clock }: Props = $props();
</script>

<div class="vpe-theme-vscode-dark box-border w-[400px] p-[20px]">
  <SeekBar {session} {clock} />
</div>
