import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { TunnelAgent, agentFactory, looksBlocked, proxyFor, tunnel } from '../../src/ts/proxy';
import type { TunnelOptions } from '../../src/ts/proxy';

const closers: (() => void)[] = [];

afterEach(() => {
  while (closers.length) closers.pop()?.();
});

const listen = async (server: net.Server): Promise<number> => {
  const sockets = new Set<net.Socket>();
  server.on('connection', (s: net.Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  closers.push(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

interface ConnectSeen {
  readonly path: string | undefined;
  readonly host: string | undefined;
  readonly auth: string | undefined;
}

/** A CONNECT proxy that answers `status`, or pipes to the target on 200. */
const startProxy = async (status = 200): Promise<{ url: string; seen: ConnectSeen[] }> => {
  const seen: ConnectSeen[] = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req: http.IncomingMessage, sock: Duplex) => {
    seen.push({ path: req.url, host: req.headers.host, auth: req.headers['proxy-authorization'] });
    if (status !== 200) {
      sock.end(`HTTP/1.1 ${status} No\r\n\r\n`);
      return;
    }
    const [h = '', p = ''] = (req.url ?? '').split(':');
    const up = net.connect(Number(p), h, () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.pipe(sock);
      sock.pipe(up);
    });
    up.on('error', () => sock.destroy());
    sock.on('error', () => up.destroy());
    closers.push(() => {
      up.destroy();
      sock.destroy();
    });
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, seen };
};

const startTarget = async (): Promise<number> => listen(http.createServer((req, res) => res.end(`hello ${req.url}`)));

const open = (proxyUrl: string, host: string, port: number, options?: TunnelOptions): Promise<Duplex> =>
  new Promise((resolve, reject) => {
    tunnel(
      proxyUrl,
      host,
      port,
      (err, socket) => {
        if (err || !socket) {
          reject(err);
          return;
        }
        closers.push(() => socket.destroy());
        resolve(socket);
      },
      options,
    );
  });

const get = (socket: Duplex, host: string): Promise<string> =>
  new Promise((resolve) => {
    let body = '';
    socket.on('data', (d: Buffer) => {
      body += d.toString();
    });
    socket.on('end', () => resolve(body));
    socket.write(`GET /x HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
  });

describe('proxyFor', () => {
  const env = { HTTPS_PROXY: 'http://corp:8080', NO_PROXY: 'localhost,.internal.example' };

  it.each<[string, string, Parameters<typeof proxyFor>[1], string | null]>([
    ['an environment proxy', 'https://github.com/x', { env }, 'http://corp:8080'],
    ['http.proxy over the environment', 'https://github.com/x', { proxy: 'http://set:3128', env }, 'http://set:3128'],
    ['a scheme for a bare host', 'https://github.com/x', { proxy: 'set:3128', env: {} }, 'http://set:3128'],
    ['an https proxy as written', 'https://github.com/x', { proxy: 'HTTPS://p:1', env: {} }, 'HTTPS://p:1'],
    ['NO_PROXY by domain suffix', 'https://a.internal.example/x', { env }, null],
    ['NO_PROXY by host', 'https://localhost/x', { env }, null],
    ['NO_PROXY host in any case', 'https://LOCALHOST/x', { env }, null],
    ['NO_PROXY wildcard', 'https://github.com/x', { env: { https_proxy: 'http://low:1', NO_PROXY: '*' } }, null],
    ['NO_PROXY *. prefix', 'https://a.b.example/x', { proxy: 'http://p:1', env: { no_proxy: '*.b.example' } }, null],
    [
      'NO_PROXY with a port',
      'https://b.example:8443/x',
      { proxy: 'http://p:1', env: { NO_PROXY: 'b.example:8443' } },
      null,
    ],
    [
      'NO_PROXY spaces and commas',
      'https://c.example/',
      { proxy: 'http://p:1', env: { NO_PROXY: ' a.example , c.example ' } },
      null,
    ],
    [
      'NO_PROXY not matching a longer name',
      'https://notb.example/',
      { proxy: 'http://p:1', env: { NO_PROXY: 'b.example' } },
      'http://p:1',
    ],
    ['NO_PROXY over http.proxy', 'https://localhost/', { proxy: 'http://p:1', env }, null],
    [
      'upper-case NO_PROXY over lower-case',
      'https://a.example/',
      { proxy: 'http://p:1', env: { NO_PROXY: 'b.example', no_proxy: 'a.example' } },
      'http://p:1',
    ],
    ['https_proxy', 'https://x.example/', { env: { https_proxy: 'http://low:1' } }, 'http://low:1'],
    [
      'HTTPS_PROXY over HTTP_PROXY',
      'https://x.example/',
      { env: { HTTP_PROXY: 'http://h:1', HTTPS_PROXY: 'http://s:1' } },
      'http://s:1',
    ],
    ['HTTP_PROXY', 'https://x.example/', { env: { HTTP_PROXY: 'http://h:1' } }, 'http://h:1'],
    ['http_proxy', 'https://x.example/', { env: { http_proxy: 'h:2' } }, 'http://h:2'],
    [
      'an empty http.proxy falls through',
      'https://x.example/',
      { proxy: '', env: { http_proxy: 'http://h:3' } },
      'http://h:3',
    ],
    ['no proxy at all', 'https://github.com/x', { env: {} }, null],
  ])('%s', (_label, target, options, expected) => {
    expect(proxyFor(target, options)).toBe(expected);
  });

  it('reads process.env when no env is given', () => {
    const saved = { ...process.env };
    try {
      for (const k of ['NO_PROXY', 'no_proxy', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'])
        delete process.env[k];
      process.env['HTTPS_PROXY'] = 'envproxy:9';
      expect(proxyFor('https://x.example/')).toBe('http://envproxy:9');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  it('throws on a target that is not a URL', () => {
    expect(() => proxyFor('not a url', { env: {} })).toThrow(TypeError);
  });
});

describe('agentFactory', () => {
  it('returns no agent without a proxy, so the request goes direct', () => {
    expect(agentFactory({ env: {} })('https://github.com/')).toBeUndefined();
    expect(
      agentFactory({ proxy: 'http://p:1', env: { NO_PROXY: 'github.com' } })('https://github.com/'),
    ).toBeUndefined();
  });

  it('keeps one tunnel agent per proxy', () => {
    const f = agentFactory({ proxy: 'http://p:1', env: {} });
    const a = f('https://github.com/');
    expect(a).toBeInstanceOf(TunnelAgent);
    expect(a?.proxyUrl).toBe('http://p:1');
    expect(f('https://example.com/')).toBe(a);
    expect(agentFactory({ proxy: 'http://p:1', env: {} })('https://github.com/')).not.toBe(a);
  });

  it('checks certificates unless strictSSL is false', () => {
    expect(agentFactory({ proxy: 'http://p:1', env: {} })('https://x/')?.strictSSL).toBe(true);
    expect(agentFactory({ proxy: 'http://p:1', env: {}, strictSSL: true })('https://x/')?.strictSSL).toBe(true);
    expect(agentFactory({ proxy: 'http://p:1', env: {}, strictSSL: false })('https://x/')?.strictSSL).toBe(false);
  });
});

describe('TunnelAgent', () => {
  it('is an https agent that checks certificates by default', () => {
    const agent = new TunnelAgent('http://p:1');
    expect(agent.strictSSL).toBe(true);
    expect(agent).toBeInstanceOf(https.Agent);
    expect(new TunnelAgent('http://p:1', { strictSSL: false }).strictSSL).toBe(false);
  });

  it('hands a refused tunnel to the connection callback', async () => {
    const { url } = await startProxy(403);
    const agent = new TunnelAgent(url);
    const err = await new Promise<Error | null>((resolve) => {
      expect(agent.createConnection({ host: 'example.com', port: 443 }, (e) => resolve(e))).toBeUndefined();
    });
    expect(err?.message).toMatch(/refused the connection to example\.com \(HTTP 403\)/);
  });

  it('reports a TLS failure through the tunnel', async () => {
    const { url, seen } = await startProxy();
    const plain = await listen(net.createServer((s) => s.end('not tls\r\n')));
    const agent = new TunnelAgent(url);
    const err = await new Promise<Error | null>((resolve) => {
      agent.createConnection({ hostname: '127.0.0.1', port: String(plain), servername: 'target.test' }, (e) =>
        resolve(e),
      );
    });
    expect(err).toBeInstanceOf(Error);
    expect(seen[0]?.path).toBe(`127.0.0.1:${plain}`);
  });
});

describe('tunnel', () => {
  it('opens a raw connection to the target through CONNECT', async () => {
    const { url, seen } = await startProxy();
    const port = await startTarget();
    const socket = await open(url, '127.0.0.1', port);
    expect(await get(socket, '127.0.0.1')).toMatch(/hello \/x$/);
    expect(seen).toEqual([{ path: `127.0.0.1:${port}`, host: `127.0.0.1:${port}`, auth: undefined }]);
  });

  it('drops the proxy answer timeout once the tunnel is open', async () => {
    const { url } = await startProxy();
    const port = await startTarget();
    const socket = await open(url, '127.0.0.1', port, { timeoutMs: 50 });
    expect((socket as net.Socket).timeout).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(socket.destroyed).toBe(false);
    expect(await get(socket, '127.0.0.1')).toMatch(/hello \/x$/);
  });

  it('logs in to the proxy with the user and password of its URL', async () => {
    const { url, seen } = await startProxy();
    const port = await startTarget();
    const withLogin = url.replace('http://', 'http://me%40corp:p%3Ass@');
    await open(withLogin, '127.0.0.1', port);
    expect(seen[0]?.auth).toBe(`Basic ${Buffer.from('me@corp:p:ss').toString('base64')}`);
  });

  it('explains a proxy that wants a login', async () => {
    const { url } = await startProxy(407);
    await expect(open(url, 'example.com', 443)).rejects.toThrow(
      /^proxy 127\.0\.0\.1:\d+ refused the connection to example\.com \(HTTP 407: proxy login needed \(put user:password@ in http\.proxy\)\)$/,
    );
  });

  it('names the status of any other refusal', async () => {
    const { url } = await startProxy(502);
    await expect(open(url, 'example.com', 443)).rejects.toThrow(/refused the connection to example\.com \(HTTP 502\)$/);
  });

  it('names the proxy when it cannot be reached', async () => {
    const dead = await listen(net.createServer());
    closers.pop()?.();
    await expect(open(`http://127.0.0.1:${dead}`, 'example.com', 443)).rejects.toThrow(
      /^proxy 127\.0\.0\.1:\d+: .*ECONNREFUSED/,
    );
  });

  it('gives up on a proxy that does not answer', async () => {
    const port = await listen(net.createServer(() => undefined));
    await expect(open(`http://127.0.0.1:${port}`, 'example.com', 443, { timeoutMs: 50 })).rejects.toThrow(
      `proxy 127.0.0.1:${port} did not answer for 0.05 s`,
    );
  });

  it('calls back once even when the proxy errors after refusing', async () => {
    const { url } = await startProxy(407);
    let calls = 0;
    await new Promise<void>((resolve) => {
      tunnel(url, 'example.com', 443, () => {
        calls++;
        setTimeout(resolve, 50);
      });
    });
    expect(calls).toBe(1);
  });
});

describe('looksBlocked', () => {
  const coded = (message: string, code: string): Error => Object.assign(new Error(message), { code });

  it.each<[string, unknown]>([
    ['a DNS failure code', coded('getaddrinfo ENOTFOUND github.com', 'ENOTFOUND')],
    ['a code alone', coded('failed', 'ECONNRESET')],
    ['a proxy login', new Error('HTTP 407 for https://x')],
    ['a forbidden download', new Error('HTTP 403 for https://x')],
    ['a server error', new Error('HTTP 503 for https://x')],
    ['a self-signed certificate', new Error('self-signed certificate in certificate chain')],
    ['an untrusted issuer', new Error('UNABLE_TO_GET_ISSUER_CERT_LOCALLY')],
    ['a proxy message', new Error('proxy 127.0.0.1:1 did not answer for 30 s')],
    ['a silent server', new Error('no response from host')],
    ['a plain string', 'ETIMEDOUT while downloading'],
    ['a lower-case message', new Error('econnrefused')],
  ])('blames the network for %s', (_label, err) => {
    expect(looksBlocked(err)).toBe(true);
  });

  it.each<[string, unknown]>([
    ['a checksum failure', new Error('build.zip failed its checksum')],
    ['a not-found download', new Error('HTTP 404 for https://x')],
    ['null', null],
    ['undefined', undefined],
    ['an empty object', {}],
    ['a number', 0],
  ])('does not blame the network for %s', (_label, err) => {
    expect(looksBlocked(err)).toBe(false);
  });
});
