import * as v from 'valibot';
import { messageOf } from './activation/errors';
import {
  HIDE_NOTICE_TYPES,
  HOST_TO_PAGE,
  HOST_TO_PAGE_TYPES,
  isHostToPageType,
  readHostToPage,
  type HideNoticeType,
  type HostToPage,
  type HostToPageRead,
  type HostToPageType,
} from '../../media/wire/hostToPage';
import {
  PAGE_TO_HOST,
  PAGE_TO_HOST_TYPES,
  isPageToHostType,
  readPageToHost,
  type PageToHost,
  type PageToHostRead,
  type PageToHostType,
} from '../../media/wire/pageToHost';
import { isRec, typeOf } from '../../media/wire/schema';

export { HIDE_NOTICE_TYPES, HOST_TO_PAGE_TYPES, PAGE_TO_HOST_TYPES, isHostToPageType, isPageToHostType };
export type { HideNoticeType, HostToPage, HostToPageRead, HostToPageType, PageToHost, PageToHostRead, PageToHostType };

export type WireDirection = 'pageToHost' | 'hostToPage';
/**
 * `notAMessage`: no own string `type`; `unknownType`: no schema for it in this direction; `malformed`: its schema
 * refuses it; `droppedFields`: its schema reads it without some of its fields (malformed, or not in the schema).
 */
export type WireFault = 'notAMessage' | 'unknownType' | 'malformed' | 'droppedFields';

export interface WireIssue {
  /** Dot path of the offending field, '' for the message itself. */
  readonly path: string;
  readonly message: string;
}

export interface WireProblem {
  readonly direction: WireDirection;
  readonly type: string | null;
  readonly fault: WireFault;
  readonly issues: readonly WireIssue[];
}

/**
 * A message that reads carries the problem `droppedFields` or none. Both arms carry both fields, so checkJs callers
 * (not strict, no narrowing on `ok`) read them without a cast.
 */
export type WireResult<T> =
  | { readonly ok: true; readonly message: T; readonly problem: WireProblem | null }
  | { readonly ok: false; readonly message: null; readonly problem: WireProblem };

const MAX_ISSUES = 5;
const MAX_ISSUE_CHARS = 160;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** The page's webview port (media/session/VsCodeWebviewPort.ts) reads a host message's `page` before any decoder. */
const HOST_ENVELOPE: ReadonlySet<string> = new Set(['page']);
const NO_ENVELOPE: ReadonlySet<string> = new Set();

const kindOf = (x: unknown): string =>
  Array.isArray(x) ? 'an array' : typeof x === 'object' ? 'an object' : `a ${typeof x}`;
const clip = (s: string): string => s.slice(0, MAX_ISSUE_CHARS);

/** The schema's issues for an input it refused; read() swallows them, so they are found again only on failure. */
function refusals(schema: v.GenericSchema<unknown, unknown>, input: unknown): WireIssue[] {
  try {
    const r = v.safeParse(schema, input, { abortEarly: false });
    if (r.success) return [];
    return r.issues
      .slice(0, MAX_ISSUES)
      .map((issue) => ({ path: v.getDotPath(issue) ?? '', message: clip(issue.message) }));
  } catch (err) {
    return [{ path: '', message: clip(`the schema threw: ${messageOf(err)}`) }];
  }
}

/** Own, safe, set fields of the input its reading lacks (null counts as unset). Names their kind, never their value. */
function drops(input: unknown, output: unknown, envelope: ReadonlySet<string>): WireIssue[] {
  if (!isRec(input) || !isRec(output)) return [];
  return Object.keys(input)
    .filter(
      (k) =>
        !UNSAFE_KEYS.has(k) &&
        !envelope.has(k) &&
        input[k] !== undefined &&
        input[k] !== null &&
        !Object.prototype.hasOwnProperty.call(output, k),
    )
    .slice(0, MAX_ISSUES)
    .map((k) => ({ path: k, message: `dropped (${kindOf(input[k])})` }));
}

function readWith<T>(
  direction: WireDirection,
  envelope: ReadonlySet<string>,
  message: unknown,
  schemaOf: (type: string) => v.GenericSchema<unknown, unknown> | null,
  read: (type: string) => T | null,
): WireResult<T> {
  const problem = (type: string | null, fault: WireFault, issues: readonly WireIssue[] = []): WireProblem => ({
    direction,
    type,
    fault,
    issues,
  });
  const type = typeOf(message);
  if (type === null) return { ok: false, message: null, problem: problem(null, 'notAMessage') };
  const schema = schemaOf(type);
  if (!schema) return { ok: false, message: null, problem: problem(type, 'unknownType') };
  const out = read(type);
  if (out === null) return { ok: false, message: null, problem: problem(type, 'malformed', refusals(schema, message)) };
  const dropped = drops(message, out, envelope);
  return { ok: true, message: out, problem: dropped.length ? problem(type, 'droppedFields', dropped) : null };
}

/** A raw page message as the host reads it (the shared schemas), or why it reads none. Never throws. */
export function readPageMessage(message: unknown): WireResult<PageToHostRead> {
  return readWith(
    'pageToHost',
    NO_ENVELOPE,
    message,
    (t) => (isPageToHostType(t) ? PAGE_TO_HOST[t] : null),
    () => readPageToHost(message),
  );
}

/**
 * A host message as the page's decoders will read it, or why they read none. Never throws. For tests and diagnostics:
 * posting does not validate (thumbnails and native-decoder frames are large).
 */
export function checkHostMessage(message: unknown): WireResult<HostToPageRead> {
  return readWith(
    'hostToPage',
    HOST_ENVELOPE,
    message,
    (t) => (isHostToPageType(t) ? HOST_TO_PAGE[t] : null),
    (t) => (isHostToPageType(t) ? readHostToPage(t, message) : null),
  );
}

/** One log line: `wire pageToHost 'tiles' droppedFields: current: dropped (a number)`. */
export function describeWireProblem(p: WireProblem): string {
  const head = `wire ${p.direction} ${p.type === null ? '(no type)' : `'${p.type}'`} ${p.fault}`;
  if (!p.issues.length) return head;
  return `${head}: ${p.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ')}`;
}

/** Logs each kind of wire problem once (direction, type and fault), so a page that repeats a bad message logs one line. */
export class WireProblemLog {
  private readonly seen = new Set<string>();

  constructor(private readonly log: (line: string) => void) {}

  report(p: WireProblem): void {
    const key = `${p.direction} ${p.type ?? ''} ${p.fault}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.log(describeWireProblem(p));
  }
}
