<script lang="ts">
  import { INSPECTOR_OPTIONS, SCOPE_OPTIONS, type InspectionPort, type InspectorMode, type ScopeMode } from '../../lib/inspect';
  import { fromSignal } from '../../lib/signal.svelte';
  import SegmentedControl from '../../primitives/SegmentedControl.svelte';
  import Switch from '../../primitives/Switch.svelte';

  interface Props {
    inspection: InspectionPort;
  }

  let { inspection }: Props = $props();

  const view = $derived(fromSignal(inspection.state));
  const st = $derived(view.current);

  // A switch turned back on resumes the mode it last showed.
  let lastScope = $state<ScopeMode>('waveform');
  let lastInspector = $state<InspectorMode>('loupe');
  $effect(() => { if (st.scopes) lastScope = st.scopes; });
  $effect(() => { if (st.inspector) lastInspector = st.inspector; });

  const XRAY_MISSING = 'Codec X-ray needs the built-in decoder engine, which this video does not use';
</script>

<section aria-label="Inspect" data-tools-inspect class="flex flex-col gap-0.5">
  <div class="px-1.5 py-0.5 text-[11px] font-semibold tracking-wider text-dim uppercase">Inspect</div>
  <div class="flex flex-col px-2 text-[12px]">
    <div data-inspect-row="scopes" class="flex items-center justify-between gap-2">
      <Switch label="Scopes" checked={!!st.scopes} onChange={(on) => inspection.setScopes(on ? lastScope : null)} />
      <kbd class="font-mono text-[11px] text-dim">W</kbd>
    </div>
    {#if st.scopes}
      <div class="pb-1 pl-1">
        <SegmentedControl label="Scope" value={st.scopes} options={SCOPE_OPTIONS} onChange={(m) => inspection.setScopes(m)} />
      </div>
    {/if}
    {#if !st.multi}
      <div data-inspect-row="pixel" class="flex items-center justify-between gap-2">
        <Switch label="Pixel inspector" checked={!!st.inspector} onChange={(on) => inspection.setInspector(on ? lastInspector : null)} />
        <kbd class="font-mono text-[11px] text-dim">X</kbd>
      </div>
      {#if st.inspector}
        <div class="pb-1 pl-1">
          <SegmentedControl label="Pixel inspector mode" value={st.inspector} options={INSPECTOR_OPTIONS}
            onChange={(m) => inspection.setInspector(m)} />
        </div>
      {/if}
    {/if}
    <div data-inspect-row="stats" class="flex items-center justify-between gap-2">
      <Switch label="Stats" checked={st.stats} onChange={() => inspection.toggleStats()} />
      <kbd class="font-mono text-[11px] text-dim">Shift+I</kbd>
    </div>
    <div data-inspect-row="xray" title={st.xrayAvailable ? undefined : XRAY_MISSING} class="flex items-center justify-between gap-2">
      <Switch label="Codec X-ray" checked={st.xray} disabled={!st.xrayAvailable} onChange={() => inspection.toggleXray()} />
      <kbd class="font-mono text-[11px] text-dim">Shift+X</kbd>
    </div>
  </div>
</section>
