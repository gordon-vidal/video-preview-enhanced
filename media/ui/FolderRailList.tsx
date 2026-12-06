import { render } from 'preact';
import type { FolderRailRow } from '../session/FolderRail';

const svg = (size: number, body: string, fill = 'none'): string => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${fill}" stroke="${fill === 'none' ? 'currentColor' : 'none'}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICON = {
  up: svg(13, '<path d="M9 14L4 9l5-5"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>'),
  dir: svg(13, '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  playing: svg(11, '<path d="M8 5v14l11-7z"/>', 'currentColor'),
  video: svg(13, '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3V9z"/>'),
  file: svg(13, '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>'),
  cmp: svg(11, '<rect x="2.5" y="4.5" width="19" height="15" rx="1.5"/><path d="M12 4.5v15"/>'),
};

const iconOf = (r: FolderRailRow): string => {
  if (r.kind === 'up') return ICON.up;
  if (r.kind === 'dir') return ICON.dir;
  if (r.kind === 'video') return r.active ? ICON.playing : ICON.video;
  return ICON.file;
};

/** The row's element id: `aria-activedescendant` names it. */
export const railRowDomId = (id: string): string => `rail-${id.replace('.', '-')}`;

export interface FolderRailListProps {
  readonly empty: string | null;
  readonly rows: readonly FolderRailRow[];
  readonly onRow: (id: string) => void;
  readonly onEnter: (id: string) => void;
  readonly onLeave: (id: string) => void;
  readonly onCompare: (id: string) => void;
}

export function FolderRailList(p: FolderRailListProps) {
  return (
    <>
      {p.empty !== null ? <div class="r-empty">{p.empty}</div> : null}
      {p.rows.map((r) => (
        <div
          key={r.id}
          class={`r-row${r.active ? ' active' : ''}${r.inCompare ? ' in-cmp' : ''}${r.kind === 'file' ? ' dim' : ''}${r.cursor ? ' cur' : ''}`}
          id={railRowDomId(r.id)}
          role="option"
          aria-selected={r.active || r.inCompare}
          title={r.kind === 'up' ? 'Parent folder' : r.inCompare ? 'In Compare — click to remove' : undefined}
          data-id={r.id}
          onClick={() => p.onRow(r.id)}
          onMouseEnter={() => p.onEnter(r.id)}
          onMouseLeave={() => p.onLeave(r.id)}
        >
          <span class="r-ico" dangerouslySetInnerHTML={{ __html: iconOf(r) }} />
          <span class="r-name" title={r.kind === 'up' ? undefined : r.name}>
            {r.name}
          </span>
          {r.col !== null ? <span class={`r-col${r.canCompare ? ' cmp-able' : ''}`}>{r.col}</span> : null}
          {r.canCompare ? (
            <button
              type="button"
              class="r-cmp"
              title={r.compareTitle}
              aria-label={r.compareLabel}
              tabIndex={-1}
              dangerouslySetInnerHTML={{ __html: ICON.cmp }}
              onClick={(e) => {
                e.stopPropagation();
                p.onCompare(r.id);
              }}
            />
          ) : null}
        </div>
      ))}
    </>
  );
}

export function renderFolderRailList(container: Element, props: FolderRailListProps): void {
  render(<FolderRailList {...props} />, container);
}

export function unmountFolderRailList(container: Element): void {
  render(null, container);
}
