import { render } from 'preact';

export interface FolderRailRow {
  id: string;
  domId: string;
  name: string;
  isUp: boolean;
  active: boolean;
  inCompare: boolean;
  dim: boolean;
  iconHtml: string;
  colText: string | null;
  canCompare: boolean;
  compareTitle: string;
  compareLabel: string;
  cmpIconHtml: string;
}

export interface FolderRailListProps {
  empty: string | null;
  rows: FolderRailRow[];
  onRow: (id: string) => void;
  onEnter: (id: string) => void;
  onLeave: (id: string) => void;
  onCompare: (id: string) => void;
}

export function FolderRailList(p: FolderRailListProps) {
  return (
    <>
      {p.empty !== null ? <div class="r-empty">{p.empty}</div> : null}
      {p.rows.map((r) => (
        <div
          key={r.id}
          class={`r-row${r.active ? ' active' : ''}${r.inCompare ? ' in-cmp' : ''}${r.dim ? ' dim' : ''}`}
          id={r.domId}
          role="option"
          aria-selected={r.active || r.inCompare}
          title={r.isUp ? 'Parent folder' : r.inCompare ? 'In Compare — click to remove' : undefined}
          data-id={r.id}
          onClick={() => p.onRow(r.id)}
          onMouseEnter={() => p.onEnter(r.id)}
          onMouseLeave={() => p.onLeave(r.id)}
        >
          <span class="r-ico" dangerouslySetInnerHTML={{ __html: r.iconHtml }} />
          <span class="r-name" title={r.isUp ? undefined : r.name}>
            {r.name}
          </span>
          {r.colText !== null ? <span class={`r-col${r.canCompare ? ' cmp-able' : ''}`}>{r.colText}</span> : null}
          {r.canCompare ? (
            <button
              type="button"
              class="r-cmp"
              title={r.compareTitle}
              aria-label={r.compareLabel}
              tabIndex={-1}
              dangerouslySetInnerHTML={{ __html: r.cmpIconHtml }}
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

// Mounted afresh every time: the rail toggles `.cur` and `.in-cmp` on the rows itself, so a props diff would miss them.
export function renderFolderRailList(container: Element, props: FolderRailListProps): void {
  render(null, container);
  container.textContent = '';
  render(<FolderRailList {...props} />, container);
}
