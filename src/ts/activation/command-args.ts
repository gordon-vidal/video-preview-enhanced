import * as v from 'valibot';
import type * as vs from 'vscode';
import { record } from '../../../media/wire/schema';

/**
 * Command arguments come from menus, keybindings, command links and other extensions: any value may arrive. Each
 * command reads its arguments through these schemas, never through a cast.
 */
const isUri = (x: unknown): x is vs.Uri =>
  typeof x === 'object' &&
  x !== null &&
  typeof (x as { readonly scheme?: unknown }).scheme === 'string' &&
  typeof (x as { readonly path?: unknown }).path === 'string' &&
  typeof (x as { readonly with?: unknown }).with === 'function';

export const CommandUri = v.custom<vs.Uri>(isUri, 'not a URI');
const CommandUris = v.pipe(
  v.array(v.unknown()),
  v.transform((xs) => xs.filter(isUri)),
);
const SetupStepId = v.pipe(v.string(), v.regex(/^[\w-]{1,40}$/));

/** The AI Tool Video-Link Instructions page's two buttons. */
export const AgentPanelMessage = v.union([
  record({ type: v.literal('copy'), which: v.optional(v.picklist(['skill', 'snippet'])) }),
  record({ type: v.literal('runSkill') }),
]);
export type AgentPanelMessage = v.InferOutput<typeof AgentPanelMessage>;

/** A URI argument, or undefined for anything else. */
export function uriArg(x: unknown): vs.Uri | undefined {
  return v.is(CommandUri, x) ? x : undefined;
}

/** A clicked resource: undefined when none was given, null when something that is not a URI was. */
export function clickedArg(x: unknown): vs.Uri | null | undefined {
  return x === undefined ? undefined : (uriArg(x) ?? null);
}

/** An Explorer multi-selection: its URIs, or undefined when there is no list. */
export function urisArg(x: unknown): readonly vs.Uri[] | undefined {
  const r = v.safeParse(CommandUris, x);
  return r.success ? r.output : undefined;
}

/** A walkthrough step id, or undefined for anything else. */
export function setupStepArg(x: unknown): string | undefined {
  return v.is(SetupStepId, x) ? x : undefined;
}

export function agentPanelMessage(x: unknown): AgentPanelMessage | null {
  const r = v.safeParse(AgentPanelMessage, x);
  return r.success ? r.output : null;
}
