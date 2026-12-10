import * as v from 'valibot';

export type Rec = { readonly [key: string]: unknown };

// valibot's types name Blob and File, which the DOM-less session and host programs do not declare.
declare global {
  interface Blob {}
  interface File {}
}

/** A wire schema: `In` is what a sender posts, `Out` what a reader gets. */
export type Wire<In, Out = In> = v.GenericSchema<In, Out>;
type Entries = v.ObjectEntries;
type InOf<E extends Entries> = v.InferInput<v.ObjectSchema<E, undefined>>;
type OutOf<E extends Entries> = v.InferOutput<v.ObjectSchema<E, undefined>>;
type LooseOut<E extends Entries> = v.InferOutput<v.LooseObjectSchema<E, undefined>>;
/** A field a reader may go without: absent, or dropped when malformed. */
export type Dropped<In, Out> = v.OptionalSchema<Wire<In, Out>, undefined>;

export const isRec = (x: unknown): x is Rec => typeof x === 'object' && x !== null && !Array.isArray(x);
// Not instanceof: the bytes may come from another realm (a test's vm context).
const tagOf = (x: unknown): string => Object.prototype.toString.call(x);
const isU8 = (x: unknown): x is Uint8Array => tagOf(x) === '[object Uint8Array]';
const isBuffer = (x: unknown): x is ArrayBuffer => tagOf(x) === '[object ArrayBuffer]';
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Own keys in a prototype-free view: an inherited field is no field. */
function ownView(x: Rec): Rec {
  const out: { [key: string]: unknown } = Object.create(null) as { [key: string]: unknown };
  for (const k of Object.keys(x)) out[k] = x[k];
  return out;
}

/** A copy with own, safe keys only: nothing inherited and no key that reaches a prototype. */
export function plain(x: Rec): Rec {
  const out: { [key: string]: unknown } = {};
  for (const k of Object.keys(x)) if (!UNSAFE_KEYS.has(k)) out[k] = x[k];
  return out;
}

const withoutUndefined =
  (keys: readonly string[]) =>
  (x: Rec): Rec => {
    const out: { [key: string]: unknown } = { ...x };
    for (const k of keys) if (out[k] === undefined) delete out[k];
    return out;
  };

const ownRecord = (): Wire<Rec> => v.pipe(v.custom<Rec>(isRec), v.transform(ownView));

/** A record of exactly these fields, read from its own keys. */
export function record<const E extends Entries>(entries: E): Wire<InOf<E>, OutOf<E>> {
  return v.pipe(
    ownRecord(),
    v.object(entries) as Wire<Rec>,
    v.transform(withoutUndefined(Object.keys(entries))),
  ) as unknown as Wire<InOf<E>, OutOf<E>>;
}

/**
 * These fields read like record's; any other own, safe key rides along to the reader. A sender's fresh literal still
 * names only these: a new field gets its schema first.
 */
export function looseRecord<const E extends Entries>(entries: E): Wire<InOf<E>, LooseOut<E>> {
  return v.pipe(
    ownRecord(),
    v.looseObject(entries) as Wire<Rec>,
    v.transform(withoutUndefined(Object.keys(entries))),
  ) as unknown as Wire<InOf<E>, LooseOut<E>>;
}

/** Any record, as a copy of its own, safe keys; its values are its reader's to check. */
export function openRecord<T extends Rec = Rec>(): Wire<T, Rec> {
  return v.pipe(v.custom<Rec>(isRec), v.transform(plain)) as unknown as Wire<T, Rec>;
}

/** An optional field: absent or malformed, its reader gets none. */
export function drop<In, Out>(schema: Wire<In, Out>): Dropped<In, Out> {
  return v.optional(v.fallback(schema, undefined as never));
}

/** A field every sender posts; malformed, its reader still gets none. */
export function need<In, Out>(schema: Wire<In, Out>): Wire<In, Out | undefined> {
  return drop(schema) as unknown as Wire<In, Out | undefined>;
}

/** An optional field: absent or malformed, its reader gets `value`. */
export function orDefault<In, Out>(schema: Wire<In, Out>, value: In & Out): v.OptionalSchema<Wire<In, Out>, In & Out> {
  return v.optional(v.fallback(schema, value as never) as Wire<In, Out>, value);
}

/**
 * A list read item by item, at most `max` from the front (before any is read): a malformed item is left out, or
 * with `slots` kept as null so the others keep their places.
 */
export function list<In, Out>(item: Wire<In, Out>, max = Infinity): Wire<readonly In[], Out[]> {
  return v.pipe(
    v.custom<readonly In[]>(Array.isArray),
    v.transform((xs) =>
      xs.slice(0, max).flatMap((x) => {
        const r = v.safeParse(item, x);
        return r.success ? [r.output] : [];
      }),
    ),
  );
}

export function slots<In, Out>(item: Wire<In, Out>, max = Infinity): Wire<readonly (In | null)[], (Out | null)[]> {
  return v.pipe(
    v.custom<readonly (In | null)[]>(Array.isArray),
    v.transform((xs) =>
      xs.slice(0, max).map((x) => {
        const r = v.safeParse(item, x);
        return r.success ? r.output : null;
      }),
    ),
  );
}

/** A list whose items its reader checks itself. */
export function items<T>(): Wire<readonly T[]> {
  return v.custom<readonly T[]>(Array.isArray);
}

/** A field typed for its sender whose value its reader checks itself (a domain reader shared with other inputs). */
export function opaque<T>(): Wire<T> {
  return v.custom<T>(() => true);
}

export const str = v.string();
export const finite = v.pipe(v.number(), v.finite());
export const safeInt = v.pipe(v.number(), v.safeInteger());
export const index = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
export const bool = v.boolean();
/** A typed array of bytes, as it arrives. */
export const u8 = v.custom<Uint8Array>(isU8);
/** Bytes as they arrive (a typed array, an ArrayBuffer, or numbers from a JSON test); never a length to allocate. */
export const wireBytes = v.custom<Uint8Array | ArrayBuffer | readonly number[]>(
  (x) => isU8(x) || isBuffer(x) || (Array.isArray(x) && x.every((n) => typeof n === 'number')),
);
/** A typed array or an ArrayBuffer, read as a typed array. */
export const bytes = v.pipe(
  v.custom<Uint8Array | ArrayBuffer>((x) => isU8(x) || isBuffer(x)),
  v.transform((x): Uint8Array => (isU8(x) ? x : new Uint8Array(x))),
);

/** The message's own `type`, when it is a string. */
export function typeOf(message: unknown): string | null {
  if (!isRec(message) || !Object.prototype.hasOwnProperty.call(message, 'type')) return null;
  const type = message['type'];
  return typeof type === 'string' ? type : null;
}

const CONFIG = { abortEarly: true } as const;

/** The schema's reading of `input`, or null when it does not fit. Never throws. */
export function read<In, Out>(schema: Wire<In, Out>, input: unknown): Out | null {
  try {
    const r = v.safeParse(schema, input, CONFIG);
    return r.success ? r.output : null;
  } catch {
    return null;
  }
}

/** Whether `key` is one of the map's own keys. */
export const hasKey = <K extends string>(map: { readonly [k in K]: unknown }, key: unknown): key is K =>
  typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key);
