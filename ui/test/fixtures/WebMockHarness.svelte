<script lang="ts">
  import '../../src/workbench/workbench.css';
  import WebMock from '../../src/workbench/web/WebMock.svelte';
  import type { WebPage } from '../../src/workbench/web/WebDemoSession';

  interface Props {
    page: WebPage;
    width: number;
    height: number;
    touch?: boolean;
    log?: (line: string) => void;
  }

  let { page, width, height, touch = true, log = () => {} }: Props = $props();
</script>

<div class="vpe-theme-web-dark fixed top-0 left-0" style:width="{width}px" style:height="{height}px">
  <WebMock {page} {touch} {log} />
</div>
