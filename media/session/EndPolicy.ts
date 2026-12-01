import type { EndReason, OnEndMode } from './contracts';

export interface EndFacts {
  readonly reason: EndReason;
  /** The engine's fact: playback ran into the end (long enough, while shown), not a seek onto it. */
  readonly natural: boolean;
  readonly hidden: boolean;
  readonly inFolder: boolean;
}

export interface EndSettings {
  readonly onEnd: OnEndMode;
  /** The A–B range's start frame when the marks loop; null otherwise. */
  readonly rangeTarget: number | null;
  readonly rate: number;
  readonly tiles: number;
  readonly canGoNext: boolean;
}

export type EndDecision =
  | { readonly action: 'stopped' }
  | { readonly action: 'range'; readonly frame: number }
  | { readonly action: 'loop' }
  | { readonly action: 'next' }
  | { readonly action: 'stop' };

export function decideEnd(facts: EndFacts, settings: EndSettings): EndDecision {
  if (facts.reason !== 'natural') return { action: 'stopped' };
  if (settings.rangeTarget !== null) return { action: 'range', frame: settings.rangeTarget };
  if (settings.onEnd === 'loop') return { action: 'loop' };
  const next = settings.onEnd === 'next' && settings.canGoNext && settings.tiles === 1 && facts.natural && !facts.hidden
    && facts.inFolder && settings.rate > 0;
  return next ? { action: 'next' } : { action: 'stop' };
}
