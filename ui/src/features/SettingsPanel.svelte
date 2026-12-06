<script lang="ts">
  import Minus from '@lucide/svelte/icons/minus';
  import Pin from '@lucide/svelte/icons/pin';
  import Plus from '@lucide/svelte/icons/plus';
  import { ICON_SIZE } from '../lib/icons';
  import type { ISessionController, OnEndMode, PictureMode, SubtitleBackground, TranscodeMode } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import { SUB_SIZE_MAX, SUB_SIZE_MIN, type SubtitleControls } from '../lib/subtitles';
  import IconButton from '../primitives/IconButton.svelte';
  import Panel from '../primitives/Panel.svelte';
  import PanelRow from '../primitives/PanelRow.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';

  interface Props {
    session: ISessionController;
    /** Overrides the session's chrome.panel. */
    open?: boolean;
    /** Size and background are shared by all videos and live outside the session. */
    subtitles?: SubtitleControls;
    speedPinned?: boolean;
    onToggleSpeedPin?: () => void;
  }

  let { session, open, subtitles, speedPinned = false, onToggleSpeedPin }: Props = $props();

  const transport = $derived(fromSignal(session.transport));
  const layout = $derived(fromSignal(session.layout));
  const chrome = $derived(fromSignal(session.chrome));
  const look = $derived(subtitles ? fromSignal(subtitles.state) : null);

  const shown = $derived(open ?? chrome.current.panel?.id === 'settings');
  const transcodes = $derived(session.capabilities.liveTranscode && chrome.current.available.transcode);

  const onEndOptions = $derived<readonly { value: OnEndMode; label: string; disabled?: boolean }[]>([
    { value: 'off', label: 'Off' },
    { value: 'loop', label: 'Loop' },
    { value: 'next', label: 'Next', disabled: !chrome.current.available.nextInFolder },
  ]);
  const pictureOptions: readonly { value: PictureMode; label: string }[] = [
    { value: 'fit', label: 'Fit' },
    { value: 'fill', label: 'Fill' },
    { value: 'stretch', label: 'Stretch' },
    { value: 'actual', label: 'Actual' },
  ];
  const transcodeOptions: readonly { value: TranscodeMode; label: string }[] = [
    { value: 'auto', label: 'Auto' },
    { value: 'always', label: 'Always' },
    { value: 'off', label: 'Off' },
  ];
  const backgroundOptions: readonly { value: SubtitleBackground; label: string }[] = [
    { value: 'outline', label: 'Outline' },
    { value: 'box', label: 'Box' },
  ];
  const speedOptions = [
    { value: '0.5', label: '0.5×' },
    { value: '1', label: '1×' },
    { value: '1.5', label: '1.5×' },
    { value: '2', label: '2×' },
  ] as const;
</script>

<Panel open={shown} label="Player settings" class="w-[300px]" onClose={() => session.execute({ type: 'closePanel' })}>
  <div data-settings-rows class="flex min-w-0 flex-col gap-1">
    <PanelRow label="Speed">
      <div class="flex items-center gap-1">
        <SegmentedControl label="Speed" value={String(transport.current.rate)} options={speedOptions}
          onChange={(v) => session.execute({ type: 'setRate', rate: Number(v) })} />
        {#if onToggleSpeedPin}
          <IconButton label={speedPinned ? 'Unpin speed from bar' : 'Pin speed to bar'} pressed={speedPinned}
            class="h-[24px] min-w-[24px] px-0 [&_svg]:size-3" onclick={onToggleSpeedPin}>
            <Pin size={12} />
          </IconButton>
        {/if}
      </div>
    </PanelRow>
    <PanelRow label="On end">
      <SegmentedControl label="On end" value={transport.current.onEnd} options={onEndOptions}
        onChange={(mode) => session.execute({ type: 'setOnEnd', mode })} />
    </PanelRow>
    <PanelRow label="Picture">
      <SegmentedControl label="Picture" value={layout.current.picture.mode} options={pictureOptions}
        onChange={(mode) => session.execute({ type: 'setPicture', mode })} />
    </PanelRow>
    {#if transcodes}
      <PanelRow label="Live transcode">
        <SegmentedControl label="Live transcode" value={chrome.current.transcode} options={transcodeOptions}
          onChange={(mode) => session.execute({ type: 'setTranscodeMode', mode })} />
      </PanelRow>
    {/if}
    {#if subtitles && look}
      {@const size = look.current.sizePct}
      <div class="h-px shrink-0 bg-sep" role="separator"></div>
      <PanelRow label="Subtitle size">
        <div role="group" aria-label="Subtitle size" class="flex items-center gap-1">
          <IconButton label="Smaller subtitles" disabled={size <= SUB_SIZE_MIN} onclick={() => subtitles.adjustSize(-1)}>
            <Minus size={ICON_SIZE} />
          </IconButton>
          <output data-subtitle-size class="min-w-[4ch] text-center font-sans text-[12px] tabular-nums">{size}%</output>
          <IconButton label="Larger subtitles" disabled={size >= SUB_SIZE_MAX} onclick={() => subtitles.adjustSize(1)}>
            <Plus size={ICON_SIZE} />
          </IconButton>
        </div>
      </PanelRow>
      <PanelRow label="Subtitle background">
        <SegmentedControl label="Subtitle background" value={look.current.background} options={backgroundOptions}
          onChange={(background) => subtitles.setBackground(background)} />
      </PanelRow>
    {/if}
  </div>
</Panel>
