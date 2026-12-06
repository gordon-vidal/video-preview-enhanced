<script lang="ts">
  import X from '@lucide/svelte/icons/x';
  import { ICON_SIZE } from '../lib/icons';
  import { intoMessageStack, useOverlayHost } from '../lib/overlay';
  import type { ISessionController, NoticeView } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import Button from '../primitives/Button.svelte';
  import IconButton from '../primitives/IconButton.svelte';

  interface Props {
    session: ISessionController;
    /** Shows this notice instead of the session's first one; null shows none. */
    notice?: NoticeView | null;
    /** false: no filled button, when no action is the main one. */
    mainAction?: boolean;
  }

  let { session, notice, mainAction = true }: Props = $props();

  const host = useOverlayHost();
  const chrome = $derived(fromSignal(session.chrome));
  const shown = $derived(notice === undefined ? (chrome.current.notices[0] ?? null) : notice);

  const stop = (event: Event): void => event.stopPropagation();
</script>

{#if shown}
  {@const n = shown}
  <!-- Delegated handlers, not native ones: the card's own buttons still get the event, the stage under it does not. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <section
    data-notice={n.id}
    aria-label="Notice"
    {@attach intoMessageStack(host)}
    onclick={stop}
    ondblclick={stop}
    onpointerdown={stop}
    onpointerup={stop}
    onmousedown={stop}
    onmouseup={stop}
    onwheel={stop}
    class={[
      'vpe-card pointer-events-auto order-1 box-border flex max-w-full shrink-0',
      'flex-col gap-2 py-2 pr-2 pl-3 font-sans text-[12px] leading-[1.45] shadow-low [overflow-wrap:anywhere]',
    ]}
  >
    <div class="flex items-start gap-2">
      <p aria-live="polite" class="m-0 min-w-0 flex-1 py-[3px]">{n.text}</p>
      {#if n.dismissible}
        <IconButton label="Dismiss" class="-my-[3px]" onclick={() => session.execute({ type: 'dismissNotice', id: n.id })}>
          <X size={ICON_SIZE} />
        </IconButton>
      {/if}
    </div>
    {#if n.actions.length}
      <div class="flex flex-wrap gap-2">
        {#each n.actions as action, i (action.id)}
          <Button size="sm" variant={mainAction && i === 0 ? 'primary' : 'secondary'}
            onclick={() => session.execute({ type: 'noticeAction', id: n.id, actionId: action.id, revision: n.revision })}>
            {action.label}
          </Button>
        {/each}
      </div>
    {/if}
  </section>
{/if}
