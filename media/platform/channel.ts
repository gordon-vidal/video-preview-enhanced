/** Where the engine host posts its page-to-host messages: a webview's postMessage, or any shell's equivalent. */
export interface WebviewChannel {
  postMessage(message: unknown): void;
}
