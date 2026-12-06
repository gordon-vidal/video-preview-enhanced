import type { ReadonlySignal } from '@preact/signals-core';
import { createSubscriber } from 'svelte/reactivity';

export interface SignalReader<T> {
  readonly current: T;
}

class SignalBridge<T> implements SignalReader<T> {
  readonly #signal: ReadonlySignal<T>;
  readonly #subscribe: () => void;

  constructor(source: ReadonlySignal<T>) {
    this.#signal = source;
    this.#subscribe = createSubscriber((update) => {
      let primed = false;
      return source.subscribe(() => {
        if (primed) update();
        primed = true;
      });
    });
  }

  get current(): T {
    this.#subscribe();
    return this.#signal.peek();
  }
}

/** Subscribes only while a Svelte effect reads `current`, and lets go when the last reader unmounts. */
export function fromSignal<T>(source: ReadonlySignal<T>): SignalReader<T> {
  return new SignalBridge(source);
}
