import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { proxyChildEnv, proxyFor, setSavedProxy } from '../core/proxy-fetch.ts';
import { execFileSync } from '../core/process-launch.ts';
import { applyProxySettings, proxyState, removeProxySettings, saveProxySettings, testProxy } from './proxy-settings.ts';

let home: string;
let env: NodeJS.ProcessEnv;
const input = { enabled: true, type: 'http' as const, host: 'proxy.test', port: 3128, username: 'me', password: 'p@ss word', noProxy: 'direct.test' };
const route = () => proxyFor(new URL('https://api.github.com'))?.href ?? null;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'cez-proxy-')));
  env = { CEZ_HOME: home, CEZ_SECRETS_KEYCHAIN: '0' };
});
afterEach(async () => { setSavedProxy(null); await rm(home, { recursive: true, force: true }); });

describe('saved proxy settings', () => {
  it('takes effect on save, seals the password and never returns it', async () => {
    await saveProxySettings(input, env);
    expect(route()).toBe('http://me:p%40ss%20word@proxy.test:3128/');
    const file = join(home, 'proxy.json');
    expect(await readFile(file, 'utf8')).not.toContain('p@ss');
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    const state = await proxyState(env);
    expect(state.settings).toMatchObject({ enabled: true, hasPassword: true, host: 'proxy.test' });
    expect(JSON.stringify(state)).not.toContain('p@ss');
  });

  it('stores the bypass list in one form', async () => {
    await saveProxySettings({ ...input, noProxy: 'https://Jira.corp.local:8443/browse/X-1, *.internal.test\n10.0.0.0/8 http://localhost:3000 internal.test' }, env);
    expect((await proxyState(env)).settings?.noProxy).toBe('jira.corp.local:8443,internal.test,10.0.0.0/8,localhost:3000');
  });

  it('keeps the password for the same address only', async () => {
    await saveProxySettings(input, env);
    const { password: _, ...rest } = input;
    await saveProxySettings({ ...rest, enabled: false }, env);
    expect(route()).toBeNull();
    await saveProxySettings(rest, env);
    expect(route()).toBe('http://me:p%40ss%20word@proxy.test:3128/');
    await expect(saveProxySettings({ ...rest, host: 'other.test' }, env)).rejects.toThrow(/password again/);
    await expect(testProxy({ type: 'http', host: 'other.test', port: 3128, username: 'me' }, env, [])).rejects.toThrow(/password again/);
  });

  it('blocks requests, not bypasses the proxy, when the file cannot be read', async () => {
    await writeFile(join(home, 'proxy.json'), 'not json');
    expect(await applyProxySettings(env)).toMatch(/cannot be read/);
    expect(route()).toBe('http://127.0.0.1:1/');
    expect((await proxyState(env)).error).toMatch(/cannot be read/);
    await removeProxySettings(env);
    expect(route()).toBeNull();
  });
});

describe('the environment of cockpit-run gh and git', () => {
  const base = { PATH: '/bin', HTTPS_PROXY: 'http://env:1', NO_PROXY: 'x' };

  it('carries the saved proxy to gh and network git, and to nothing else', () => {
    setSavedProxy({ url: 'socks5://p:1080', noProxy: 'y' });
    expect(proxyChildEnv('gh', ['api'], base)).toEqual({ PATH: '/bin', https_proxy: 'socks5://p:1080', http_proxy: 'socks5://p:1080', no_proxy: 'localhost,127.0.0.1,::1,y' });
    expect(proxyChildEnv('git', ['-C', '/r', 'fetch'], base)).toMatchObject({ https_proxy: 'socks5h://p:1080' });
    expect(proxyChildEnv('git', ['status'], base)).toBe(base);
    expect(proxyChildEnv('node', ['fetch'], base)).toBe(base);
  });

  it('only fills the name gh reads when nothing is saved', () => {
    expect(proxyChildEnv('gh', [], base)).toBe(base);
    expect(proxyChildEnv('gh', [], { ALL_PROXY: 'http://a:2' })).toEqual({ ALL_PROXY: 'http://a:2', https_proxy: 'http://a:2' });
  });

  it('reaches a real child through the launch boundary', () => {
    setSavedProxy({ url: 'http://p:3128', noProxy: '' });
    const out = execFileSync('git', ['-c', 'alias.probe=!printf %s "$https_proxy" #', 'probe', 'fetch'], { encoding: 'utf8' });
    expect(out).toBe('http://p:3128');
  });
});

describe('testProxy', () => {
  it('reports a tunnel that works, a refused sign-in and an unreachable proxy', async () => {
    const sockets: Socket[] = [];
    const target = createServer((_req, res) => res.end('ok'));
    const proxy = createServer();
    proxy.on('connect', (req, socket: Socket) => {
      sockets.push(socket);
      if (req.headers['proxy-authorization'] !== `Basic ${Buffer.from('me:right').toString('base64')}`) {
        socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        return;
      }
      const up = connect((target.address() as AddressInfo).port, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 OK\r\n\r\n'); up.pipe(socket); socket.pipe(up);
      });
      sockets.push(up);
    });
    for (const server of [target, proxy]) await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const base = { type: 'http' as const, host: '127.0.0.1', port: (proxy.address() as AddressInfo).port, username: 'me' };
      const targets = [{ target: 'github' as const, url: 'http://github.invalid/' }];
      expect(await testProxy({ ...base, password: 'right' }, env, targets)).toMatchObject([{ ok: true }]);
      expect(await testProxy({ ...base, password: 'wrong' }, env, targets)).toMatchObject([{ ok: false, reason: 'sign-in' }]);
      expect(await testProxy({ ...base, port: 1, password: 'right' }, env, targets)).toMatchObject([{ ok: false, reason: 'unreachable' }]);
    } finally {
      for (const socket of sockets) socket.destroy();
      for (const server of [target, proxy]) await new Promise((done) => server.close(done));
    }
  });
});
