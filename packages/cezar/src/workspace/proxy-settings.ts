import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  parseBypassList, proxySettingsSchema,
  type ProxyStateResponse, type ProxyTestFailure, type ProxyTestResult, type SetProxyInput, type TestProxyInput,
} from '@open-mercato/cezar-contract';
import { environmentNamesProxy, fetchThrough, proxyDispatcher, setSavedProxy } from '../core/proxy-fetch.ts';
import { assertCezarHomeWriteIsSandboxed, cezarHomeDir } from '../paths.ts';
import { atomicWriteJson, serializedByPath } from './config.ts';
import { SecretStore } from './secrets.ts';

/** Settings › Network. `~/.cezar/proxy.json` (0600) holds the settings, its password sealed with the
 *  secrets data key. Another running cezar picks a change up when it restarts. */
const storedSchema = proxySettingsSchema.omit({ hasPassword: true }).extend({ password: z.string().optional() }).strict();
type Stored = z.infer<typeof storedSchema>;

export class ProxySettingsError extends Error {}

const UNREADABLE = 'The saved proxy settings cannot be read. Enter them again or remove them.';
const LOCKED = 'The saved proxy password cannot be decrypted. Unlock the OS keychain and restart cezar, or enter the password again.';
/** Nothing listens here: requests fail instead of leaving without the proxy the user asked for. */
const BLOCKED = { url: 'http://127.0.0.1:1', noProxy: '' };

const path = (env: NodeJS.ProcessEnv): string => join(cezarHomeDir(env), 'proxy.json');

async function readStored(env: NodeJS.ProcessEnv): Promise<Stored | null> {
  let text: string;
  try { text = await readFile(path(env), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ProxySettingsError(UNREADABLE);
  }
  try { return storedSchema.parse(JSON.parse(text)); }
  catch { throw new ProxySettingsError(UNREADABLE); }
}

async function openPassword(stored: Stored, env: NodeJS.ProcessEnv): Promise<string> {
  if (!stored.password) return '';
  try { return await new SecretStore(env).openManaged('proxy', 'password', stored.password); }
  catch { throw new ProxySettingsError(LOCKED); }
}

function proxyUrl(proxy: Pick<Stored, 'type' | 'host' | 'port' | 'username'>, password: string): string {
  const signIn = proxy.username ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(password)}@` : '';
  return `${proxy.type}://${signIn}${proxy.host}:${proxy.port}`;
}

/** Puts the saved settings into effect: at startup and after every change. Never throws. */
export async function applyProxySettings(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  try {
    const stored = await readStored(env);
    setSavedProxy(stored?.enabled ? { url: proxyUrl(stored, await openPassword(stored, env)), noProxy: stored.noProxy } : null);
    return undefined;
  } catch (error) {
    setSavedProxy(BLOCKED);
    return error instanceof ProxySettingsError ? error.message : UNREADABLE;
  }
}

export async function proxyState(env: NodeJS.ProcessEnv = process.env): Promise<ProxyStateResponse> {
  const environmentProxy = environmentNamesProxy(env);
  try {
    const stored = await readStored(env);
    if (!stored) return { settings: null, environmentProxy };
    const { password, ...settings } = stored;
    const error = stored.enabled ? await openPassword(stored, env).then(() => undefined, (cause: Error) => cause.message) : undefined;
    return { settings: { ...settings, hasPassword: password !== undefined }, environmentProxy, ...(error ? { error } : {}) };
  } catch (error) {
    return { settings: null, environmentProxy, error: (error as Error).message };
  }
}

/** The stored password goes only to the proxy it was saved for, so an edited address needs it again. */
async function keptPassword(input: TestProxyInput, env: NodeJS.ProcessEnv): Promise<{ sealed?: string; plain: string }> {
  const stored = await readStored(env).catch(() => null);
  if (!stored?.password || !input.username) return { plain: '' };
  if (stored.type !== input.type || stored.host !== input.host || stored.port !== input.port || stored.username !== input.username) {
    throw new ProxySettingsError('Enter the password again: the proxy address or username changed.');
  }
  return { sealed: stored.password, plain: await openPassword(stored, env) };
}

export async function saveProxySettings(input: SetProxyInput, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { password, noProxy, ...rest } = input;
  const settings = { ...rest, noProxy: parseBypassList(noProxy).entries.join(',') };
  await serializedByPath(path(env), async () => {
    let sealed: string | undefined;
    if (password === undefined) sealed = (await keptPassword(input, env)).sealed;
    else if (password && input.username) {
      try { sealed = await new SecretStore(env).sealManaged('proxy', 'password', password); }
      catch { throw new ProxySettingsError('The password could not be encrypted. Unlock the OS keychain and try again.'); }
    }
    await atomicWriteJson(path(env), { ...settings, ...(sealed ? { password: sealed } : {}) } satisfies Stored);
  });
  await applyProxySettings(env);
}

export async function removeProxySettings(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  assertCezarHomeWriteIsSandboxed(path(env));
  await serializedByPath(path(env), () => rm(path(env), { force: true }));
  await applyProxySettings(env);
}

const TARGETS = [
  { target: 'github', url: 'https://api.github.com/zen' },
  { target: 'jira', url: 'https://api.atlassian.com/' },
] as const;

function failure(error: unknown): ProxyTestFailure {
  const seen: string[] = [];
  for (let cause = error; cause instanceof Error && seen.length < 5; cause = cause.cause) {
    seen.push(`${cause.name} ${(cause as NodeJS.ErrnoException).code ?? ''} ${cause.message}`);
  }
  const text = seen.join('\n');
  if (/\(407\)|authentication (?:failed|required|rejected)|no acceptable auth/i.test(text)) return 'sign-in';
  if (/TimeoutError|timeout|ETIMEDOUT/i.test(text)) return 'timeout';
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH/.test(text)) return 'unreachable';
  if (/Proxy response|SOCKS5/i.test(text)) return 'refused';
  return 'failed';
}

/** One anonymous request to GitHub and one to Atlassian through the entered proxy. Saves nothing;
 *  any HTTP answer means the tunnel works. */
export async function testProxy(
  input: TestProxyInput, env: NodeJS.ProcessEnv = process.env, targets: ReadonlyArray<{ target: ProxyTestResult['target']; url: string }> = TARGETS,
): Promise<ProxyTestResult[]> {
  if (env.CEZ_DRY_RUN === '1') throw new ProxySettingsError('Dry run: no proxy is contacted.');
  const password = input.password ?? (await keptPassword(input, env)).plain;
  const dispatcher = await proxyDispatcher(new URL(proxyUrl(input, password)));
  try {
    return await Promise.all(targets.map(async ({ target, url }) => {
      const started = performance.now();
      const ms = () => Math.round(performance.now() - started);
      try {
        const response = await fetchThrough(dispatcher, url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
        await response.body?.cancel();
        return { target, ok: true, ms: ms() };
      } catch (error) {
        return { target, ok: false, ms: ms(), reason: failure(error) };
      }
    }));
  } finally { await dispatcher.destroy().catch(() => {}); }
}
