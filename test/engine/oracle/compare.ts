// What the differential replay oracle (test/engine/diff_oracle.js) records of one engine and how two records compare.

export type Fields = Readonly<Record<string, string | number | boolean | null>>;

/** One observable outcome, `at` virtual milliseconds into its trace. `what` narrows the kind (ask seek, serve cached). */
export interface OracleEvent {
  readonly at: number;
  readonly kind:
    | 'op'
    | 'serve'
    | 'ask'
    | 'picture'
    | 'ack'
    | 'intent'
    | 'end'
    | 'error'
    | 'audio'
    | 'rest'
    | 'leak'
    | 'failed';
  readonly what?: string;
  readonly fields?: Fields;
}

export interface TraceRecord {
  readonly name: string;
  /** Outcomes the trace exists to compare, as `kind` or `kind what`: without one of them it proves nothing. */
  readonly covers: readonly string[];
  readonly events: readonly OracleEvent[];
}

export interface Divergence {
  readonly index: number;
  /** The last operation both sides ran. */
  readonly after: string;
  /** Null: that side recorded nothing more. */
  readonly baseline: OracleEvent | null;
  readonly candidate: OracleEvent | null;
  /** What differs between the two events; empty when one is missing. */
  readonly fields: readonly string[];
}

const label = (e: OracleEvent): string => (e.what === undefined ? e.kind : `${e.kind} ${e.what}`);

/** Why a record cannot vouch for anything: the trace broke, leaked after dispose or never reached what it covers. */
export function recordProblems({ covers, events }: TraceRecord): string[] {
  const seen = new Set(events.flatMap((e) => [e.kind, label(e)]));
  return [
    ...events.filter((e) => e.kind === 'failed' || e.kind === 'leak').map(describeEvent),
    ...covers.filter((want) => !seen.has(want)).map((want) => `never recorded "${want}"`),
  ];
}

function differingFields(a: OracleEvent, b: OracleEvent): string[] {
  const x: Fields = { event: label(a), at: a.at, ...a.fields };
  const y: Fields = { event: label(b), at: b.at, ...b.fields };
  if (x.event !== y.event) return ['event'];
  return Object.keys({ ...x, ...y }).filter((key) => x[key] !== y[key]);
}

export function firstDivergence(baseline: TraceRecord, candidate: TraceRecord): Divergence | null {
  let after = 'open';
  const length = Math.max(baseline.events.length, candidate.events.length);
  for (let index = 0; index < length; index++) {
    const a = baseline.events[index] ?? null;
    const b = candidate.events[index] ?? null;
    const fields = a && b ? differingFields(a, b) : [];
    if (!a || !b || fields.length) return { index, after, baseline: a, candidate: b, fields };
    if (a.kind === 'op' && a.what !== undefined && a.what !== 'settle') after = a.what;
  }
  return null;
}

function describeEvent(e: OracleEvent | null): string {
  if (!e) return '(nothing more)';
  const fields = Object.entries(e.fields ?? {}).map(([key, value]) => `${key}=${value}`);
  return [`${(e.at / 1000).toFixed(3)} s`, label(e), ...fields].join('  ');
}

export function describeDivergence(d: Divergence): string {
  return [
    `event ${d.index}, after "${d.after}": ${d.fields.length ? `${d.fields.join(', ')} differ` : 'one side recorded nothing more'}`,
    `  baseline   ${describeEvent(d.baseline)}`,
    `  candidate  ${describeEvent(d.candidate)}`,
  ].join('\n');
}
