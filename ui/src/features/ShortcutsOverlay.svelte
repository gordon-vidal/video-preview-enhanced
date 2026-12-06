<script lang="ts">
  import X from '@lucide/svelte/icons/x';
  import { ICON_SIZE } from '../lib/icons';
  import { ARROW_KEYS, EDGE_KEYS, PAGE_KEYS, claimEscape, keepKeysLocal } from '../lib/keys';
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import IconButton from '../primitives/IconButton.svelte';

  interface Props {
    session: ISessionController;
  }

  let { session }: Props = $props();

  interface Shortcut {
    readonly keys: readonly (readonly string[])[];
    readonly action: string;
  }

  interface Group {
    readonly title: string;
    readonly rows: readonly Shortcut[];
  }

  const GROUPS: readonly Group[] = [
    {
      title: 'Playback',
      rows: [
        { keys: [['Space'], ['K']], action: 'Play or pause' },
        { keys: [['J'], ['L']], action: 'Back / forward 10 s' },
        { keys: [['←'], ['→']], action: 'Back / forward 5 s' },
        { keys: [['Shift', '←'], ['Shift', '→']], action: 'Back / forward 1 s' },
        { keys: [['0'], ['9']], action: 'Jump to 0–90 %' },
        { keys: [['Home'], ['End']], action: 'First / last frame' },
        { keys: [['↑'], ['↓']], action: 'Volume ±5 %' },
        { keys: [['M']], action: 'Mute' },
        { keys: [['['], [']']], action: 'Speed −0.05 / +0.05' },
        { keys: [['R']], action: 'Loop on or off' },
      ],
    },
    {
      title: 'Frame & A–B',
      rows: [
        { keys: [[','], ['.']], action: 'Previous / next frame' },
        { keys: [['Ctrl', '←'], ['Ctrl', '→']], action: 'Back / forward one frame' },
        { keys: [['{'], ['}']], action: 'Previous / next keyframe' },
        { keys: [['A'], ['B']], action: 'Set the A–B start / end' },
        { keys: [['Backspace']], action: 'Clear the A–B range' },
        { keys: [['Ctrl', 'G']], action: 'Go to a frame or time' },
        { keys: [['T']], action: 'Copy the timestamp' },
        { keys: [['Shift', 'C']], action: 'Copy a link to this frame' },
      ],
    },
    {
      title: 'Compare',
      rows: [
        { keys: [['Shift', 'D']], action: 'Add Mode on or off' },
        { keys: [['X']], action: 'Swap sides (2 videos)' },
        { keys: [['-'], ['+']], action: 'Offset of the video under the pointer' },
        { keys: [['←'], ['→']], action: 'Move the focused divider (Shift: 10 %)' },
        { keys: [['Ctrl', 'C']], action: 'Copy the view' },
      ],
    },
    {
      title: 'View & Tools',
      rows: [
        { keys: [['F']], action: 'Theater fullscreen' },
        { keys: [['Z']], action: 'Picture size: Fit, Fill, Stretch, 100 %' },
        { keys: [['S'], ['Ctrl', 'C']], action: 'Save / copy the frame' },
        { keys: [['I']], action: 'About this video' },
        { keys: [['W']], action: 'Scopes' },
        { keys: [['C']], action: 'Subtitles on or off' },
        { keys: [['?']], action: 'Keyboard shortcuts' },
        { keys: [['Esc']], action: 'Close' },
      ],
    },
  ];

  const chrome = $derived(fromSignal(session.chrome));
  const open = $derived(chrome.current.overlay === 'shortcuts');

  let card = $state<HTMLElement>();
  const keepCardKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS, ...PAGE_KEYS, ' ', 'Enter']);

  const close = (): void => session.execute({ type: 'closeOverlay' });

  $effect(() => (open ? claimEscape(window, close) : undefined));

  $effect(() => {
    if (!open || !card) return;
    const el = card;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    el.focus({ preventScroll: true });
    return () => {
      const now = document.activeElement;
      const lost = !now || now === document.body || el.contains(now);
      if (lost && before?.isConnected) before.focus({ preventScroll: true });
    };
  });

  const stop = (event: Event): void => event.stopPropagation();

  function onBackdropClick(event: MouseEvent): void {
    event.stopPropagation();
    if (event.target === event.currentTarget) close();
  }
</script>

{#if open}
  <!-- The dimmer is a pointer shortcut; the keyboard closes with Esc or the Close button. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    data-shortcuts-backdrop
    onclick={onBackdropClick}
    ondblclick={stop}
    onpointerdown={stop}
    onwheel={stop}
    class="absolute inset-0 z-[11] box-border flex items-center justify-center bg-[color-mix(in_srgb,var(--vpe-bg)_55%,transparent)] p-2"
  >
    <div
      bind:this={card}
      role="dialog"
      tabindex="-1"
      aria-label="Keyboard shortcuts"
      data-shortcuts
      onkeydown={keepCardKeys}
      class={[
        'vpe-card box-border flex max-h-full w-[560px] max-w-full flex-col gap-2 overflow-x-hidden overflow-y-auto',
        'overscroll-contain p-3 font-sans text-[13px] shadow-high outline-none',
      ]}
    >
      <header class="flex min-w-0 shrink-0 items-center justify-between gap-2">
        <h2 class="m-0 truncate text-[14px] font-normal">Keyboard shortcuts</h2>
        <IconButton label="Close" onclick={close}><X size={ICON_SIZE} /></IconButton>
      </header>
      <div class="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-x-4 gap-y-3">
        {#each GROUPS as group (group.title)}
          <section aria-label={group.title} class="flex min-w-0 flex-col gap-1">
            <h3 class="m-0 text-[11px] font-semibold tracking-wide text-dim uppercase">{group.title}</h3>
            <dl class="m-0 flex flex-col gap-1">
              {#each group.rows as row (row.action)}
                <div class="flex min-w-0 items-center justify-between gap-3">
                  <dt class="m-0 min-w-0 truncate">{row.action}</dt>
                  <dd class="m-0 flex shrink-0 items-center gap-1 text-dim">
                    {#each row.keys as combo, c (c)}
                      {#if c > 0}<span aria-hidden="true">/</span>{/if}
                      <span class="flex items-center gap-[2px]">
                        {#each combo as key, k (k)}
                          <kbd
                            class={[
                              'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[3px] border px-1',
                              'border-(--vpe-key-border) bg-(--vpe-key-bg) font-mono text-[11px] leading-none text-(--vpe-key-fg)',
                            ]}
                          >{key}</kbd>
                        {/each}
                      </span>
                    {/each}
                  </dd>
                </div>
              {/each}
            </dl>
          </section>
        {/each}
      </div>
    </div>
  </div>
{/if}
