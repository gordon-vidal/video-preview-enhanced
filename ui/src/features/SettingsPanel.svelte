<script lang="ts">
  import Check from '@lucide/svelte/icons/check';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Minus from '@lucide/svelte/icons/minus';
  import Plus from '@lucide/svelte/icons/plus';
  import { ICON_SIZE } from '../lib/icons';
  import type { ISessionController, OnEndMode, PictureMode, SubtitleBackground, TranscodeMode } from '../lib/session';
  import { unifyQuality, type QualityControls } from '../lib/quality';
  import { fromSignal } from '../lib/signal.svelte';
  import { SUB_SIZE_MAX, SUB_SIZE_MIN, type SubtitleControls } from '../lib/subtitles';
  import {
    TRANSCODE_RESOLUTIONS, TRANSCODE_SLIDER_MAX, TRANSCODE_SLIDER_MIN, type TranscodeControls, type TranscodeStatus,
  } from '../lib/transcode';
  import Button from '../primitives/Button.svelte';
  import IconButton from '../primitives/IconButton.svelte';
  import Panel from '../primitives/Panel.svelte';
  import PanelRow from '../primitives/PanelRow.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';
  import { SEGMENT_BOX, SEGMENT_ITEM } from '../primitives/segment';
  import Slider from '../primitives/Slider.svelte';

  interface Props {
    session: ISessionController;
    /** Overrides the session's chrome.panel. */
    open?: boolean;
    /** Size and background are shared by all videos and live outside the session. */
    subtitles?: SubtitleControls;
    /** Live transcode status and per-stream controls. */
    transcode?: TranscodeControls;
    /** A remote stream's variants (HLS): the Quality picker lists them. */
    quality?: QualityControls;
    /** Opens a page from outside (the bar's Quality chip); 'resolution' is the Quality page's old name. */
    openPage?: { page: 'main' | 'quality' | 'resolution'; seq: number } | null;
    barMode?: 'dock' | 'float';
    onBarMode?: (mode: 'dock' | 'float') => void;
    /** Opens the extension's own settings in VS Code; without it the footer row is left out. */
    onExtensionSettings?: () => void;
  }

  let { session, open, subtitles, transcode, quality, openPage = null, barMode = 'dock', onBarMode, onExtensionSettings }: Props = $props();

  const transport = $derived(fromSignal(session.transport));
  const layout = $derived(fromSignal(session.layout));
  const chrome = $derived(fromSignal(session.chrome));
  const look = $derived(subtitles ? fromSignal(subtitles.state) : null);
  const tc = $derived(transcode ? fromSignal(transcode.state) : null);
  const remote = $derived(quality ? fromSignal(quality.state) : null);

  let page = $state<'main' | 'quality'>('main');
  let resScope = $state<'video' | 'global'>('video');
  const shown = $derived(open ?? chrome.current.panel?.id === 'settings');
  const transcodes = $derived(session.capabilities.liveTranscode && chrome.current.available.transcode);
  const qv = $derived(unifyQuality(remote?.current ?? null, tc?.current ?? null, transcodes ? chrome.current.transcode : 'off'));

  $effect(() => {
    if (!shown) page = 'main';
  });
  $effect(() => {
    if (!openPage) return;
    void openPage.seq;
    page = openPage.page === 'main' ? 'main' : 'quality';
  });

  const resOptions = $derived.by(() => {
    const src = tc?.current.sourceHeight || 2160;
    return TRANSCODE_RESOLUTIONS
      .filter((h) => h === 0 || h <= src)
      .map((h) => ({ value: h, label: h === 0 ? 'Auto' : h === 2160 ? '2160p (4K)' : `${h}p` }));
  });

  function pickResolution(tcc: TranscodeControls, height: number): void {
    tcc.setResolution(height);
    if (resScope === 'global') tcc.saveDefaultResolution(height);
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
  const DEFAULT_BITRATE_MBPS = 12;

  function commitBitrate(input: HTMLInputElement): void {
    const raw = Number(input.value);
    const mbps = !raw || !Number.isFinite(raw) || raw < TRANSCODE_SLIDER_MIN ? 0 : Math.round(raw);
    input.value = mbps === 0 ? '' : String(mbps);
    transcode?.setMaxBitrate(mbps);
  }
  const scopeOptions: readonly { value: 'video' | 'global'; label: string }[] = [
    { value: 'video', label: 'This video' },
    { value: 'global', label: 'Global' },
  ];
</script>

{#snippet qualityRow()}
  <PanelRow label="Quality">
    <button
      type="button"
      data-settings-quality
      data-transcode-resolution={qv.kind === 'transcode' ? '' : undefined}
      aria-label="Quality: {qv.label}"
      onclick={() => { page = 'quality'; }}
      class={[SEGMENT_BOX, 'vpe-focus-ring cursor-pointer items-center gap-1 bg-transparent px-2 text-fg hover:bg-hover']}
    >
      <span class="tabular-nums">{qv.label}</span>
      <ChevronRight size={13} class="text-dim" aria-hidden="true" />
    </button>
  </PanelRow>
{/snippet}

{#snippet resolutionPicker(tcc: TranscodeControls, st: TranscodeStatus)}
  {@const current = resScope === 'global' ? st.defaultResolution : st.resolution}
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
        onclick={() => pickResolution(tcc, opt.value)}
        class={[
          'vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center justify-between rounded-btn border-0 px-2 font-sans text-[12px] tabular-nums hover:bg-row-hover hover:text-fg',
          active ? 'bg-hover text-fg' : 'bg-transparent text-dim',
        ]}
      >
        <span>{opt.label}</span>
        {#if active}<Check size={13} class="text-fg" aria-hidden="true" />{/if}
      </button>
    {/each}
  </div>
{/snippet}

<Panel open={shown} label="Player settings" class="w-[300px]" onClose={() => session.execute({ type: 'closePanel' })}>
  {#if page === 'quality' && qv.kind !== 'none'}
    <div data-settings-quality-page data-settings-resolution={qv.kind === 'transcode' ? '' : undefined} class="flex min-w-0 flex-col gap-1.5">
      <button
        type="button"
        onclick={() => { page = 'main'; }}
        class="vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center gap-1 rounded-btn border-0 bg-transparent px-1 font-sans text-[12px] font-medium text-fg hover:bg-row-hover"
      >
        <ChevronLeft size={14} aria-hidden="true" />
        <span>Quality</span>
      </button>
      <div class="h-px shrink-0 bg-sep" role="separator"></div>
      {#if qv.kind === 'remote' && quality}
        <div role="radiogroup" aria-label="Stream quality" class="flex flex-col gap-0.5">
          {#each qv.rows as row (row.id)}
            <button
              type="button"
              role="radio"
              aria-checked={row.checked}
              data-quality-row={row.id}
              onclick={() => { quality.pick(row.id); page = 'main'; }}
              class={[
                'vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center justify-between gap-2 rounded-btn border-0 px-2 font-sans text-[12px] tabular-nums hover:bg-row-hover hover:text-fg',
                row.checked ? 'bg-hover text-fg' : 'bg-transparent text-dim',
              ]}
            >
              <span class="shrink-0">{row.label}</span>
              <span class="flex min-w-0 items-center gap-1.5">
                {#if row.sub}<span class="truncate text-[11px] text-dim">{row.sub}</span>{/if}
                {#if row.checked}<Check size={13} class="shrink-0 text-fg" aria-hidden="true" />{/if}
              </span>
            </button>
          {/each}
        </div>
        {#if qv.transcodeCap && transcode && tc}
          <div class="h-px shrink-0 bg-sep" role="separator"></div>
          <div class="px-1 text-[11px] font-semibold tracking-wider text-dim uppercase">Live transcode cap</div>
          {@render resolutionPicker(transcode, tc.current)}
        {/if}
      {:else if transcode && tc}
        {@render resolutionPicker(transcode, tc.current)}
      {/if}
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
      {#if qv.kind === 'remote'}
        {@render qualityRow()}
      {/if}
      {#if transcodes}
        <div class="my-0.5 h-px shrink-0 bg-sep" role="separator"></div>
        <PanelRow label="Live transcode">
          <SegmentedControl label="Live transcode" value={chrome.current.transcode} options={transcodeOptions}
            onChange={(mode) => session.execute({ type: 'setTranscodeMode', mode })} />
        </PanelRow>
        {#if transcode && tc && chrome.current.transcode !== 'off'}
          {@const st = tc.current}
          {@const auto = st.maxBitrateMbps === 0}
          {#if qv.kind === 'transcode'}
            {@render qualityRow()}
          {/if}
          <div data-transcode-bitrate class="flex min-w-0 shrink-0 flex-col">
            <PanelRow label="Max bitrate">
              <div role="group" aria-label="Max bitrate" title="Applies to all videos" class={[SEGMENT_BOX, 'items-center gap-px bg-transparent p-px']}>
                <button
                  type="button"
                  aria-pressed={auto}
                  onclick={() => transcode.setMaxBitrate(auto ? DEFAULT_BITRATE_MBPS : 0)}
                  class={[SEGMENT_ITEM, 'h-full', auto ? 'bg-hover text-fg' : 'bg-transparent text-dim hover:bg-hover hover:text-fg']}
                >
                  Auto
                </button>
                <label class="inline-flex items-center gap-1 rounded-[3px] pr-2 pl-1 text-dim focus-within:text-fg">
                  <input
                    type="number"
                    aria-label="Max bitrate value"
                    min={TRANSCODE_SLIDER_MIN}
                    step={1}
                    value={st.maxBitrateMbps || ''}
                    placeholder="–"
                    onchange={(e) => commitBitrate(e.currentTarget)}
                    class="vpe-focus-ring h-full w-[4ch] appearance-none rounded-[3px] border-0 bg-transparent p-0 text-right font-sans text-[12px] text-fg tabular-nums outline-none [appearance:textfield] placeholder:text-dim [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                  />
                  <span>Mb/s</span>
                </label>
              </div>
            </PanelRow>
            <div class={['flex h-[20px] items-center', auto && 'opacity-60']}>
              <Slider
                label="Max bitrate Mb/s"
                min={TRANSCODE_SLIDER_MIN}
                max={TRANSCODE_SLIDER_MAX}
                step={1}
                value={Math.min(TRANSCODE_SLIDER_MAX, st.maxBitrateMbps || DEFAULT_BITRATE_MBPS)}
                onChange={(v) => transcode.setMaxBitrate(v)}
              />
            </div>
          </div>
          {#if st.active}
            <div data-transcode-active class="flex min-h-[30px] min-w-0 shrink-0 items-center justify-between gap-3">
              <span class="min-w-0 truncate text-dim" title={st.pipeline}>{st.pipeline || 'Transcoding active'}</span>
              <Button onclick={() => transcode.useOriginal()}>Use original</Button>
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
      {#if onExtensionSettings}
        <div class="my-0.5 h-px shrink-0 bg-sep" role="separator"></div>
        <button
          type="button"
          data-extension-settings
          onclick={() => { session.execute({ type: 'closePanel' }); onExtensionSettings(); }}
          class="vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center justify-between rounded-btn border-0 bg-transparent px-2 text-left font-sans text-[12px] text-dim hover:bg-row-hover hover:text-fg"
        >
          <span>Extension settings…</span>
          <ExternalLink size={12} aria-hidden="true" />
        </button>
      {/if}
    </div>
  {/if}
</Panel>
