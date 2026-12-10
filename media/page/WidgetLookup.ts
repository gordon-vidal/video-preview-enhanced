import type { KnownWidgets, PageWidgets } from './types';

type Globals = Partial<KnownWidgets> & { readonly document?: Document; readonly [name: string]: unknown };

/** The classic scripts' modules: a test's own first, then the window's, then the global scope's. */
export class WidgetLookup {
  private readonly win: Globals | null;
  private readonly G: Globals;

  constructor(
    private readonly widgets: PageWidgets,
    win: Window | null,
  ) {
    // Classic scripts publish their modules on the window: the one cast from the browser's globals to their types.
    this.win = win as unknown as Globals | null;
    this.G = globalThis as unknown as Globals;
  }

  /** Lent to the legacy parts, which look modules up by name. */
  readonly byName = (name: string): unknown => this.widgets[name] || (this.win && this.win[name]) || this.G[name];

  get<K extends keyof KnownWidgets>(name: K): KnownWidgets[K] | undefined {
    return this.byName(name) as KnownWidgets[K] | undefined;
  }

  /** The window's or the global scope's only, never a test's widget. */
  global<K extends keyof Globals>(name: K): Globals[K] | undefined {
    return (this.win && this.win[name]) || this.G[name];
  }

  require<K extends keyof KnownWidgets>(name: K): KnownWidgets[K] {
    const v = this.get(name);
    if (!v) throw new Error(`VpeUnified.boot: ${name} is missing`);
    return v;
  }
}
