import { messageOf } from './activation/errors';

export interface LinkConfig {
  label?: string;
  downMbps: number;
  upMbps: number;
  rttMs: number;
  jitterMs?: number;
  blackoutEveryMs?: number;
  blackoutDurationMs?: number;
  /** The rate both ways between two times after the start. */
  dipMbps?: number;
  dipFromMs?: number;
  dipToMs?: number;
  seed?: number;
}

export type LinkTimer = unknown;

export interface LinkClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): LinkTimer;
  clearTimeout(id: LinkTimer): void;
}

export interface LinkStats {
  readonly downBytes: number;
  readonly upBytes: number;
  readonly downMsgs: number;
  readonly upMsgs: number;
  readonly downPending: number;
  readonly upPending: number;
  readonly inBlackout: boolean;
}

export interface LinkSend {
  readonly cancel: () => void;
  readonly at: number;
  readonly bytes: number;
}

export type LinkSendFn = (msg: unknown, deliver: () => void) => LinkSend | null;

export interface LinkChannel {
  readonly id: string;
  readonly sendDown: LinkSendFn;
  readonly sendUp: LinkSendFn;
  readonly pending: () => number;
  readonly dispose: () => void;
}

export interface LinkSimulator {
  readonly config: Required<LinkConfig>;
  readonly sendDown: LinkSendFn;
  readonly sendUp: LinkSendFn;
  readonly wrapChannel: (id: string) => LinkChannel;
  readonly stats: () => LinkStats;
  readonly dispose: () => void;
}

export interface LinkSimulatorOptions {
  readonly clock?: LinkClock;
  readonly seed?: number;
  readonly onError?: (e: unknown) => void;
}

type PresetName = 'fast-ssh' | 'typical-ssh' | 'slow-ssh' | 'flaky-ssh';

const realClock: LinkClock = { now: () => Date.now(), setTimeout, clearTimeout };

export const LINK_PRESETS: Readonly<Record<PresetName, Readonly<LinkConfig>>> = Object.freeze({
  'fast-ssh': Object.freeze({ label: 'Fast SSH', downMbps: 25, upMbps: 25, rttMs: 15, jitterMs: 3 }),
  'typical-ssh': Object.freeze({ label: 'Typical SSH', downMbps: 8, upMbps: 8, rttMs: 40, jitterMs: 10 }),
  'slow-ssh': Object.freeze({ label: 'Slow SSH', downMbps: 2.5, upMbps: 2.5, rttMs: 80, jitterMs: 20 }),
  'flaky-ssh': Object.freeze({
    label: 'Flaky SSH',
    downMbps: 4,
    upMbps: 4,
    rttMs: 120,
    jitterMs: 40,
    blackoutEveryMs: 8000,
    blackoutDurationMs: 1500,
  }),
});

const PRESETS: Readonly<Record<string, Readonly<LinkConfig> | undefined>> = LINK_PRESETS;
const presetOf = (name: string): Readonly<LinkConfig> | undefined =>
  Object.hasOwn(PRESETS, name) ? PRESETS[name] : undefined;

const OFF_SPECS = new Set(['', 'off', 'none']);

function num(what: string, v: unknown, positive: boolean): number {
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isFinite(n) || n < 0 || (positive && n === 0)) {
    throw new Error(
      `link simulator: ${what} must be a ${positive ? 'positive' : 'non-negative'} number, got "${String(v)}"`,
    );
  }
  return n;
}

function normalizeConfig(raw: Partial<LinkConfig>): Required<LinkConfig> {
  const downMbps = num('downMbps', raw.downMbps ?? raw.upMbps, true);
  const upMbps = num('upMbps', raw.upMbps ?? raw.downMbps, true);
  const blackoutEveryMs = num('blackoutEveryMs', raw.blackoutEveryMs ?? 0, false);
  const blackoutDurationMs = num('blackoutDurationMs', raw.blackoutDurationMs ?? 0, false);
  // Whole ms with at least 1 ms open per period: deliveries are whole-ms deadlines that must fall outside a blackout.
  if (!Number.isInteger(blackoutEveryMs) || !Number.isInteger(blackoutDurationMs)) {
    throw new Error(
      `link simulator: blackout times are whole milliseconds (got ${blackoutDurationMs} ms every ${blackoutEveryMs} ms)`,
    );
  }
  if (blackoutEveryMs > 0 && blackoutDurationMs >= blackoutEveryMs) {
    throw new Error(
      `link simulator: a ${blackoutDurationMs} ms blackout needs a period longer than that (got ${blackoutEveryMs} ms)`,
    );
  }
  return {
    label: raw.label || `${downMbps}/${upMbps} Mb/s`,
    downMbps,
    upMbps,
    rttMs: num('rttMs', raw.rttMs ?? 0, false),
    jitterMs: num('jitterMs', raw.jitterMs ?? 0, false),
    blackoutEveryMs: blackoutDurationMs > 0 ? blackoutEveryMs : 0,
    blackoutDurationMs: blackoutEveryMs > 0 ? blackoutDurationMs : 0,
    dipMbps: num('dipMbps', raw.dipMbps ?? 0, false),
    dipFromMs: num('dipFromMs', raw.dipFromMs ?? 0, false),
    dipToMs: num('dipToMs', raw.dipToMs ?? 0, false),
    seed: Math.floor(num('seed', raw.seed ?? 1, false)) || 1,
  };
}

export function parseLinkSpec(spec: string | null | undefined): Required<LinkConfig> | null {
  const text = String(spec ?? '').trim();
  const name = text.toLowerCase();
  if (OFF_SPECS.has(name)) return null;
  const named = presetOf(name);
  if (named) return normalizeConfig(named);
  if (!text.includes('=')) {
    throw new Error(
      `link simulator: unknown spec "${text}" (presets: ${Object.keys(LINK_PRESETS).join(', ')}; or key=val,... with mbps, down, up, rtt, jitter, blackout=<ms>/<every ms>, dip=<mbps>/<from ms>/<to ms>, seed)`,
    );
  }
  const cfg: Partial<LinkConfig> = {};
  const pairs = text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part): [string, string] => {
      const at = part.indexOf('=');
      if (at < 1) throw new Error(`link simulator: expected key=val, got "${part}"`);
      return [part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim()];
    });
  // A preset is the base; the other keys override it whatever their order.
  for (const [key, val] of pairs) {
    if (key !== 'preset') continue;
    const preset = presetOf(val.toLowerCase());
    if (!preset) throw new Error(`link simulator: unknown preset "${val}"`);
    Object.assign(cfg, preset);
  }
  for (const [key, val] of pairs) {
    switch (key) {
      case 'preset':
        break;
      case 'mbps':
        cfg.downMbps = cfg.upMbps = num(key, val, true);
        break;
      case 'down':
        cfg.downMbps = num(key, val, true);
        break;
      case 'up':
        cfg.upMbps = num(key, val, true);
        break;
      case 'rtt':
        cfg.rttMs = num(key, val, false);
        break;
      case 'jitter':
        cfg.jitterMs = num(key, val, false);
        break;
      case 'seed':
        cfg.seed = num(key, val, false);
        break;
      case 'label':
        cfg.label = val;
        break;
      case 'blackout': {
        const [dur, every, extra] = val.split('/');
        if (extra !== undefined || every === undefined)
          throw new Error(`link simulator: blackout needs <ms>/<every ms>, got "${val}"`);
        cfg.blackoutDurationMs = num('blackout duration', dur, false);
        cfg.blackoutEveryMs = num('blackout period', every, false);
        break;
      }
      case 'dip': {
        const [mbps, from, to, extra] = val.split('/');
        if (extra !== undefined || to === undefined)
          throw new Error(`link simulator: dip needs <mbps>/<from ms>/<to ms>, got "${val}"`);
        cfg.dipMbps = num('dip rate', mbps, true);
        cfg.dipFromMs = num('dip start', from, false);
        cfg.dipToMs = num('dip end', to, true);
        break;
      }
      default:
        throw new Error(`link simulator: unknown key "${key}" in "${text}"`);
    }
  }
  if (cfg.downMbps === undefined && cfg.upMbps === undefined)
    throw new Error(`link simulator: "${text}" has no bandwidth (mbps=, down= or up=)`);
  return normalizeConfig(cfg);
}

function utf8Length(s: string): number {
  if (/^[\x00-\x7f]*$/.test(s)) return s.length; // base64 and most JSON keys
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      n += 4;
      i++;
    } // a surrogate pair is one 4-byte code point
    else n += 3;
  }
  return n;
}

// Never throws: cycles, getters and exotic objects count what can be counted.
export function estimateMessageBytes(msg: unknown): number {
  const seen = new WeakSet<object>();
  const size = (v: unknown, depth: number): number => {
    switch (typeof v) {
      case 'string':
        return utf8Length(v) + 2;
      case 'number':
      case 'bigint':
        return Math.max(1, String(v).length);
      case 'boolean':
        return v ? 4 : 5;
      case 'object':
        break;
      case 'undefined':
      case 'function':
      case 'symbol':
        return 0; // JSON drops them
    }
    if (v === null) return 4;
    if (depth > 32) return 0;
    // Typed arrays, Buffers, DataViews and ArrayBuffers: structured clone moves their bytes as they are.
    if (ArrayBuffer.isView(v)) return v.byteLength;
    if (v instanceof ArrayBuffer) return v.byteLength;
    if (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer) return v.byteLength;
    if (v instanceof Date) return 8;
    if (seen.has(v)) return 0;
    seen.add(v);
    try {
      let n = 2;
      if (Array.isArray(v)) {
        for (const item of v as unknown[]) n += size(item, depth + 1) + 1;
      } else if (v instanceof Map) {
        for (const [k, item] of v as Map<unknown, unknown>) n += size(k, depth + 1) + size(item, depth + 1) + 2;
      } else if (v instanceof Set) {
        for (const item of v as Set<unknown>) n += size(item, depth + 1) + 1;
      } else {
        const record = v as Record<string, unknown>;
        for (const key of Object.keys(record)) {
          let item: unknown;
          try {
            item = record[key];
          } catch {
            continue;
          }
          n += utf8Length(key) + 3 + size(item, depth + 1);
        }
      }
      return n;
    } finally {
      seen.delete(v); // a repeated (not cyclic) object counts each time, like a clone would
    }
  };
  try {
    return size(msg, 0);
  } catch {
    return 0;
  }
}

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface QueuedMessage {
  readonly at: number;
  deliver: (() => void) | null;
}

// One direction of the link. Arrivals never go backwards (FIFO).
interface Direction {
  readonly bytesPerMs: number;
  free: number;
  last: number;
  readonly queue: QueuedMessage[];
  timer: LinkTimer | null;
  bytes: number;
  msgs: number;
}

export function createLinkSimulator(
  config: Partial<LinkConfig> | string,
  opts: LinkSimulatorOptions = {},
): LinkSimulator {
  const parsed = typeof config === 'string' ? parseLinkSpec(config) : normalizeConfig(config);
  if (!parsed) throw new Error('link simulator: nothing to simulate (spec is off)');
  const cfg: Required<LinkConfig> = opts.seed === undefined ? parsed : { ...parsed, seed: Math.floor(opts.seed) || 1 };
  const clock = opts.clock || realClock;
  const rand = prng(cfg.seed);
  const t0 = clock.now();
  const every = cfg.blackoutEveryMs;
  const duration = cfg.blackoutDurationMs;
  let disposed = false;

  const blackoutEnd = (t: number): number => {
    if (!every || t - t0 < every) return -1;
    const start = t0 + Math.floor((t - t0) / every) * every;
    return t < start + duration ? start + duration : -1;
  };
  const nextBlackout = (t: number): number => t0 + (Math.floor(Math.max(0, t - t0) / every) + 1) * every;
  const sendEnd = (start: number, need: number): number => {
    if (!every || need <= 0) return start + need;
    let t = start;
    const out = blackoutEnd(t);
    if (out >= 0) t = out;
    const room = nextBlackout(t) - t;
    if (need <= room) return t + need;
    // Whole periods are skipped by arithmetic; the epsilon keeps an exact multiple from rounding up a period.
    const left = need - room;
    const open = every - duration;
    const skipped = Math.max(0, Math.ceil(left / open - 1e-9) - 1);
    return nextBlackout(t) + duration + skipped * every + (left - skipped * open);
  };

  const dir = (mbps: number): Direction => ({
    bytesPerMs: mbps * 125,
    free: 0,
    last: 0,
    queue: [],
    timer: null,
    bytes: 0,
    msgs: 0,
  });
  const down = dir(cfg.downMbps);
  const up = dir(cfg.upMbps);

  const arm = (d: Direction): void => {
    const first = d.queue[0];
    if (d.timer !== null || !first || disposed) return;
    schedule(d, first.at - clock.now());
  };

  const schedule = (d: Direction, ms: number): void => {
    // eslint-disable-next-line vpe/no-unscoped-lifecycle -- the injected clock's timer: dispose() and cancel() clear it
    d.timer = clock.setTimeout(() => tick(d), Math.max(0, Math.ceil(ms)));
  };

  const tick = (d: Direction): void => {
    d.timer = null;
    if (disposed) return;
    const now = clock.now();
    // Late, and inside a blackout (a timer can overshoot): nothing arrives until the link is back.
    const end = blackoutEnd(now);
    if (end >= 0) {
      schedule(d, end - now);
      return;
    }
    for (let item = d.queue[0]; item && item.at <= now && !disposed; item = d.queue[0]) {
      d.queue.shift();
      const deliver = item.deliver;
      item.deliver = null;
      if (!deliver) continue;
      try {
        deliver();
      } catch (e) {
        if (opts.onError) opts.onError(e);
      }
    }
    arm(d);
  };

  const send = (d: Direction, msg: unknown, deliver: () => void): LinkSend | null => {
    if (disposed) return null;
    const bytes = estimateMessageBytes(msg);
    const now = clock.now();
    const start = Math.max(now, d.free);
    const dip = start - t0 >= cfg.dipFromMs && start - t0 < cfg.dipToMs;
    const done = sendEnd(start, bytes / (dip ? cfg.dipMbps * 125 : d.bytesPerMs));
    d.free = done;
    const flight = cfg.rttMs / 2 + (cfg.jitterMs ? (rand() - 0.5) * cfg.jitterMs : 0);
    // Round to whole ms first, then test the blackout: rounding up must not land on a blackout's first ms.
    let at = Math.ceil(done + Math.max(0, flight));
    for (let end = blackoutEnd(at); end >= 0; end = blackoutEnd(at)) at = Math.ceil(end); // down: delivered when it is back
    at = Math.max(at, d.last, now);
    d.last = at;
    d.bytes += bytes;
    d.msgs++;
    const item: QueuedMessage = { at, deliver };
    d.queue.push(item);
    arm(d);
    // Cancelling frees the callback (and what it captured) at once, and the timer when it was waiting for this message.
    const cancel = (): void => {
      item.deliver = null;
      const i = d.queue.indexOf(item);
      if (i < 0) return;
      d.queue.splice(i, 1);
      if (i === 0 && d.timer !== null) {
        clock.clearTimeout(d.timer);
        d.timer = null;
        arm(d);
      }
    };
    return { at, bytes, cancel };
  };

  const channels = new Set<LinkChannel>();

  const dispose = (): void => {
    disposed = true;
    for (const d of [down, up]) {
      if (d.timer !== null) clock.clearTimeout(d.timer);
      d.timer = null;
      for (const item of d.queue) item.deliver = null;
      d.queue.length = 0;
    }
    for (const channel of [...channels]) channel.dispose();
  };

  const wrapChannel = (id: string): LinkChannel => {
    const mine = new Set<LinkSend>();
    let closed = disposed;
    const via =
      (d: Direction): LinkSendFn =>
      (msg, deliver) => {
        if (closed) return null;
        let handle: LinkSend | undefined;
        const h = send(d, msg, () => {
          if (handle) mine.delete(handle);
          deliver();
        });
        if (!h) return null;
        // A cancelled send leaves the set (and frees its callback) at once, not when its deadline would have come.
        const own: LinkSend = {
          at: h.at,
          bytes: h.bytes,
          cancel: () => {
            mine.delete(own);
            h.cancel();
          },
        };
        handle = own;
        mine.add(own);
        return own;
      };
    const channel: LinkChannel = {
      id,
      sendDown: via(down),
      sendUp: via(up),
      pending: () => mine.size,
      dispose: () => {
        closed = true;
        channels.delete(channel);
        for (const h of [...mine]) h.cancel();
      },
    };
    if (!closed) channels.add(channel);
    return channel;
  };

  return {
    config: cfg,
    sendDown: (msg, deliver) => send(down, msg, deliver),
    sendUp: (msg, deliver) => send(up, msg, deliver),
    wrapChannel,
    stats: () => ({
      downBytes: down.bytes,
      upBytes: up.bytes,
      downMsgs: down.msgs,
      upMsgs: up.msgs,
      downPending: down.queue.length,
      upPending: up.queue.length,
      inBlackout: blackoutEnd(clock.now()) >= 0,
    }),
    dispose,
  };
}

function describeLink(c: Required<LinkConfig>): string {
  const rate = c.downMbps === c.upMbps ? `${c.downMbps} Mb/s` : `${c.downMbps} down / ${c.upMbps} up Mb/s`;
  const dark = c.blackoutEveryMs ? `, ${c.blackoutDurationMs} ms blackout every ${c.blackoutEveryMs} ms` : '';
  const dip = c.dipMbps ? `, ${c.dipMbps} Mb/s from ${c.dipFromMs} to ${c.dipToMs} ms` : '';
  return `${c.label}: ${rate}, ${c.rttMs} ms RTT, ${c.jitterMs} ms jitter${dark}${dip}, seed ${c.seed}`;
}

export type LinkEnv = Readonly<Record<string, string | undefined>>;

// A bad spec logs why and simulates nothing: a typo must never silently change the window.
export function linkSimulatorFromEnv(
  env: LinkEnv,
  log?: (msg: string) => void,
  opts?: LinkSimulatorOptions,
): LinkSimulator | null {
  const spec = env.VPE_SIMULATE_LINK;
  if (spec === undefined) return null;
  try {
    const cfg = parseLinkSpec(spec);
    if (!cfg) return null;
    const sim = createLinkSimulator(cfg, opts);
    if (log) log(`[link-sim] active: ${describeLink(sim.config)}`);
    return sim;
  } catch (e) {
    if (log) log(`[link-sim] ignored VPE_SIMULATE_LINK: ${messageOf(e)}`);
    return null;
  }
}

function linkSpecActive(spec: string | undefined): boolean {
  if (spec === undefined) return false;
  try {
    return parseLinkSpec(spec) !== null;
  } catch {
    return false;
  }
}

// Only for what a window can do; real remote paths and URIs must keep using vscode.env.remoteName.
export function effectiveRemoteName(
  vscode: { readonly env: { readonly remoteName?: string | undefined } },
  env: LinkEnv = process.env,
): string | undefined {
  const forced = (env.VPE_SIMULATE_REMOTE || '').trim();
  if (forced && forced.toLowerCase() !== 'off') return forced;
  if (!forced && linkSpecActive(env.VPE_SIMULATE_LINK)) return 'ssh-remote';
  return vscode.env.remoteName;
}
