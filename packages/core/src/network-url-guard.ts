/**
 * Shared Outbound Endpoint & SSRF Guard
 *
 * Validates HTTP(S) base URLs and resolved DNS addresses before outbound
 * requests to remote compute servers, model backends, or cloud APIs.
 * Blocks cloud metadata (169.254.0.0/16, fd00:ec2::254, metadata.google.internal),
 * link-local (fe80::/10), and unspecified (0.0.0.0/8, ::) targets while allowing
 * legitimate loopback and private LAN hosts for local/LAN model servers.
 */

import dns from 'node:dns';
import net from 'node:net';

const REMOTE_SESSION_ID_PATTERN = /^[A-Za-z0-9._~-]{8,256}$/;

export class RemoteHostNotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteHostNotAllowedError';
  }
}

export type RemoteHostLookup = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<Array<{ address: string; family: number }>>;

export interface RemoteUrlValidationOptions {
  /** Allow a non-root base path (e.g., https://api.openai.com/v1). Default false. */
  allowPath?: boolean;
  /** Disallow loopback/private RFC1918/ULA addresses (for cloud APIs if desired). Default false. */
  label?: string;
}

export function isValidRemoteSessionId(value: unknown): value is string {
  return typeof value === 'string' && REMOTE_SESSION_ID_PATTERN.test(value);
}

function normalizeHostname(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  const unbracketed = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
  return unbracketed.replace(/\.+$/, '');
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    octets.push(num);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isDisallowedIpv4Octets([a, b]: [number, number, number, number]): boolean {
  // Unspecified 0.0.0.0/8 (RFC 1122 "this network")
  if (a === 0) return true;
  // IPv4 link-local / cloud metadata (169.254.0.0/16)
  if (a === 169 && b === 254) return true;
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  const zoneIndex = raw.indexOf('%');
  const ip = zoneIndex >= 0 ? raw.slice(0, zoneIndex) : raw;
  if (!ip.includes(':')) return null;

  let normalized = ip;
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (halves.length === 2 ? missing < 0 : left.length !== 8) return null;

  const parts = halves.length === 2
    ? [...left, ...Array<string>(missing).fill('0'), ...right]
    : left;
  if (parts.length !== 8) return null;

  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function isDisallowedIpv6Groups(groups: number[]): boolean {
  // Unspecified address (::)
  if (groups.every(g => g === 0)) {
    return true;
  }

  // IPv6 link-local (fe80::/10 -> fe80..febf)
  if ((groups[0] & 0xffc0) === 0xfe80) {
    return true;
  }

  // AWS EC2 IPv6 IMDS (fd00:ec2::254)
  if (
    groups[0] === 0xfd00
    && groups[1] === 0x0ec2
    && groups[2] === 0
    && groups[3] === 0
    && groups[4] === 0
    && groups[5] === 0
    && groups[6] === 0
    && groups[7] === 0x0254
  ) {
    return true;
  }

  // IPv4-mapped (::ffff:a.b.c.d), IPv4-translated (::ffff:0:a.b.c.d),
  // NAT64 well-known prefix (64:ff9b::a.b.c.d), and IPv4-compatible (::a.b.c.d, excluding ::1)
  const isIpv4Mapped = groups[0] === 0 && groups[1] === 0 && groups[2] === 0
    && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff;
  const isIpv4Translated = groups[0] === 0 && groups[1] === 0 && groups[2] === 0
    && groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0;
  const isNat64WellKnown = groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0
    && groups[3] === 0 && groups[4] === 0 && groups[5] === 0;
  const isIpv4Compatible = groups[0] === 0 && groups[1] === 0 && groups[2] === 0
    && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && !(groups[6] === 0 && groups[7] === 1);

  if (isIpv4Mapped || isIpv4Translated || isNat64WellKnown || isIpv4Compatible) {
    const octets: [number, number, number, number] = [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ];
    if (isDisallowedIpv4Octets(octets)) {
      return true;
    }
  }

  return false;
}

export function isDisallowedRemoteHost(hostname: string): boolean {
  const bare = normalizeHostname(hostname);
  if (!bare) return true;

  if (
    bare === 'metadata.google.internal'
    || bare.endsWith('.metadata.google.internal')
    || bare === 'metadata.goog'
  ) {
    return true;
  }

  const ipv4 = parseIpv4Octets(bare);
  if (ipv4) {
    return isDisallowedIpv4Octets(ipv4);
  }

  const ipv6 = parseIpv6Groups(bare);
  if (ipv6) {
    return isDisallowedIpv6Groups(ipv6);
  }

  return false;
}

export function validateRemoteServerUrl(
  rawUrl: unknown,
  options: RemoteUrlValidationOptions = {},
): { ok: true; origin: string; normalizedUrl: string } | { ok: false; error: string } {
  const label = options.label || 'Server URL';
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, error: `${label === 'Server URL' ? 'serverUrl' : label} must be a non-empty string` };
  }

  const trimmed = rawUrl.trim();
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return { ok: false, error: `${label} must not contain query parameters or fragments` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `${label} must use http or https protocol` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: `${label} must not contain embedded credentials` };
  }

  if (parsed.search || parsed.hash) {
    return { ok: false, error: `${label} must not contain query parameters or fragments` };
  }

  const hasNonRootPath = Boolean(parsed.pathname && parsed.pathname !== '/');
  if (!options.allowPath && hasNonRootPath) {
    return { ok: false, error: `${label} must not contain a non-root path` };
  }

  if (isDisallowedRemoteHost(parsed.hostname)) {
    return { ok: false, error: `${label} host is not allowed` };
  }

  const cleanedPath = hasNonRootPath ? parsed.pathname.replace(/\/+$/, '') : '';
  return {
    ok: true,
    origin: parsed.origin,
    normalizedUrl: `${parsed.origin}${cleanedPath}`,
  };
}

/**
 * Resolve DNS for an outbound URL and verify every resolved IP is outside
 * cloud metadata (169.254.0.0/16, fd00:ec2::254), link-local (fe80::/10),
 * and unspecified (0.0.0.0/8, ::) ranges.
 */
export async function assertResolvedRemoteHostSafe(
  rawUrl: string,
  lookup: RemoteHostLookup = (hostname, options) => dns.promises.lookup(hostname, options),
  options: RemoteUrlValidationOptions = {},
): Promise<string> {
  const validated = validateRemoteServerUrl(rawUrl, options);
  if (!validated.ok) {
    throw new RemoteHostNotAllowedError(validated.error);
  }

  const parsed = new URL(validated.origin);
  const host = normalizeHostname(parsed.hostname);
  if (isDisallowedRemoteHost(host)) {
    throw new RemoteHostNotAllowedError(`${options.label || 'Server URL'} host is not allowed`);
  }

  // Literal IP addresses are already checked above.
  if (net.isIP(host) !== 0) {
    return validated.normalizedUrl;
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch (error) {
    throw new Error(`Failed to resolve remote server host: ${(error as Error).message || 'DNS lookup failed'}`);
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error('Failed to resolve remote server host: no DNS records returned');
  }

  for (const entry of addresses) {
    if (!entry?.address || isDisallowedRemoteHost(entry.address)) {
      throw new RemoteHostNotAllowedError('Server URL resolves to a disallowed host address');
    }
  }

  return validated.normalizedUrl;
}
