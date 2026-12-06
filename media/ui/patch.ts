/** A leaf's text, written only when it changes: a leaf drawn on every frame must not dirty the page when it holds. */
export function setText(el: HTMLElement | null, text: string): void {
  if (!el) return;
  const node = el.firstChild as Text | null;
  if (!node) el.textContent = text;
  else if (node.data !== text) node.data = text;
}
