import type { Attachment } from 'svelte/attachments';

const DROP_TYPES = ['text/uri-list', 'application/vnd.code.uri-list', 'resourceurls'];

function carriesVideo(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return Boolean(types) && DROP_TYPES.some((t) => Array.from(types!).includes(t));
}

/** True while a file drag that could carry a video is over the element it is attached to. */
export class DropHint {
  dropping = $state(false);
  #depth = 0;

  readonly #end = (): void => {
    this.#depth = 0;
    this.dropping = false;
  };

  readonly attach: Attachment<HTMLElement> = (node) => {
    const lifetime = new AbortController();
    const opts = { signal: lifetime.signal };
    node.addEventListener(
      'dragenter',
      (event) => {
        if (!carriesVideo(event)) return;
        this.#depth += 1;
        this.dropping = true;
      },
      opts,
    );
    node.addEventListener(
      'dragover',
      (event) => {
        if (carriesVideo(event)) this.dropping = true;
      },
      opts,
    );
    node.addEventListener(
      'dragleave',
      () => {
        this.#depth = Math.max(0, this.#depth - 1);
        if (!this.#depth) this.dropping = false;
      },
      opts,
    );
    // A drop elsewhere, or a drag cancelled, never reaches the stage.
    window.addEventListener('drop', this.#end, { capture: true, signal: lifetime.signal });
    window.addEventListener('dragend', this.#end, { capture: true, signal: lifetime.signal });
    return () => {
      lifetime.abort();
      this.#end();
    };
  };
}
