<script lang="ts">
  import './web.css';
  import { onDestroy, untrack } from 'svelte';
  import InspectionOverlays from '../../features/inspect/InspectionOverlays.svelte';
  import PlaybackOsd from '../../features/PlaybackOsd.svelte';
  import PlayerBar from '../../features/PlayerBar.svelte';
  import type { SeekPreview } from '../../features/SeekBar.svelte';
  import Stage from '../../features/Stage.svelte';
  import Toast from '../../features/Toast.svelte';
  import type { ClipId, TileOffset } from '../../lib/session';
  import { fromSignal } from '../../lib/signal.svelte';
  import DetailRuler from '../../precision/DetailRuler.svelte';
  import OverlayRoot from '../../primitives/OverlayRoot.svelte';
  import { DemoSurfaces, demoPlatform } from '../demo';
  import { DemoInspection } from '../demoInspect';
  import AlignBar from './AlignBar.svelte';
  import CompareToolbar from './CompareToolbar.svelte';
  import { TouchControls, type TouchControlId } from './controls.svelte';
  import FileSlot from './FileSlot.svelte';
  import { PinchZoom, type PinchMove } from './touch.svelte';
  import TouchBar from './TouchBar.svelte';
  import { WebDemoSession, type WebPage } from './WebDemoSession';
  import WebPanels from './WebPanels.svelte';

  interface Props {
    page: WebPage;
    /** Finger-sized controls and sheets; a mouse gets the player's own bar and floating panels. */
    touch: boolean;
    log: (line: string) => void;
  }

  let { page, touch, log }: Props = $props();

  const PICTURE_RATIO = 16 / 9;
  const HIDE_MS = 2600;

  const session = untrack(() => new WebDemoSession(log, page, touch ? 'split' : 'grid'));
  const surfaces = new DemoSurfaces(session);
  const inspection = untrack(() => new DemoInspection(session, surfaces, log));
  const platform = { ...untrack(() => demoPlatform(log)), wheelPolicy: 'browser' as const };
  onDestroy(() => {
    inspection.dispose();
    surfaces.dispose();
    session.dispose();
  });

  const layout = fromSignal(session.layout);
  const chrome = fromSignal(session.chrome);
  const transport = fromSignal(session.transport);

  let frameW = $state(0);
  let frameH = $state(0);
  let stageBox = $state<HTMLElement>();
  let controlsBox = $state<HTMLElement>();
  let scrollTop = $state(0);
  let underStage = $state(0);
  let overflow = $state.raw<readonly TouchControlId[]>([]);
  let wakes = $state(0);
  let awake = $state(true);
  let align = $state.raw<{ readonly clipId: ClipId; readonly from: TileOffset } | null>(null);

  const tiles = $derived(layout.current.tiles);
  /** On its own: the transport is a new object every frame, which would restart the hide timer. */
  const playing = $derived(transport.current.playing);
  const comparing = $derived(layout.current.mode === 'compare');
  const fullscreen = $derived(chrome.current.fullscreen);
  const panel = $derived(chrome.current.panel);
  const wide = $derived(frameW > frameH);
  /** A picture as wide as the screen would not fit its height: the player takes the whole screen, controls on top. */
  const immersive = $derived(fullscreen || (touch && frameW / PICTURE_RATIO > frameH));
  const follower = $derived(comparing ? tiles.find((t) => !t.isClock) : undefined);
  const aligned = $derived(align && comparing ? tiles.find((t) => t.clipId === align?.clipId) : undefined);
  const shown = $derived(!immersive || awake);

  const feedback = (text: string): void => session.execute({ type: 'showToast', text, ms: 1200 });
  const controls = new TouchControls(feedback, () => !immersive, () => !!aligned);
  const preview: SeekPreview = (target, seconds, done) => {
    const id = layout.current.clockId;
    return id ? surfaces.drawPreview(target, id, seconds, done) : false;
  };

  const pinch = new PinchZoom(({ factor, at, dx, dy }: PinchMove) => {
    for (const el of stageBox?.querySelectorAll('[data-tile]') ?? []) {
      const box = el.getBoundingClientRect();
      if (at.x < box.left || at.x > box.right || at.y < box.top || at.y > box.bottom) continue;
      session.execute({ type: 'setViewport', size: { w: box.width, h: box.height }, dpr: window.devicePixelRatio || 1 });
      session.execute({ type: 'zoomBy', factor, at: { x: at.x - box.left, y: at.y - box.top } });
      session.execute({ type: 'panBy', dx, dy });
      return;
    }
  });

  $effect(() => {
    if (align && !aligned) align = null;
  });

  $effect(() => {
    void [wakes, awake];
    if (!immersive || !playing || panel || align) {
      awake = true;
      return;
    }
    const timer = setTimeout(() => {
      if (controlsBox?.querySelector('[aria-expanded="true"]')) wakes += 1;
      else awake = false;
    }, HIDE_MS);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    void [frameW, scrollTop, immersive, panel, fullscreen];
    const bottom = stageBox?.getBoundingClientRect().bottom ?? 0;
    const top = stageBox?.closest('[data-web-page]')?.getBoundingClientRect().top ?? 0;
    underStage = Math.max(frameH * 0.45, Math.min(frameH - 48, frameH - (bottom - top)));
  });

  function wake(): void {
    awake = true;
    wakes += 1;
  }

  /** The tap that brings hidden controls back does only that. */
  function onStageTap(event: MouseEvent): void {
    if (shown) return;
    event.stopPropagation();
    wake();
  }

  function startAlign(): void {
    if (align) return cancelAlign();
    if (!follower) return;
    session.execute({ type: 'pause' });
    session.execute({ type: 'closePanel' });
    align = { clipId: follower.clipId, from: follower.offset };
  }

  function setOffset(clipId: ClipId, value: number): void {
    session.execute({ type: 'setOffset', clipId, offset: { unit: 'frames', value } });
  }

  function cancelAlign(): void {
    if (align) session.execute({ type: 'setOffset', clipId: align.clipId, offset: align.from });
    align = null;
  }

  function open(slot: 0 | 1, name: string): void {
    align = null;
    session.openClip(slot, name);
  }

  function openTool(tool: 'compare' | 'ab'): void {
    session.execute({ type: 'togglePanel', panel: tool === 'compare' ? 'compare' : 'inspect' });
  }
</script>

{#snippet files()}
  <div class="web-files">
    {#if page === 'player'}
      <FileSlot label="" tile={tiles[0]} onFile={(name) => open(0, name)} />
    {:else}
      {#each [0, 1] as const as slot (slot)}
        {@const tile = tiles[slot]}
        <FileSlot label={slot ? 'clip B' : 'clip A'} {tile} disabled={slot > tiles.length} onFile={(name) => open(slot, name)}
          onRemove={!tile ? undefined : comparing ? () => session.execute({ type: 'removeClip', clipId: tile.clipId }) : () => session.closeAll()} />
      {/each}
    {/if}
  </div>
{/snippet}

<div data-web-page={page} data-touch={touch ? '' : undefined} data-immersive={immersive ? '' : undefined}
  data-wide={wide ? '' : undefined} bind:clientWidth={frameW} bind:clientHeight={frameH} class="web">
  <OverlayRoot class="web-root">
    <div class="web-scroll" onscroll={(event) => { scrollTop = event.currentTarget.scrollTop; }}>
      <div class="web-fold">
        {#if !immersive}
          <header class="web-head"><strong>VEK Player</strong><span>{page === 'compare' ? 'Compare two videos' : 'Frame-by-frame player'}</span></header>
        {/if}
        {#if !immersive || !tiles.length}{@render files()}{/if}
        {#if tiles.length}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div class="web-player" onkeydowncapture={wake}>
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <div bind:this={stageBox} class="web-stage" {@attach pinch.attach} onclickcapture={onStageTap}
              onpointermove={(event) => { if (event.pointerType === 'mouse') wake(); }}>
              <Stage {session} {surfaces} {platform} stepSize={controls.steps} idle={!shown} />
              <PlaybackOsd {session} />
              <InspectionOverlays {inspection} {session} {surfaces} />
              {#if !touch}
                <WebPanels {session} clock={surfaces.clock} {inspection} {controls} sheet={null} overflow={[]} />
              {/if}
            </div>
            <div bind:this={controlsBox} data-web-controls data-hidden={shown ? undefined : ''} class="web-controls" onpointerdown={wake}>
              {#if follower}
                <CompareToolbar {session} {follower} aligning={!!aligned} layouts={wide} onAlign={startAlign} />
              {/if}
              {#if aligned}
                <AlignBar tile={aligned} onOffset={(value) => setOffset(aligned.clipId, value)} onCancel={cancelAlign}
                  onKeep={() => { align = null; feedback('Match kept'); }} />
              {:else if touch ? controls.rulerOpen : !fullscreen}
                <DetailRuler {session} clock={surfaces.clock} />
              {/if}
              {#if !touch}
                <PlayerBar {session} clock={surfaces.clock} {inspection} {preview} stepSize={controls.steps} floating={fullscreen}
                  onOpenTool={openTool} onFeedback={feedback} />
              {:else if !(aligned && immersive)}
                <TouchBar {session} clock={surfaces.clock} {controls} {preview} onOverflow={(ids) => { overflow = ids; }} />
              {/if}
            </div>
          </div>
        {/if}
      </div>
      {#if !fullscreen}
        <section class="web-below">
          <h2>Your files stay on this device</h2>
          <p>The player reads the files you choose in this browser tab. Nothing is uploaded.</p>
          <p>Phone clips and screen recordings often have a variable frame rate. The player steps to the next or previous picture the file actually holds.</p>
          <p>Mark a start and an end, and the range repeats with the last frame included.</p>
        </section>
      {/if}
    </div>
    {#if touch && tiles.length}
      <WebPanels {session} clock={surfaces.clock} {inspection} {controls} {overflow} files={immersive ? files : undefined}
        sheet={{ side: immersive && wide, height: underStage }} />
    {/if}
    <Toast {session} />
  </OverlayRoot>
</div>
