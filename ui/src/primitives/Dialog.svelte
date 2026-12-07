<script lang="ts">
  import { Dialog } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { POINTER_SHIELD, restoreFocus, stopEvents } from '../lib/attach';
  import { claimModal } from '../lib/inputRouter';
  import { claimEscape } from '../lib/keys';
  import { useOverlayHost } from '../lib/overlay';

  interface Props {
    /** The caller owns the state; the dialog asks to close through `onClose` and never closes itself. */
    open: boolean;
    label: string;
    onClose: () => void;
    children: Snippet;
    /** Names the surface for the page: `data-<name>` on the card and `data-<name>-backdrop` on the dimmer. */
    name: string;
    /** A key that closes the dialog from anywhere while it is open (the sheet's own toggle). */
    toggleKey?: string;
    /** The element to focus on open; the card itself when absent or not yet there. */
    initialFocus?: () => HTMLElement | null | undefined;
    layer?: 'modal' | 'palette';
    align?: 'center' | 'top';
    class?: string;
    backdropClass?: string;
  }

  let {
    open, label, onClose, children, name, toggleKey, initialFocus, layer = 'modal', align = 'center',
    class: className, backdropClass,
  }: Props = $props();

  const host = useOverlayHost();

  let card = $state<HTMLElement | null>(null);
  let giveFocusBack: ((within?: Element | null) => void) | null = null;

  // Before the DOM updates, so the opener still has focus when Bits moves it into the card.
  $effect.pre(() => {
    if (open) giveFocusBack = restoreFocus();
  });

  $effect(() => (open ? claimEscape(window, () => onClose()) : undefined));
  $effect(() => (open ? claimModal(window, { container: () => card ?? undefined, onClose: () => onClose(), toggleKey }) : undefined));

  const OVERLAY_SHIELD = POINTER_SHIELD.filter((type) => type !== 'click');

  /** The dimmer closes on a click; a click on it never reaches the stage. Its own handler stops it, since `stopEvents` would skip it. */
  function onBackdropClick(event: MouseEvent): void {
    event.stopPropagation();
    onClose();
  }

  /** Outside presses and Escape belong to the dimmer and the claim above, not to Bits UI's own close. */
  const keepOpen = (event: Event): void => event.preventDefault();

  function onOpenAutoFocus(event: Event): void {
    event.preventDefault();
    queueMicrotask(() => (initialFocus?.() ?? card)?.focus({ preventScroll: true }));
  }

  function onCloseAutoFocus(event: Event): void {
    event.preventDefault();
    giveFocusBack?.(card);
    giveFocusBack = null;
  }

  /** A modal: no key reaches the player's hotkeys. Escape is claimed above; Tab cycles inside through Bits UI. */
  function onKeyDown(event: KeyboardEvent): void {
    event.stopPropagation();
    if (toggleKey && event.key === toggleKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      onClose();
    }
  }

  const layerClass = $derived(layer === 'palette' ? 'z-palette' : 'z-modal');
  const dimmer = $derived(backdropClass ?? 'bg-[color-mix(in_srgb,var(--vpe-bg)_55%,transparent)]');
  const backdropAttrs = $derived({ [`data-${name}-backdrop`]: '' });
  const cardAttrs = $derived({ [`data-${name}`]: '' });
</script>

<Dialog.Root {open} onOpenChange={(next) => { if (!next) onClose(); }}>
  <Dialog.Portal to={host.portalTarget}>
    <div
      class={[
        'pointer-events-none absolute inset-0 box-border flex justify-center p-2',
        align === 'top' ? 'items-start pt-6' : 'items-center',
      ]}
    >
      <Dialog.Overlay
        {...backdropAttrs}
        onclick={onBackdropClick}
        {@attach stopEvents(...OVERLAY_SHIELD)}
        class={['pointer-events-auto absolute inset-0', layerClass, dimmer]}
      />
      <Dialog.Content
        bind:ref={card}
        {...cardAttrs}
        aria-label={label}
        tabindex={-1}
        onInteractOutside={keepOpen}
        onEscapeKeydown={keepOpen}
        preventScroll={false}
        preventBodyPointerEvents={false}
        {onOpenAutoFocus}
        {onCloseAutoFocus}
        onkeydown={onKeyDown}
        {@attach stopEvents(...POINTER_SHIELD)}
        class={['vpe-card pointer-events-auto relative box-border outline-none', layerClass, className]}
      >
        {@render children()}
      </Dialog.Content>
    </div>
  </Dialog.Portal>
</Dialog.Root>
