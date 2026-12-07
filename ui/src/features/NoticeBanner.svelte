<script lang="ts">
  import X from '@lucide/svelte/icons/x';
  import { POINTER_SHIELD, stopEvents } from '../lib/attach';
  import { ICON_SIZE } from '../lib/icons';
  import type { PageNoticeSource } from '../lib/notices';
  import { intoMessageStack, useOverlayHost } from '../lib/overlay';
  import type { ISessionController, NoticeView, ShownButton, ShownNotice } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import Button from '../primitives/Button.svelte';
  import IconButton from '../primitives/IconButton.svelte';

  interface Props {
    session: ISessionController;
    /** Shows this notice instead of the session's first one; null shows none. */
    notice?: NoticeView | null;
    /** false: no filled button, when no action is the main one. */
    mainAction?: boolean;
    /** The page's own notice (theater fullscreen, slow playback...), shown above the session's. */
    page?: PageNoticeSource | null;
  }

  interface CardButton {
    readonly key: string;
    readonly label: string;
    readonly title?: string | undefined;
    readonly main: boolean;
    readonly run: () => void;
  }

  let { session, notice, mainAction = true, page = null }: Props = $props();

  const host = useOverlayHost();
  const chrome = $derived(fromSignal(session.chrome));
  const shown = $derived(notice === undefined ? (chrome.current.notices[0] ?? null) : notice);
  const pageNotice = $derived(page ? fromSignal(page.current) : null);

  const pageButtons = (source: PageNoticeSource, n: ShownNotice): CardButton[] => {
    const slots: [string, ShownButton | null][] = [['action', n.action], ['settings', n.settings], ['hide', n.hide]];
    return slots.flatMap(([key, b]) => (b ? [{ key, label: b.label, title: b.title, main: key === 'action', run: () => source.press(b) }] : []));
  };
</script>

{#snippet card(id: string, text: string, dismiss: (() => void) | null, buttons: readonly CardButton[])}
  <section
    data-notice={id}
    aria-label="Notice"
    {@attach intoMessageStack(host)}
    {@attach stopEvents(...POINTER_SHIELD)}
    class={[
      'vpe-card pointer-events-auto order-1 box-border flex max-w-full shrink-0',
      'flex-col gap-2 py-2 pr-2 pl-3 font-sans text-[12px] leading-[1.45] shadow-low [overflow-wrap:anywhere]',
    ]}
  >
    <div class="flex items-start gap-2">
      <p aria-live="polite" class="m-0 min-w-0 flex-1 py-[3px]">{text}</p>
      {#if dismiss}
        <IconButton label="Dismiss" class="-my-[3px]" onclick={dismiss}>
          <X size={ICON_SIZE} />
        </IconButton>
      {/if}
    </div>
    {#if buttons.length}
      <div class="flex flex-wrap gap-2">
        {#each buttons as b (b.key)}
          <Button size="sm" variant={b.main ? 'primary' : 'secondary'} title={b.title} onclick={b.run}>{b.label}</Button>
        {/each}
      </div>
    {/if}
  </section>
{/snippet}

{#if page && pageNotice?.current}
  {@const source = page}
  {@const n = pageNotice.current}
  {@render card(`page:${n.kind || 'notice'}`, n.text, () => { source.closeByUser(); }, pageButtons(source, n))}
{/if}
{#if shown}
  {@const n = shown}
  {@render card(
    n.id,
    n.text,
    n.dismissible ? () => session.execute({ type: 'dismissNotice', id: n.id }) : null,
    n.actions.map((action, i) => ({
      key: action.id, label: action.label, main: mainAction && i === 0,
      run: () => session.execute({ type: 'noticeAction', id: n.id, actionId: action.id, revision: n.revision }),
    })),
  )}
{/if}
