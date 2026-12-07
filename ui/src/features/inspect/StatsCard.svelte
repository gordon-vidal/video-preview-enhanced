<script lang="ts">
  interface Props {
    text: string;
    /** Px kept free at the bottom: the floating bar sits there. */
    clearBottom?: number;
  }

  let { text, clearBottom = 0 }: Props = $props();
</script>

<div
  role="status"
  aria-label="Stats"
  data-stats-card
  style:bottom="{8 + clearBottom}px"
  class="vpe-card pointer-events-none absolute left-2 box-border max-h-[60%] max-w-[min(420px,calc(100%-16px))] overflow-hidden p-2 shadow-low"
>
  <pre class="m-0 font-mono text-[11px] leading-[1.35] whitespace-pre-wrap text-fg">{text || 'Reading stats…'}</pre>
</div>
