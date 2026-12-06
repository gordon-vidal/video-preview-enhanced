import { mount, unmount } from 'svelte';
import PlayerShell from './features/PlayerShell.svelte';
import type { PageViewContext, PageViewHandle, PageViewMount } from './lib/clock';

/** Mounts the Svelte player into `ctx.root`; the session, the platform and the surfaces stay the caller's. */
export const mountSvelte: PageViewMount = (ctx: PageViewContext): PageViewHandle => {
  const app = mount(PlayerShell, { target: ctx.root, props: { session: ctx.session, surfaces: ctx.surfaces } });
  let mounted = true;
  const dispose = (): void => {
    if (!mounted) return;
    mounted = false;
    void unmount(app);
  };
  ctx.scope.onDispose(dispose);
  return { dispose };
};
