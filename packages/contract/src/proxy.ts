import { z } from 'zod';

/** Settings › Network: the outbound proxy for GitHub and the issue trackers. */
export const proxyTypeSchema = z.enum(['http', 'https', 'socks5']);
export type ProxyType = z.infer<typeof proxyTypeSchema>;

const HOST = /^(?:\[[0-9a-f:.]+\]|[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?)$/i;

const endpoint = {
  type: proxyTypeSchema,
  /** A bare host name or address: no scheme, port or path. */
  host: z.string().trim().min(1, 'Enter the proxy host.').max(253).regex(HOST, 'Enter only the host name or IP address, without http:// or a port.'),
  port: z.number().int().min(1, 'The port is a number from 1 to 65535.').max(65535, 'The port is a number from 1 to 65535.'),
  /** Empty: the proxy needs no sign-in. */
  username: z.string().max(255),
};

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

const isIpv6 = (value: string): boolean => value.split(':').length > 2 && /^[0-9a-f:]+(?:(?:\d{1,3}\.){3}\d{1,3})?$/.test(value);

/**
 * One bypass entry in its stored form, or null when it is not one: `*`, a host or domain (which
 * covers its subdomains), `host:port`, an IP address, or a CIDR range. A pasted URL is reduced to
 * its host (and port, when it is not the scheme's own).
 */
export function normalizeBypassEntry(input: string): string | null {
  const value = input.trim().toLowerCase();
  if (value === '*') return '*';
  const range = /^([0-9a-f:.]+)\/(\d{1,3})$/.exec(value);
  if (range) {
    const [, address, bits] = range;
    const v6 = isIpv6(address!);
    return (v6 || IPV4.test(address!)) && Number(bits) <= (v6 ? 128 : 32) ? value : null;
  }
  if (isIpv6(value)) return value;
  // No `URL` here: this package runs without DOM or Node types.
  const [, scheme, authority] = /^(?:([a-z][a-z0-9+.-]*):\/\/)?([^/?#]*)/.exec(value)!;
  const parts = /^(\[[^\]]*\]|[^:@[\]]*)(?::(\d{1,5}))?$/.exec(authority!.replace(/^\*?\./, ''));
  // A path without a scheme is a typo, not a URL.
  if (!parts || (!scheme && value.length > authority!.length && value !== `${authority}/`)) return null;
  const [, name, port] = parts;
  const bracketed = name!.startsWith('[');
  const host = bracketed ? name!.slice(1, -1) : name!;
  if (bracketed ? !isIpv6(host) : !HOST.test(host)) return null;
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null;
  const implied = (scheme === 'http' && port === '80') || (scheme === 'https' && port === '443');
  if (port === undefined || implied) return host;
  return `${bracketed ? `[${host}]` : host}:${Number(port)}`;
}

/** A bypass list as typed (commas, spaces or lines), split into stored entries and rejects. */
export function parseBypassList(text: string): { entries: string[]; invalid: string[] } {
  const entries = new Set<string>();
  const invalid: string[] = [];
  for (const raw of text.split(/[,\s]+/).filter(Boolean)) {
    const entry = normalizeBypassEntry(raw);
    if (entry === null) invalid.push(raw);
    else entries.add(entry);
  }
  return { entries: [...entries], invalid };
}

const bypassList = z.string().max(2000).refine((text) => parseBypassList(text).invalid.length === 0, {
  message: 'The bypass list takes host names, domains, IP addresses, CIDR ranges or URLs.',
});

/** What a read answers. The password never leaves the server; `hasPassword` says one is stored. */
export const proxySettingsSchema = z.object({
  ...endpoint, enabled: z.boolean(), noProxy: z.string().max(2000), hasPassword: z.boolean(),
}).strict();
export type ProxySettings = z.infer<typeof proxySettingsSchema>;

export const proxyStateResponseSchema = z.object({
  settings: proxySettingsSchema.nullable(),
  /** The environment cezar started with names a proxy, used while the saved one is off. */
  environmentProxy: z.boolean(),
  /** The saved settings cannot be used; requests are blocked rather than sent directly. */
  error: z.string().optional(),
});
export type ProxyStateResponse = z.infer<typeof proxyStateResponseSchema>;

/** Omit `password` to keep the stored one; the server refuses that when host, port, type or user changed. */
export const setProxyInputSchema = z.object({
  ...endpoint, enabled: z.boolean(), noProxy: bypassList, password: z.string().max(255).optional(),
}).strict();
export type SetProxyInput = z.infer<typeof setProxyInputSchema>;

export const testProxyInputSchema = z.object({ ...endpoint, password: z.string().max(255).optional() }).strict();
export type TestProxyInput = z.infer<typeof testProxyInputSchema>;

export const proxyTestFailureSchema = z.enum(['unreachable', 'sign-in', 'refused', 'timeout', 'failed']);
export type ProxyTestFailure = z.infer<typeof proxyTestFailureSchema>;

export const proxyTestResultSchema = z.object({
  target: z.enum(['github', 'jira']),
  ok: z.boolean(),
  ms: z.number().int().nonnegative(),
  reason: proxyTestFailureSchema.optional(),
});
export type ProxyTestResult = z.infer<typeof proxyTestResultSchema>;
export const testProxyResponseSchema = z.object({ results: z.array(proxyTestResultSchema) });
export type TestProxyResponse = z.infer<typeof testProxyResponseSchema>;
