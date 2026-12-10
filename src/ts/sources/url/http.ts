import * as http from 'node:http';
import * as https from 'node:https';
import { abortError, httpError, redact } from './url-check';
import type { NetError } from './url-check';

export const TIMEOUT_MS = 20000;
export const MAX_REDIRECTS = 5;
export const MAX_PLAYLIST = 8 * 1024 * 1024;

/** Sends one request; `url` null is a request through an http proxy, addressed by options host, port and path. */
export interface HttpClient {
  request(url: string | null, options: http.RequestOptions): http.ClientRequest;
}

export const nodeHttpClient: HttpClient = {
  request: (url, options) =>
    url === null ? http.request(options) : (url.startsWith('https:') ? https : http).request(url, options),
};

export interface NetOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly method?: string;
  readonly maxBody?: number;
  readonly maxHeight?: number;
  /** The http proxy for a plain-http target, or null to connect directly. */
  readonly proxyFor?: (url: string) => string | null;
  /** The agent for a target (an https tunnel through a proxy), or undefined for the shared keep-alive one. */
  readonly agentFor?: (url: string) => http.Agent | null | undefined;
  readonly client?: HttpClient;
}

export interface Opened {
  readonly res: http.IncomingMessage;
  readonly url: string;
}

export interface Fetched {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
  readonly url: string;
}

interface AbortHooks {
  readonly fns: Set<() => void>;
  readonly run: () => void;
}

const abortHooks = new WeakMap<AbortSignal, AbortHooks>();

// All hooks of one signal share one 'abort' listener, so many requests never pile up listeners.
export function onAbort(signal: AbortSignal | undefined, fn: () => void): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    try {
      fn();
    } catch {
      /* isolate callback failure */
    }
    return () => {};
  }
  let hooks = abortHooks.get(signal);
  if (!hooks) {
    const fns = new Set<() => void>();
    const run = (): void => {
      abortHooks.delete(signal);
      // Drain live registrations so an earlier hook can unsubscribe a later one, and one throw cannot skip the rest.
      while (fns.size) {
        const f = fns.values().next().value;
        if (!f) break;
        fns.delete(f);
        try {
          f();
        } catch {
          /* isolate callback failure */
        }
      }
    };
    hooks = { fns, run };
    abortHooks.set(signal, hooks);
    signal.addEventListener('abort', run, { once: true });
  }
  const mine = hooks;
  mine.fns.add(fn);
  return () => {
    if (!mine.fns.delete(fn) || mine.fns.size || abortHooks.get(signal) !== mine) return;
    abortHooks.delete(signal);
    signal.removeEventListener('abort', mine.run);
  };
}

/** Closes `file` when `parent` aborts; returns the unhook, or null when there is nothing to undo. */
export function linkSignal(parent: AbortSignal | undefined, file: { close(): void }): (() => void) | null {
  if (!parent) return null;
  if (parent.aborted) {
    file.close();
    return null;
  }
  return onAbort(parent, () => file.close());
}

const agents: Readonly<Record<string, http.Agent>> = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 8 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 8 }),
};

export function describeError(e: unknown, url: string): string {
  let host = '';
  try {
    host = new URL(url).host;
  } catch {
    /* no host to name */
  }
  const x = (e && typeof e === 'object' ? e : {}) as { code?: unknown; message?: unknown; status?: unknown };
  const code = typeof x.code === 'string' ? x.code : '';
  const msg = typeof x.message === 'string' && x.message ? x.message : String(e);
  if (x.status) return msg;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `Can't find the server ${host} (no DNS entry or no network)`;
  if (code === 'ECONNREFUSED') return `${host} refused the connection`;
  if (code === 'ECONNRESET') return `${host} closed the connection`;
  if (code === 'ETIMEDOUT' || code === 'TIMEOUT')
    return `${host} did not answer within ${Math.round(TIMEOUT_MS / 1000)} s`;
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return `${host} is unreachable`;
  if (/CERT|SSL|TLS|self.signed|UNABLE_TO_VERIFY/i.test(`${code} ${msg}`))
    return `The TLS certificate of ${host} is not trusted (${code || msg})`;
  return msg;
}

const timeoutError = (): NetError => {
  const e: NetError = new Error('timeout');
  e.code = 'TIMEOUT';
  return e;
};

function request(url: string, u: URL, opts: NetOptions, headers: Record<string, string>): http.ClientRequest {
  const client = opts.client || nodeHttpClient;
  const method = opts.method || 'GET';
  const proxied = u.protocol === 'http:' && opts.proxyFor ? opts.proxyFor(url) : null;
  if (proxied) {
    // A plain-http target through an http proxy: the absolute URL as the request path.
    const p = new URL(proxied);
    if (p.username || p.password)
      headers['Proxy-Authorization'] =
        `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}`;
    return client.request(null, {
      host: p.hostname,
      port: Number(p.port) || 80,
      method,
      path: url,
      headers: { ...headers, Host: u.host },
    });
  }
  const agent = (opts.agentFor && opts.agentFor(url)) || agents[u.protocol];
  return client.request(url, { method, headers, agent });
}

// Follows up to MAX_REDIRECTS redirects to http/https, never https -> http.
export function open(url: string, opts: NetOptions = {}, hops = 0): Promise<Opened> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(abortError());
      return;
    }
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      reject(new Error('bad URL'));
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new Error(`redirected to a ${u.protocol} URL: refused`));
      return;
    }
    const timeoutMs = opts.timeoutMs || TIMEOUT_MS;
    const headers = {
      'User-Agent': 'VideoPreviewEnhanced',
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      ...(opts.headers || {}),
    };
    const req = request(url, u, opts, headers);
    let done = false;
    let unhook = (): void => {};
    const fail = (e: Error): void => {
      unhook();
      if (!done) {
        done = true;
        reject(e);
      }
    };
    // The abort hook lives as long as the request (body reads too) and goes when it closes, fails or redirects.
    unhook = onAbort(opts.signal, () => {
      req.destroy();
      fail(abortError());
    });
    // eslint-disable-next-line vpe/no-unscoped-lifecycle -- the request's own idle timer: it ends with the request.
    req.setTimeout(timeoutMs, () => {
      req.destroy(timeoutError());
    });
    req.once('close', unhook);
    req.on('error', (e) => fail(new Error(describeError(e, url))));
    req.on('response', (res: http.IncomingMessage) => {
      if (done) {
        res.destroy();
        return;
      }
      const st = res.statusCode || 0;
      if (st >= 300 && st < 400 && st !== 304 && res.headers.location) {
        // Destroy the discarded redirect response immediately so a streaming redirect body cannot stay open.
        res.destroy();
        done = true;
        unhook();
        if (hops >= MAX_REDIRECTS) {
          reject(new Error(`${redact(url)}: too many redirects`));
          return;
        }
        let next: string;
        try {
          next = new URL(res.headers.location, url).href;
        } catch {
          reject(new Error('bad redirect'));
          return;
        }
        if (u.protocol === 'https:' && next.startsWith('http:')) {
          reject(new Error(`${redact(url)} redirected from https to http: refused`));
          return;
        }
        open(next, opts, hops + 1).then(resolve, reject);
        return;
      }
      // eslint-disable-next-line vpe/no-unscoped-lifecycle -- the response's own idle timer: it ends with the response.
      res.setTimeout(timeoutMs, () => {
        res.destroy(timeoutError());
      });
      done = true;
      resolve({ res, url });
    });
    req.end();
  });
}

export function readBody(res: http.IncomingMessage, max: number, url: string, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let n = 0;
    const fail = (e: Error): void => reject(signal?.aborted ? abortError() : e);
    res.on('data', (d: Buffer) => {
      n += d.length;
      if (n > max) {
        res.destroy();
        reject(new Error(`${redact(url)}: more than ${max} bytes`));
        return;
      }
      parts.push(d);
    });
    res.on('end', () => resolve(Buffer.concat(parts, n)));
    res.on('error', (e) => fail(new Error(describeError(e, url))));
    res.on('close', () => {
      if (!res.complete) fail(new Error(`${redact(url)}: the connection closed early`));
      else resolve(Buffer.concat(parts, n));
    });
  });
}

/** Throws the HTTP error for anything but 200 and 206, after draining the response. */
export function expectOk(res: http.IncomingMessage, url: string): number {
  const st = res.statusCode || 0;
  if (st !== 200 && st !== 206) {
    res.resume();
    throw httpError(st, url);
  }
  return st;
}

// The byte range [start, end] is inclusive.
export async function fetchRange(url: string, start?: number, end?: number, opts: NetOptions = {}): Promise<Fetched> {
  const headers: Record<string, string> =
    start === undefined ? {} : { Range: `bytes=${start}-${end === undefined ? '' : end}` };
  const { res, url: final } = await open(url, { ...opts, headers });
  const st = expectOk(res, final);
  const max = end !== undefined && start !== undefined && st === 206 ? end - start + 1 : opts.maxBody || MAX_PLAYLIST;
  const body = await readBody(res, max, final, opts.signal);
  return { status: st, headers: res.headers, body, url: final };
}
