<script lang="ts">
  import Check from '@lucide/svelte/icons/check';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Minus from '@lucide/svelte/icons/minus';
  import Plus from '@lucide/svelte/icons/plus';
  import { ICON_SIZE } from '../lib/icons';
  import type { ISessionController, OnEndMode, PictureMode, SubtitleBackground, TranscodeMode } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import { SUB_SIZE_MAX, SUB_SIZE_MIN, type SubtitleControls } from '../lib/subtitles';
  import { TRANSCODE_RESOLUTIONS, TRANSCODE_SLIDER_MAX, TRANSCODE_SLIDER_MIN, type TranscodeControls } from '../lib/transcode';
  import IconButton from '../primitives/IconButton.svelte';
  import Panel from '../primitives/Panel.svelte';
  import PanelRow from '../primitives/PanelRow.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';
  import Slider from '../primitives/Slider.svelte';

  interface Props {
    session: ISessionController;
    /** Overrides the session's chrome.panel. */
    open?: boolean;
    /** Size and background are shared by all videos and live outside the session. */
    subtitles?: SubtitleControls;
    /** Live transcode status and per-stream controls. */
    transcode?: TranscodeControls;
    /** Programmatically opens the YouTube-style resolution picker (e.g. clicking the bar's 1080p chip). */
    openPage?: { page: 'main' | 'resolution'; seq: number } | null;
    barMode?: 'dock' | 'float';
    onBarMode?: (mode: 'dock' | 'float') => void;
  }

  let { session, open, subtitles, transcode, openPage = null, barMode = 'dock', onBarMode }: Props = $props();

  const transport = $derived(fromSignal(session.transport));
  const layout = $derived(fromSignal(session.layout));
  const chrome = $derived(fromSignal(session.chrome));
  const look = $derived(subtitles ? fromSignal(subtitles.state) : null);
  const tc = $derived(transcode ? fromSignal(transcode.state) : null);

  let page = $state<'main' | 'resolution'>('main');
  let resScope = $state<'video' | 'global'>('video');
  const shown = $derived(open ?? chrome.current.panel?.id === 'settings');
  const transcodes = $derived(session.capabilities.liveTranscode && chrome.current.available.transcode);

  $effect(() => {
    if (!shown) page = 'main';
  });
  $effect(() => {
    if (!openPage) return;
    void openPage.seq;
    page = openPage.page;
  });

  const formatRes = (h: number, activeHeight?: number): string => {
    if (h === 0) return activeHeight ? `Auto (${activeHeight === 2160 ? '4K' : `${activeHeight}p`})` : 'Auto';
    return h === 2160 ? '2160p (4K)' : `${h}p`;
  };

  const resOptions = $derived.by(() => {
    const src = tc?.current.sourceHeight || 2160;
    return TRANSCODE_RESOLUTIONS
      .filter((h) => h === 0 || h <= src)
      .map((h) => ({ value: h, label: h === 0 ? 'Auto' : h === 2160 ? '2160p (4K)' : `${h}p` }));
  });

  function pickResolution(height: number): void {
    if (!transcode) return;
    transcode.setResolution(height);
    if (resScope === 'global') transcode.saveDefaultResolution(height);
    page = 'main';
  }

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
  const barModeOptions: readonly { value: 'dock' | 'float'; label: string }[] = [
    { value: 'dock', label: 'Dock' },
    { value: 'float', label: 'Float' },
  ];
  const scopeOptions: readonly { value: 'video' | 'global'; label: string }[] = [
    { value: 'video', label: 'This video' },
    { value: 'global', label: 'Global' },
  ];
</script>

<Panel open={shown} label="Player settings" class="w-[300px]" onClose={() => session.execute({ type: 'closePanel' })}>
  {#if page === 'resolution' && transcode && tc}
    {@const st = tc.current}
    {@const current = resScope === 'global' ? st.defaultResolution : st.resolution}
    <div data-settings-resolution class="flex min-w-0 flex-col gap-1.5">
      <button
        type="button"
        onclick={() => { page = 'main'; }}
        class="vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center gap-1 rounded-btn border border-transparent bg-transparent px-1 font-sans text-[12px] font-medium text-fg hover:bg-row-hover"
      >
        <ChevronLeft size={14} aria-hidden="true" />
        <span>Resolution</span>
      </button>
      <div class="h-px shrink-0 bg-sep" role="separator"></div>
      <PanelRow label="Apply to">
        <SegmentedControl label="Resolution scope" value={resScope} options={scopeOptions} onChange={(s) => { resScope = s; }} />
      </PanelRow>
      <div role="radiogroup" aria-label="Transcode resolution" class="flex flex-col gap-0.5 pt-0.5">
        {#each resOptions as opt (opt.value)}
          {@const active = current === opt.value}
          <button
            type="button"
            role="radio"
            aria-checked={active}
            onclick={() => pickResolution(opt.value)}
            class={[
              'vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[12px] text-fg hover:bg-row-hover',
              active ? 'bg-hover font-medium' : 'bg-transparent',
            ]}
          >
            <span>{opt.label}</span>
            {#if active}<Check size={13} class="text-fg" aria-hidden="true" />{/if}
          </button>
        {/each}
      </div>
    </div>
  {:else}
    <div data-settings-rows class="flex min-w-0 flex-col gap-1">
      <PanelRow label="Speed">
        <SegmentedControl label="Speed" value={String(transport.current.rate)} options={speedOptions}
          onChange={(v) => session.execute({ type: 'setRate', rate: Number(v) })} />
      </PanelRow>
      <PanelRow label="On end">
        <SegmentedControl label="On end" value={transport.current.onEnd} options={onEndOptions}
          onChange={(mode) => session.execute({ type: 'setOnEnd', mode })} />
      </PanelRow>
      <PanelRow label="Picture">
        <SegmentedControl label="Picture" value={layout.current.picture.mode} options={pictureOptions}
          onChange={(mode) => session.execute({ type: 'setPicture', mode })} />
      </PanelRow>
      {#if onBarMode}
        <PanelRow label="Player bar">
          <SegmentedControl label="Player bar" value={barMode} options={barModeOptions} onChange={onBarMode} />
        </PanelRow>
      {/if}
      {#if transcodes}
        <div class="my-0.5 h-px shrink-0 bg-sep" role="separator"></div>
        <PanelRow label="Live transcode">
          <SegmentedControl label="Live transcode" value={chrome.current.transcode} options={transcodeOptions}
            onChange={(mode) => session.execute({ type: 'setTranscodeMode', mode })} />
        </PanelRow>
        {#if transcode && tc && chrome.current.transcode !== 'off'}
          {@const st = tc.current}
          <button
            type="button"
            onclick={() => { page = 'resolution'; }}
            class="vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent bg-transparent px-1 font-sans text-[12px] text-fg hover:bg-row-hover"
          >
            <span class="text-dim">Resolution</span>
            <span class="flex items-center gap-1 font-mono text-[11px] text-fg">
              <span>{formatRes(st.resolution, st.active ? st.height : undefined)}</span>
              <ChevronRight size={13} class="text-dim" aria-hidden="true" />
            </span>
          </button>
          <div class="flex flex-col gap-1 px-1 py-0.5">
            <div class="flex items-center justify-between text-[11px]">
              <span class="text-dim">Max bitrate</span>
              <span class="font-mono text-[10px] text-dim">Global</span>
            </div>
            <div class="flex items-center gap-1.5">
              <button
                type="button"
                aria-pressed={st.maxBitrateMbps === 0}
                onclick={() => transcode.setMaxBitrate(st.maxBitrateMbps === 0 ? 12 : 0)}
                class={[
                  'vpe-focus-ring h-[24px] shrink-0 cursor-pointer rounded-btn border px-2 font-sans text-[11px]',
                  st.maxBitrateMbps === 0 ? 'border-focus bg-hover font-medium text-fg' : 'border-bd-subtle bg-fill-subtle text-dim hover:bg-hover hover:text-fg',
                ]}
              >
                Auto
              </button>
              <Slider
                label="Max bitrate Mb/s"
                min={TRANSCODE_SLIDER_MIN}
                max={TRANSCODE_SLIDER_MAX}
                step={1}
                value={Math.min(TRANSCODE_SLIDER_MAX, st.maxBitrateMbps || 12)}
                onChange={(v) => transcode.setMaxBitrate(v)}
              />
              <div class="flex shrink-0 items-center gap-0.5">
                <input
                  type="number"
                  aria-label="Max bitrate value"
                  min={TRANSCODE_SLIDER_MIN}
                  step={1}
                  value={st.maxBitrateMbps || ''}
                  placeholder="Auto"
                  onchange={(e) => {
                    const raw = Number(e.currentTarget.value);
                    if (!raw || !Number.isFinite(raw) || raw < TRANSCODE_SLIDER_MIN) transcode.setMaxBitrate(0);
                    else transcode.setMaxBitrate(Math.round(raw));
                  }}
                  class="vpe-focus-ring h-[24px] w-[46px] rounded-btn border border-(--vpe-input-border) bg-(--vpe-input-bg) px-1 text-right font-mono text-[11px] text-(--vpe-input-fg) tabular-nums outline-none"
                />
                <span class="font-mono text-[10px] text-dim">Mb/s</span>
              </div>
            </div>
          </div>
          {#if st.active}
            <div class="mt-0.5 flex items-center justify-between gap-2 rounded-btn border border-bd-subtle bg-fill-subtle px-2 py-1.5 text-[11px]">
              <span class="min-w-0 truncate font-mono text-dim" title={st.pipeline}>{st.pipeline || 'Transcoding active'}</span>
              <button
                type="button"
                onclick={() => transcode.useOriginal()}
                class="vpe-focus-ring shrink-0 cursor-pointer rounded-btn border border-bd-subtle bg-transparent px-2 py-0.5 font-sans text-[11px] text-fg hover:bg-hover"
              >
                Use original
              </button>
            </div>
          {/if}
        {/if}
      {/if}
      {#if subtitles && look}
        {@const size = look.current.sizePct}
        <div class="my-0.5 h-px shrink-0 bg-sep" role="separator"></div>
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
  {/if}
</Panel>
