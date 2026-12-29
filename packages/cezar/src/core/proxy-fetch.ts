import { BlockList, isIP } from 'node:net';
import type { Dispatcher } from 'undici';
import { normalizeBypassEntry } from '@open-mercato/cezar-contract';

/**
 * Outbound proxy for cezar's own GitHub and issue-tracker requests, and for the `gh` and network
 * `git` commands the cockpit runs (`process-launch.ts`). Two sources, in this order:
 *
 *  1. Settings › Network, while it is on (`workspace/proxy-settings.ts` calls `setSavedProxy`).
 *  2. The standard variables, lowercase first: `HTTPS_PROXY` / `HTTP_PROXY` by target scheme, then
 *     `ALL_PROXY`, with `NO_PROXY` for exceptions. `gh` and `git` read these themselves.
 *
 * The saved proxy never enters `process.env`, so agents get neither it nor its password.
 */
const PROXY_NAMES = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);

let saved: { url: string; noProxy: string } | null = null;
export function setSavedProxy(next: { url: string; noProxy: string } | null): void { saved = next; }

const variable = (env: NodeJS.ProcessEnv, name: string): string =>
  (env[name.toLowerCase()] || env[name] || '').trim();

const activeEnv = (): NodeJS.ProcessEnv => (saved ? { ALL_PROXY: saved.url, NO_PROXY: saved.noProxy } : process.env);

export const environmentNamesProxy = (env: NodeJS.ProcessEnv = process.env): boolean =>
  ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'].some((name) => variable(env, name) !== '');

/** Always direct, whatever the list says: the cockpit and local services. */
const LOOPBACK = 'localhost,127.0.0.1,::1';

/** Whether `address` (an IP literal) is inside the CIDR `range`. Names are never resolved. */
function inRange(address: string, range: string): boolean {
  const [network, bits] = range.split('/');
  const family = isIP(network!);
  if (!family || isIP(address) !== family) return false;
  const list = new BlockList();
  list.addSubnet(network!, Number(bits), family === 6 ? 'ipv6' : 'ipv4');
  return list.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

function bypassed(url: URL, noProxy: string): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'))) return true;
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return noProxy.toLowerCase().split(/[,\s]+/).filter(Boolean).some((raw) => {
    const entry = normalizeBypassEntry(raw);
    if (!entry) return false;
    if (entry === '*') return true;
    if (entry.includes('/')) return inRange(host, entry);
    // `host:port` and `[v6]:port` carry a port; a bare IPv6 address does not.
    const [, name, entryPort] = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(entry) ?? [, entry];
    const suffix = name!.replace(/^\[|\]$/g, '');
    if (entryPort && entryPort !== port) return false;
    return host === suffix || (!isIP(host) && host.endsWith(`.${suffix}`));
  });
}

/** The proxy `target` goes through, or null for a direct request. Never names the value in an
 *  error: a proxy URL can carry a password. */
export function proxyFor(target: URL, env: NodeJS.ProcessEnv = activeEnv()): URL | null {
  const raw = variable(env, target.protocol === 'https:' ? 'HTTPS_PROXY' : 'HTTP_PROXY') || variable(env, 'ALL_PROXY');
  if (!raw || bypassed(target, variable(env, 'NO_PROXY'))) return null;
  // `host:port` means an HTTP proxy, as in curl and gh. undici always resolves names at the SOCKS
  // proxy, which is what `socks5h` asks for, but only knows the `socks5` spelling.
  const value = (raw.includes('://') ? raw : `http://${raw}`).replace(/^socks5h:/i, 'socks5:');
  if (!URL.canParse(value)) throw new Error('The configured proxy is not a valid URL.');
  const proxy = new URL(value);
  if (!['http:', 'https:', 'socks5:'].includes(proxy.protocol)) {
    throw new Error('The configured proxy must be http://, https://, socks5:// or socks5h://.');
  }
  return proxy;
}

/** undici loads on first use only: most cockpits have no proxy. */
export async function proxyDispatcher(proxy: URL): Promise<Dispatcher> {
  const { ProxyAgent, Socks5ProxyAgent } = await import('undici');
  return proxy.protocol === 'socks5:' ? new Socks5ProxyAgent(proxy) : new ProxyAgent(proxy.href);
}

/** undici's own fetch: Node's built-in one may reject a dispatcher from another undici version. */
export async function fetchThrough(dispatcher: Dispatcher, input: string | URL, init?: RequestInit): Promise<Response> {
  const undici = await import('undici');
  return await undici.fetch(input, { ...(init as object), dispatcher }) as unknown as Response;
}

const dispatchers = new Map<string, Promise<Dispatcher>>();

/** `fetch`, through the configured proxy. With none it is the global `fetch`, looked up per call.
 *  A broken proxy setting fails the request; it never falls back to a direct connection. */
export const proxyFetch: typeof fetch = async (input, init) => {
  const proxy = proxyFor(new URL(input instanceof Request ? input.url : input));
  if (!proxy) return fetch(input, init);
  let dispatcher = dispatchers.get(proxy.href);
  if (!dispatcher) dispatchers.set(proxy.href, dispatcher = proxyDispatcher(proxy));
  return fetchThrough(await dispatcher, input as string | URL, init);
};

const GIT_NETWORK = new Set(['fetch', 'push', 'pull', 'clone', 'ls-remote']);

/** The environment of a cockpit-run `gh` or network `git`; any other program's is returned as is. */
export function proxyChildEnv<T extends NodeJS.ProcessEnv>(file: string, args: readonly string[], env: T): T {
  if (file !== 'gh' && !(file === 'git' && args.some((arg) => GIT_NETWORK.has(arg)))) return env;
  if (!saved) {
    // `gh` does not read ALL_PROXY, so one set on its own is passed on under the name it reads.
    const all = variable(env, 'ALL_PROXY');
    return file === 'gh' && all && !variable(env, 'HTTPS_PROXY') ? { ...env, https_proxy: all } : env;
  }
  // Lowercase, the one spelling curl accepts for http. curl resolves names locally for `socks5`.
  const url = file === 'git' ? saved.url.replace(/^socks5:/, 'socks5h:') : saved.url;
  return {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => !PROXY_NAMES.has(name.toUpperCase()))),
    https_proxy: url, http_proxy: url, no_proxy: [LOOPBACK, saved.noProxy].filter(Boolean).join(','),
  } as unknown as T;
}
