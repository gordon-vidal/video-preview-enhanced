<script lang="ts">
  import PlayerShell from '../../src/features/PlayerShell.svelte';
  import type { ClipSurfacePort } from '../../src/lib/clock';
  import type { FolderRailSource } from '../../src/lib/folder';
  import type { HostActions, UiPrefsStore } from '../../src/lib/host';
  import type { MediaInfoControls } from '../../src/lib/inspect';
  import type { ISessionController } from '../../src/lib/session';

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort;
    folder?: FolderRailSource;
    actions?: HostActions;
    prefs?: UiPrefsStore;
    mediaInfo?: MediaInfoControls;
    height?: 400 | 600;
  }

  let { session, surfaces, folder, actions, prefs, mediaInfo, height = 600 }: Props = $props();

  const HEIGHTS = { 400: 'h-[400px]', 600: 'h-[600px]' } as const;
</script>

<div data-testid="player" class={['vpe-theme-vscode-dark box-border w-[900px]', HEIGHTS[height]]}>
  <PlayerShell {session} {surfaces} {folder} {actions} {prefs} {mediaInfo} />
</div>
