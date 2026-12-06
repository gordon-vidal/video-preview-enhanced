import { renderToString } from 'preact-render-to-string';
import { MutedIcon, PauseIcon, PlayIcon } from './barIcons';
import { HostBar } from './PlayerBar';

export type BarVariant = 'compare/folder' | 'compare/no-folder' | 'no-compare/folder' | 'no-compare/no-folder';

/** The player's markup the host writes into the page (tools/build-ui.js): the same components the page mounts over it. */
export function hostMarkup(): { bar: Record<BarVariant, string>; playFlash: string; unmutePill: string } {
  const bar = (canCompare: boolean, folder: boolean) =>
    renderToString(<div id="bar"><HostBar layout={{ canCompare, folder }} /></div>);
  return {
    bar: {
      'compare/folder': bar(true, true),
      'compare/no-folder': bar(true, false),
      'no-compare/folder': bar(false, true),
      'no-compare/no-folder': bar(false, false),
    },
    playFlash: renderToString(<div id="playFlash" aria-hidden="true"><PlayIcon /><PauseIcon /></div>),
    unmutePill: renderToString(<button id="unmutePill" type="button" hidden><MutedIcon />Click to unmute</button>),
  };
}
