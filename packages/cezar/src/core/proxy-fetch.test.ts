import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, type Server as HttpServer } from 'node:http';
import { connect, createServer as createTcpServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTrackerService } from '../server/tracker/index.ts';
import { normalizeBypassEntry } from '@open-mercato/cezar-contract';
import { proxyFetch, proxyFor } from './proxy-fetch.ts';

const via = (target: string, env: NodeJS.ProcessEnv) => proxyFor(new URL(target), env)?.href ?? null;

describe('proxyFor', () => {
  const env = { HTTPS_PROXY: 'http://secure:1', HTTP_PROXY: 'http://plain:2', ALL_PROXY: 'socks5://all:3' };

  it('picks by target scheme, falls back to ALL_PROXY, and prefers lowercase', () => {
    expect(via('https://a.test', env)).toBe('http://secure:1/');
    expect(via('http://a.test', env)).toBe('http://plain:2/');
    expect(via('https://a.test', { ALL_PROXY: 'socks5h://all:3' })).toBe('socks5://all:3');
    expect(via('https://a.test', { ...env, https_proxy: 'lower:4' })).toBe('http://lower:4/');
    expect(via('https://a.test', { HTTP_PROXY: 'http://plain:2', HTTPS_PROXY: ' ' })).toBeNull();
  });

  it.each([
    ['*', 'https://a.test', true],
    ['a.test', 'https://a.test', true],
    ['a.test', 'https://x.a.test', true],
    ['.a.test', 'https://x.a.test', true],
    ['*.a.test', 'https://x.a.test', true],
    ['a.test', 'https://nota.test', false],
    ['b.test, a.test:443', 'https://a.test', true],
    ['a.test:8443', 'https://a.test', false],
    ['', 'http://127.0.0.1:4321', true],
    ['', 'http://localhost:4321', true],
    ['', 'http://[::1]:4321', true],
    [',', 'https://a.test', false],
    ['https://a.test/path', 'https://a.test', true],
    ['10.0.0.0/8', 'https://10.20.30.40', true],
    ['10.0.0.0/8', 'https://11.0.0.1', false],
    ['10.0.0.0/8', 'https://10.example.test', false],
    ['fd00::/8', 'https://[fd12::1]', true],
    ['fd12::1', 'https://[fd12::1]', true],
    ['[fd12::1]:8443', 'https://[fd12::1]:8443', true],
    ['2.3.4', 'https://1.2.3.4', false],
    ['', 'http://app.localhost:3000', true],
  ])('NO_PROXY=%j with %s: direct is %s', (noProxy, target, direct) => {
    expect(via(target, { ...env, NO_PROXY: noProxy }) === null).toBe(direct);
  });

  it('refuses an unusable proxy without repeating its password', () => {
    for (const bad of ['ftp://u:hunter2@p:1', 'http://u:hunter2@p:notaport']) {
      expect(() => via('https://a.test', { HTTPS_PROXY: bad })).toThrow(/^(?!.*hunter2).*configured proxy/);
    }
  });
});

describe('normalizeBypassEntry', () => {
  it.each([
    ['localhost', 'localhost'],
    ['http://localhost:4321/x', 'localhost:4321'],
    ['https://Jira.Example.com/browse', 'jira.example.com'],
    ['.example.com', 'example.com'],
    ['*.example.com', 'example.com'],
    ['host:80', 'host:80'],
    ['192.168.0.0/16', '192.168.0.0/16'],
    ['::1', '::1'],
    ['*', '*'],
    ['10.0.0.0/99', null],
    ['not a host', null],
    ['https://user:pw@host', null],
    ['', null],
  ])('%j becomes %j', (input, stored) => {
    expect(normalizeBypassEntry(input)).toBe(stored);
  });
});

// Real servers: the target's name does not resolve, so an answer proves the proxy was used.
describe('proxyFetch', () => {
  const open: Array<Server | HttpServer> = [];
  const sockets = new Set<Socket>();
  const listen = async (server: Server | HttpServer): Promise<number> => {
    open.push(server);
    server.on('connection', (socket: Socket) => { sockets.add(socket); socket.on('error', () => {}); });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    return (server.address() as AddressInfo).port;
  };
  const pipe = (client: Socket, port: number, ready: (upstream: Socket) => void): void => {
    const upstream = connect(port, '127.0.0.1', () => { ready(upstream); upstream.pipe(client); client.pipe(upstream); });
    upstream.on('error', () => client.destroy());
  };
  const target = (body: unknown) => listen(createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  }));

  async function httpProxy(targetPort: number, seen: string[]): Promise<number> {
    const server = createServer((_req, res) => { res.statusCode = 500; res.end(); });
    server.on('connect', (req, socket: Socket) => {
      seen.push(`${req.url} ${req.headers['proxy-authorization'] ?? ''}`.trim());
      pipe(socket, targetPort, () => socket.write('HTTP/1.1 200 OK\r\n\r\n'));
    });
    return listen(server);
  }

  /** RFC 1928/1929: username/password sign-in, then CONNECT by domain name. */
  async function socksProxy(targetPort: number, seen: string[]): Promise<number> {
    return listen(createTcpServer((client) => {
      client.once('data', () => {
        client.write(Buffer.from([5, 2]));
        client.once('data', (auth: Buffer) => {
          const user = auth.subarray(2, 2 + auth[1]!);
          const password = auth.subarray(3 + auth[1]!);
          client.write(Buffer.from([1, 0]));
          client.once('data', (request: Buffer) => {
            const host = request.subarray(5, 5 + request[4]!);
            seen.push(`${host}:${request.readUInt16BE(5 + request[4]!)} ${user}:${password}`);
            pipe(client, targetPort, () => client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])));
          });
        });
      });
    }));
  }

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await Promise.all(open.splice(0).map((server) => new Promise((done) => server.close(done))));
  });

  it('tunnels through an authenticated HTTP proxy', async () => {
    const seen: string[] = [];
    const port = await httpProxy(await target({ ok: 1 }), seen);
    vi.stubEnv('HTTP_PROXY', `http://me:p%40ss@127.0.0.1:${port}`);
    const response = await proxyFetch('http://jira.invalid/x', { redirect: 'error' });
    expect(await response.json()).toEqual({ ok: 1 });
    expect(seen).toEqual([`jira.invalid:80 Basic ${Buffer.from('me:p@ss').toString('base64')}`]);
  });

  it('tunnels through an authenticated SOCKS5 proxy, which resolves the name', async () => {
    const seen: string[] = [];
    const port = await socksProxy(await target({ ok: 2 }), seen);
    vi.stubEnv('ALL_PROXY', `socks5h://me:p%40ss@127.0.0.1:${port}`);
    const response = await proxyFetch(new URL('http://jira.invalid/x'));
    expect(await response.json()).toEqual({ ok: 2 });
    expect(seen).toEqual(['jira.invalid:80 me:p@ss']);
  });

  it('fails when the proxy is down instead of going direct', async () => {
    const direct = vi.fn();
    vi.stubGlobal('fetch', direct);
    vi.stubEnv('ALL_PROXY', 'http://127.0.0.1:1');
    await expect(proxyFetch('http://jira.invalid/x')).rejects.toThrow();
    expect(direct).not.toHaveBeenCalled();
  });

  it('is the global fetch, with its arguments untouched, when no proxy applies', async () => {
    const direct = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', direct);
    const init = { redirect: 'manual' as const };
    await proxyFetch('https://a.test/x', init);
    expect(direct).toHaveBeenCalledWith('https://a.test/x', init);
  });

  it('carries the Jira client the cockpit builds', async () => {
    const seen: string[] = [];
    const port = await httpProxy(await target({}), seen);
    vi.stubEnv('HTTPS_PROXY', `127.0.0.1:${port}`);
    const root = await realpath(await mkdtemp(join(tmpdir(), 'cez-proxy-jira-')));
    try {
      const trackers = createTrackerService({ CEZ_HOME: join(root, 'home') });
      await trackers.saveConnection(root, { kind: 'jira', origin: 'https://acme.atlassian.net', email: 'dev@acme.test', token: 'secret' });
      // The target speaks no TLS, so the read fails; what matters is where it was sent.
      expect(await trackers.candidates(root, { kind: 'jira', limit: 50 })).toMatchObject({ available: false, code: 'unavailable' });
      expect(new Set(seen)).toEqual(new Set(['acme.atlassian.net:443']));
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
