<script lang="ts">
  import X from '@lucide/svelte/icons/x';
  import { ICON_SIZE } from '../lib/icons';
  import { claimEscape } from '../lib/keys';
  import type { ISessionController } from '../lib/session';
  import { DEFAULT_JUMPS, isMacPlatform, shortcutGroups, type ShortcutJumps } from '../lib/shortcuts';
  import { fromSignal } from '../lib/signal.svelte';
  import IconButton from '../primitives/IconButton.svelte';

  interface Props {
    session: ISessionController;
    /** Names ⌘ instead of Ctrl; detected from the browser when left out. */
    mac?: boolean;
    jump?: ShortcutJumps;
  }

  let { session, mac, jump = DEFAULT_JUMPS }: Props = $props();

  const chrome = $derived(fromSignal(session.chrome));
  const layout = $derived(fromSignal(session.layout));
  const open = $derived(chrome.current.overlay === 'shortcuts');
  const compare = $derived(layout.current.mode === 'compare' && layout.current.tiles.length >= 2);
  const groups = $derived(shortcutGroups({ compare, mac: mac ?? isMacPlatform(), jump }));

  let card = $state<HTMLElement>();

  const close = (): void => session.execute({ type: 'closeOverlay' });

  $effect(() => (open ? claimEscape(window, close) : undefined));

  $effect(() => {
    if (!open || !card) return;
    const el = card;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    el.focus({ preventScroll: true });
    // Even if focus momentarily leaves the dialog (e.g. to body), keep player hotkeys blocked while modal is open.
    const onWindowKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') return;
      if (event.target instanceof Node && el.contains(event.target)) return;
      event.stopPropagation();
      if (event.key === '?') {
        event.preventDefault();
        close();
      } else if (event.key === 'Tab') {
        event.preventDefault();
        el.focus({ preventScroll: true });
      }
    };
    window.addEventListener('keydown', onWindowKey, { capture: true });
    return () => {
      window.removeEventListener('keydown', onWindowKey, { capture: true });
      const now = document.activeElement;
      const lost = !now || now === document.body || el.contains(now);
      if (lost && before?.isConnected) before.focus({ preventScroll: true });
    };
  });

  const stop = (event: Event): void => event.stopPropagation();

  /** A modal sheet: no key reaches the player's hotkeys, and Tab cycles inside (Escape is claimed above). */
  function onCardKey(event: KeyboardEvent): void {
    event.stopPropagation();
    if (event.key === '?') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== 'Tab' || !card) return;
    event.preventDefault();
    const stops = [...card.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])')];
    if (!stops.length) return;
    const at = stops.indexOf(document.activeElement as HTMLElement);
    const next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at + 1) % stops.length;
    stops[next]?.focus();
  }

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
    class="absolute inset-0 z-[13] box-border flex items-center justify-center bg-[color-mix(in_srgb,var(--vpe-bg)_55%,transparent)] p-2"
  >
    <div
      bind:this={card}
      role="dialog"
      tabindex="-1"
      aria-label="Keyboard shortcuts"
      data-shortcuts
      onkeydown={onCardKey}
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
        {#each groups as group (group.title)}
          <section aria-label={group.title} class="flex min-w-0 flex-col gap-1">
            <h3 class="m-0 text-[11px] font-semibold tracking-wide text-dim uppercase">{group.title}</h3>
            <dl class="m-0 flex flex-col gap-1">
              {#each group.rows as row, r (r)}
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
