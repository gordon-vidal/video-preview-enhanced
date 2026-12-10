// VS Code routes extension https through its proxy unless http.proxySupport is "off"; this covers that and plain Node.

import * as http from 'node:http';
import * as https from 'node:https';
import type { Duplex } from 'node:stream';
import * as tls from 'node:tls';

export type ProxyEnv = Readonly<Record<string, string | undefined>>;

export interface ProxyOptions {
  readonly proxy?: string;
  readonly env?: ProxyEnv;
}

export interface AgentOptions extends ProxyOptions {
  readonly strictSSL?: boolean;
}

export interface TunnelOptions {
  readonly timeoutMs?: number;
  readonly rejectUnauthorized?: boolean;
}

export type TunnelCallback = (err: Error | null, socket?: Duplex) => void;

export interface ConnectionOptions {
  readonly host?: string | null;
  readonly hostname?: string | null;
  readonly port?: number | string | null;
  readonly servername?: string;
}

export function proxyFor(target: string, { proxy, env = process.env }: ProxyOptions = {}): string | null {
  const host = new URL(target).hostname.toLowerCase();
  const noProxy = String(env['NO_PROXY'] || env['no_proxy'] || '')
    .split(/[,\s]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  for (const n of noProxy) {
    if (n === '*') return null;
    const bare = n.replace(/^\*?\./, '').replace(/:\d+$/, '');
    if (host === bare || host.endsWith(`.${bare}`)) return null;
  }
  const p = proxy || env['HTTPS_PROXY'] || env['https_proxy'] || env['HTTP_PROXY'] || env['http_proxy'] || '';
  if (!p) return null;
  return /^[a-z]+:\/\//i.test(p) ? p : `http://${p}`;
}

export function tunnel(
  proxyUrl: string,
  host: string,
  port: number,
  cb: TunnelCallback,
  { timeoutMs = 30000, rejectUnauthorized = true }: TunnelOptions = {},
): void {
  const p = new URL(proxyUrl);
  const headers: Record<string, string> = { Host: `${host}:${port}` };
  if (p.username || p.password) {
    headers['Proxy-Authorization'] =
      `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}`;
  }
  const request = p.protocol === 'https:' ? https.request : http.request;
  let done = false;
  const finish = (err: Error | null, sock?: Duplex): void => {
    if (!done) {
      done = true;
      cb(err, sock);
    }
  };
  const req = request({
    host: p.hostname,
    port: Number(p.port) || (p.protocol === 'https:' ? 443 : 80),
    method: 'CONNECT',
    path: `${host}:${port}`,
    headers,
    agent: false,
    rejectUnauthorized,
    timeout: timeoutMs,
  });
  req.once('timeout', () => {
    req.destroy(new Error(`proxy ${p.host} did not answer for ${timeoutMs / 1000} s`));
  });
  req.once('connect', (res: http.IncomingMessage, socket: Duplex & { setTimeout(ms: number): unknown }) => {
    if (res.statusCode !== 200) {
      socket.destroy();
      finish(
        new Error(
          `proxy ${p.host} refused the connection to ${host} (HTTP ${res.statusCode}${res.statusCode === 407 ? ': proxy login needed (put user:password@ in http.proxy)' : ''})`,
        ),
      );
      return;
    }
    // eslint-disable-next-line vpe/no-unscoped-lifecycle -- not a timer: clears the CONNECT request's idle timeout, which the tunnel socket would otherwise keep.
    socket.setTimeout(0);
    finish(null, socket);
  });
  req.once('error', (e: Error) => finish(new Error(`proxy ${p.host}: ${e.message}`)));
  req.end();
}

export class TunnelAgent extends https.Agent {
  readonly proxyUrl: string;
  readonly strictSSL: boolean;

  constructor(proxyUrl: string, { strictSSL = true }: { readonly strictSSL?: boolean } = {}) {
    super({ keepAlive: false });
    this.proxyUrl = proxyUrl;
    this.strictSSL = strictSSL;
  }

  override createConnection(options: ConnectionOptions, cb: (err: Error | null, socket?: Duplex) => void): undefined {
    const host = options.host || options.hostname || '';
    const port = Number(options.port) || 443;
    tunnel(
      this.proxyUrl,
      host,
      port,
      (err, socket) => {
        if (err) {
          cb(err);
          return;
        }
        const s = tls.connect({
          socket,
          servername: options.servername || host,
          rejectUnauthorized: this.strictSSL,
          ALPNProtocols: ['http/1.1'],
        });
        s.once('secureConnect', () => cb(null, s));
        s.once('error', (e) => cb(e));
      },
      { rejectUnauthorized: this.strictSSL },
    );
    return undefined;
  }
}

export function agentFactory(cfg: AgentOptions = {}): (url: string) => TunnelAgent | undefined {
  const cache = new Map<string, TunnelAgent>();
  return (url) => {
    const p = proxyFor(url, cfg);
    if (!p) return undefined;
    let agent = cache.get(p);
    if (!agent) {
      agent = new TunnelAgent(p, { strictSSL: cfg.strictSSL !== false });
      cache.set(p, agent);
    }
    return agent;
  };
}

export function looksBlocked(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null | undefined;
  const m = `${(err && e?.code) || ''} ${(err && e?.message) || err}`;
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|proxy|certificate|self.signed|UNABLE_TO|CERT_|no response|no data|HTTP (403|407|451|5\d\d)/i.test(
    m,
  );
}
