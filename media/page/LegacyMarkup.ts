/** The page's own layers the Svelte player keeps: the subtitles the page draws over the picture. */
const KEPT_LAYERS = ['subs'];
const SVELTE_ROOT_ID = 'vpe-svelte';

interface Placed {
  readonly node: Node;
  readonly parent: Node;
  readonly next: Node | null;
}

/**
 * The legacy view's markup (src/unified-html.js) out of the page while the Svelte player runs alone: no hidden bar,
 * stage or menus stay laid out under it, in the accessibility tree or in the way of its keys. `restore` puts every node
 * back where it was, so a page that ends is as it was before.
 */
export class LegacyMarkup {
  private constructor(private readonly placed: readonly Placed[]) {}

  static detach(doc: Document): LegacyMarkup {
    const placed: Placed[] = [];
    const take = (node: Node, then?: (n: Node) => void): void => {
      const parent = node.parentNode;
      if (!parent) return;
      placed.push({ node, parent, next: node.nextSibling });
      parent.removeChild(node);
      then?.(node);
    };
    const body = doc.body;
    for (const id of KEPT_LAYERS) {
      const layer = doc.getElementById(id);
      if (layer) take(layer, (n) => body.appendChild(n));
    }
    const kept = new Set(KEPT_LAYERS);
    for (const child of [...body.children]) {
      if (child.id === SVELTE_ROOT_ID || kept.has(child.id) || child.tagName === 'SCRIPT') continue;
      take(child);
    }
    return new LegacyMarkup(placed);
  }

  restore(): void {
    for (const { node, parent, next } of [...this.placed].reverse()) {
      node.parentNode?.removeChild(node);
      parent.insertBefore(node, next && next.parentNode === parent ? next : null);
    }
  }
}
