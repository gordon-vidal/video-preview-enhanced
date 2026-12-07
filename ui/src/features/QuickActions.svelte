<script lang="ts">
  import Search from '@lucide/svelte/icons/search';
  import { claimEscape, keepKeysLocal } from '../lib/keys';
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';

  export interface QuickActionItem {
    readonly id: string;
    readonly label: string;
    readonly group: string;
    readonly shortcut?: string;
    readonly run: () => void;
  }

  interface Props {
    open: boolean;
    session: ISessionController;
    onClose: () => void;
    extraActions?: readonly QuickActionItem[];
  }

  let { open, session, onClose, extraActions = [] }: Props = $props();

  const transport = $derived(fromSignal(session.transport));
  const chrome = $derived(fromSignal(session.chrome));

  let query = $state('');
  let cursor = $state(0);
  let inputEl = $state<HTMLInputElement>();

  const actions = $derived<readonly QuickActionItem[]>([
    {
      id: 'play', group: 'Playback', shortcut: 'Space',
      label: transport.current.playing ? 'Pause' : 'Play',
      run: () => session.execute({ type: 'togglePlay' }),
    },
    {
      id: 'step-back', group: 'Playback', shortcut: ',',
      label: 'Previous frame',
      run: () => session.execute({ type: 'step', frames: -1 }),
    },
    {
      id: 'step-fwd', group: 'Playback', shortcut: '.',
      label: 'Next frame',
      run: () => session.execute({ type: 'step', frames: 1 }),
    },
    {
      id: 'loop', group: 'Playback', shortcut: 'R',
      label: transport.current.onEnd === 'loop' ? 'Turn loop off' : 'Loop playback',
      run: () => session.execute({ type: 'setOnEnd', mode: transport.current.onEnd === 'loop' ? 'off' : 'loop' }),
    },
    {
      id: 'mute', group: 'Playback', shortcut: 'M',
      label: transport.current.muted ? 'Unmute audio' : 'Mute audio',
      run: () => session.execute({ type: 'toggleMute' }),
    },
    {
      id: 'rate-1', group: 'Playback',
      label: 'Reset speed to 1×',
      run: () => session.execute({ type: 'setRate', rate: 1 }),
    },
    {
      id: 'rate-05', group: 'Playback',
      label: 'Slow motion (0.5×)',
      run: () => session.execute({ type: 'setRate', rate: 0.5 }),
    },
    {
      id: 'rate-2', group: 'Playback',
      label: 'Fast forward (2×)',
      run: () => session.execute({ type: 'setRate', rate: 2 }),
    },
    {
      id: 'compare', group: 'View', shortcut: 'Shift+D',
      label: chrome.current.capture ? 'Stop adding to Compare' : 'Compare / Add videos',
      run: () => session.execute({ type: 'toggleCapture' }),
    },
    {
      id: 'rail', group: 'View',
      label: chrome.current.rail.open ? 'Hide Folder Rail' : 'Show Folder Rail',
      run: () => session.execute({ type: 'toggleRail' }),
    },
    {
      id: 'settings', group: 'View',
      label: 'Open Player settings',
      run: () => session.execute({ type: 'openPanel', panel: 'settings' }),
    },
    {
      id: 'shortcuts', group: 'Help', shortcut: '?',
      label: 'Keyboard shortcuts',
      run: () => session.execute({ type: 'toggleShortcuts' }),
    },
    ...extraActions,
  ]);

  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter((a) => a.label.toLowerCase().includes(q) || a.group.toLowerCase().includes(q));
  });

  $effect(() => {
    if (cursor >= filtered.length) cursor = Math.max(0, filtered.length - 1);
  });

  $effect(() => (open ? claimEscape(window, () => onClose()) : undefined));

  $effect(() => {
    if (!open) {
      query = '';
      cursor = 0;
      return;
    }
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    queueMicrotask(() => inputEl?.focus({ preventScroll: true }));
    return () => {
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  });

  function pick(item: QuickActionItem): void {
    onClose();
    item.run();
  }

  const keepNav = keepKeysLocal(['ArrowDown', 'ArrowUp', 'Enter', 'Escape']);
  function onKeyDown(event: KeyboardEvent): void {
    event.stopPropagation();
    keepNav(event);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (filtered.length) cursor = (cursor + 1) % filtered.length;
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (filtered.length) cursor = (cursor - 1 + filtered.length) % filtered.length;
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const item = filtered[cursor];
      if (item) pick(item);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  }
</script>

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    data-quick-actions-backdrop
    onclick={onClose}
    class="absolute inset-0 z-[25] flex items-start justify-center bg-bg/35 pt-6"
  >
    <div
      role="dialog"
      tabindex="-1"
      aria-label="Quick actions"
      data-quick-actions
      onclick={(e) => e.stopPropagation()}
      class="vpe-card box-border flex max-h-[calc(100%-40px)] w-[min(320px,calc(100%-24px))] flex-col overflow-hidden font-sans text-[12px]"
    >
      <div class="flex items-center gap-2 border-b border-sep px-2.5 py-1.5">
        <Search size={14} class="shrink-0 text-dim" aria-hidden="true" />
        <input
          bind:this={inputEl}
          type="text"
          role="combobox"
          aria-label="Search player actions"
          aria-expanded="true"
          aria-controls="vpe-quick-list"
          placeholder="Type a command…"
          autocomplete="off"
          spellcheck="false"
          bind:value={query}
          onkeydown={onKeyDown}
          class="min-w-0 flex-1 border-0 bg-transparent font-sans text-[12px] text-fg outline-none placeholder:text-dim"
        />
        <kbd class="rounded-[3px] border border-bd-subtle px-1 py-px font-mono text-[10px] text-dim">Esc</kbd>
      </div>
      <div id="vpe-quick-list" role="listbox" aria-label="Actions" class="flex flex-col overflow-y-auto py-1">
        {#if !filtered.length}
          <div class="px-3 py-2 text-dim">No matching commands</div>
        {/if}
        {#each filtered as item, i (item.id)}
          <button
            type="button"
            role="option"
            aria-selected={i === cursor}
            onmouseenter={() => { cursor = i; }}
            onclick={() => pick(item)}
            class={[
              'flex h-[26px] w-full cursor-pointer items-center justify-between gap-2 border-0 px-3 text-left font-sans text-[12px] text-fg',
              i === cursor ? 'bg-row-hover' : 'bg-transparent',
            ]}
          >
            <span class="truncate">{item.label}</span>
            <span class="flex shrink-0 items-center gap-1.5">
              <span class="text-[10px] text-dim">{item.group}</span>
              {#if item.shortcut}
                <kbd class="rounded-[3px] border border-bd-subtle bg-fill-subtle px-1 py-px font-mono text-[10px] text-dim">{item.shortcut}</kbd>
              {/if}
            </span>
          </button>
        {/each}
      </div>
    </div>
  </div>
{/if}
