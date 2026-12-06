<script lang="ts" module>
  export interface LifecycleAction {
    readonly id: string;
    readonly label: string;
  }

  export interface LifecycleError {
    readonly message: string;
    readonly detail?: string;
    /** The one main action, filled. */
    readonly action?: LifecycleAction | null;
    readonly secondary?: readonly LifecycleAction[];
  }
</script>

<script lang="ts">
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import Button from '../primitives/Button.svelte';

  interface Props {
    /** Loading follows the session's transport.loading unless `loading` is given. */
    session?: ISessionController;
    loading?: boolean;
    /** The status line under the loading ring (one per Compare tile when several). */
    status?: string | readonly string[];
    /** An error replaces the loading state. */
    error?: LifecycleError | null;
    onAction?: (id: string) => void;
  }

  let { session, loading, status, error = null, onAction }: Props = $props();

  const transport = $derived(session ? fromSignal(session.transport) : null);
  const busy = $derived(loading ?? (transport ? transport.current.loading.length > 0 : false));
  const lines = $derived(status === undefined ? [] : typeof status === 'string' ? [status] : status);

  const showing = $derived.by(() => (error ? Symbol('showing') : null));
  let pressed = $state.raw<symbol | null>(null);

  function press(id: string): void {
    if (!showing || pressed === showing) return;
    pressed = showing;
    onAction?.(id);
  }

  const stop = (event: Event): void => event.stopPropagation();
</script>

{#if error}
  {@const e = error}
  <!-- Delegated handlers, not native ones: the card's own buttons still get the event, the stage under it does not. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <div
    role="alert"
    data-lifecycle="error"
    onclick={stop}
    ondblclick={stop}
    onpointerdown={stop}
    onpointerup={stop}
    onmousedown={stop}
    onmouseup={stop}
    onwheel={stop}
    class={[
      'vpe-card absolute inset-0 z-[5] m-auto box-border flex h-max max-h-[calc(100%-16px)] w-[min(420px,calc(100%-32px))]',
      'flex-col items-start gap-1 overflow-auto px-4 py-3 text-left font-sans text-[12px] leading-[1.45] shadow-high',
      '[overflow-wrap:anywhere]',
    ]}
  >
    <p class="m-0 max-w-full text-[13px] font-semibold">{e.message}</p>
    {#if e.detail}<p class="m-0 text-dim">{e.detail}</p>{/if}
    {#if e.action || e.secondary?.length}
      <div class="mt-2 flex flex-wrap gap-2">
        {#if e.action}
          {@const main = e.action}
          <Button size="sm" variant="primary" disabled={pressed === showing} onclick={() => press(main.id)}>{main.label}</Button>
        {/if}
        {#each e.secondary ?? [] as action (action.id)}
          <Button size="sm" onclick={() => onAction?.(action.id)}>{action.label}</Button>
        {/each}
      </div>
    {/if}
  </div>
{:else if busy}
  <div
    role="status"
    aria-label={lines.length ? lines.join('. ') : 'Loading'}
    data-lifecycle="loading"
    class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 font-sans text-[12px] text-fg"
  >
    <span
      aria-hidden="true"
      class="block size-[28px] animate-spin rounded-full border-2 border-current border-t-transparent opacity-70 motion-reduce:animate-[spin_3s_linear_infinite]"
    ></span>
    {#each lines as line, i (i)}<span>{line}</span>{/each}
  </div>
{/if}
