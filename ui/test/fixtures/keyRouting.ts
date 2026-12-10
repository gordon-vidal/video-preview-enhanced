import { DesktopInputAdapter } from '../../../media/ui/DesktopInputAdapter';

export interface KeyRouting {
  readonly dispatched: string[];
  readonly reachedDocument: string[];
  dispose(): void;
}

/** The real player hotkeys on document, recording what they dispatch and which keys bubbled that far. */
export function bindPlayerKeys(onCommand: (action: string) => void = () => {}): KeyRouting {
  const dispatched: string[] = [];
  const reachedDocument: string[] = [];
  const onDocumentKey = (event: KeyboardEvent): void => {
    reachedDocument.push(event.key);
  };
  document.addEventListener('keydown', onDocumentKey);
  const adapter = new DesktopInputAdapter();
  adapter.bindKeyboard(document, {
    ownsKey: () => false,
    handleToolKey: () => false,
    dispatch: (command) => {
      dispatched.push(command.action);
      onCommand(command.action);
      return true;
    },
    onUnhandledEscape: () => {},
  });
  return {
    dispatched,
    reachedDocument,
    dispose() {
      adapter.dispose();
      document.removeEventListener('keydown', onDocumentKey);
    },
  };
}
