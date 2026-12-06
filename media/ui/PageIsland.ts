import { render, type ComponentChild } from 'preact';

/**
 * A Preact tree inside an element of the page's markup. The first render takes the element's own children aside;
 * dispose ends the tree and puts them back, so the next mount on the same document starts from the same markup.
 */
export class PageIsland {
  private taken: ChildNode[] | null = null;
  private disposed = false;

  constructor(readonly el: HTMLElement) {}

  get rendered(): boolean { return this.taken !== null; }

  render(vnode: ComponentChild): void {
    if (this.disposed) return;
    if (!this.taken) {
      this.taken = [...this.el.childNodes];
      this.el.replaceChildren();
    }
    render(vnode, this.el);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (!this.taken) return;
    render(null, this.el);
    this.el.replaceChildren(...this.taken);
    this.taken = null;
  }
}
