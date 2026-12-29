import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireLock } from '../locks.js';
import { systemPaths } from '../paths.js';

export const DEFAULT_LOCAL_BRIDGE_ADAPTER_URL = 'ws://127.0.0.1:8790/environment';
export const DEFAULT_BRIDGE_MDNS_SERVICE = '_ainekio._tcp';

const BRIDGE_CONFIG_LOCK = 'bridge-connection-config';
const BRIDGE_CONFIG_LOCK_WAIT_MS = 2_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export interface BridgeHostOverrides {
  adapterUrl?: string;
  mdnsDiscovery?: boolean;
  additionalEndpoints?: string[];
}

export interface ResolvedBridgeConnectionSettings {
  adapterUrl: string;
  mdnsDiscovery: boolean;
  mdnsService: string;
  additionalEndpoints: string[];
}

function unbracketHost(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  if (net.isIP(host) !== 4) return null;
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map(part => (/^\d+$/.test(part) ? Number(part) : NaN));
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums as [number, number, number, number];
}

export function isLoopbackBridgeHost(hostname: string): boolean {
  const host = unbracketHost(hostname);
  if (host === 'localhost' || host === '::1') return true;
  const octets = parseIpv4Octets(host);
  return octets !== null && octets[0] === 127;
}

function isMdnsLocalHostname(host: string): boolean {
  const normalized = host.endsWith('.') ? host.slice(0, -1) : host;
  if (!normalized || net.isIP(normalized) !== 0) return false;
  const labels = normalized.split('.');
  if (labels.length < 2) return false;
  if (labels.at(-1) !== 'local') return false;
  return labels.every(label => DNS_LABEL_PATTERN.test(label));
}

function isPrivateIpv6Ula(host: string): boolean {
  if (net.isIP(host) !== 6) return false;
  if (host.includes('.')) return false; // Exclude IPv4-mapped IPv6 literals from ULA check
  const firstSegment = host.split(':', 1)[0];
  if (!firstSegment) return false;
  const word = Number.parseInt(firstSegment, 16);
  return Number.isInteger(word) && (word & 0xfe00) === 0xfc00;
}

/**
 * Allows ws:// on loopback, RFC1918 private IPv4 (10/8, 172.16/12, 192.168/16),
 * RFC6598 CGNAT IPv4 (100.64/10), IPv6 loopback/ULA (::1, fc00::/7), and .local mDNS hosts.
 * Public routable IPs and DNS names require wss://.
 */
export function isPrivateOrMdnsBridgeHost(hostname: string): boolean {
  const host = unbracketHost(hostname);
  if (!host) return false;
  if (isLoopbackBridgeHost(host)) return true;
  const octets = parseIpv4Octets(host);
  if (octets) {
    const [a, b] = octets;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (isPrivateIpv6Ula(host)) return true;
  return isMdnsLocalHostname(host);
}

export function validateBridgeUrl(
  raw: string,
  protocols: readonly [string, string],
  label: string,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid ${protocols[0]}// or ${protocols[1]}// URL`);
  }
  if (!protocols.includes(parsed.protocol)) {
    throw new Error(`${label} must use ${protocols[0]}// or ${protocols[1]}//`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not embed credentials`);
  }
  if (parsed.protocol === protocols[0]) {
    if (protocols[0] === 'ws:') {
      if (!isPrivateOrMdnsBridgeHost(parsed.hostname)) {
        throw new Error(`${label} must use ${protocols[1]}// for non-loopback public hosts`);
      }
    } else if (!isLoopbackBridgeHost(parsed.hostname)) {
      throw new Error(`${label} must use ${protocols[1]}// for non-loopback hosts`);
    }
  }
  return parsed;
}

export function parseAdditionalBridgeEndpoints(
  raw: unknown,
  primaryAdapterUrl?: string,
): string[] {
  let items: string[] = [];
  if (Array.isArray(raw)) {
    items = raw.map(entry => String(entry ?? '').trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    items = raw
      .split(/[\r\n,]+/)
      .map(entry => entry.trim())
      .filter(Boolean);
  } else if (raw !== undefined && raw !== null) {
    throw new Error('Additional endpoints must be a list of ws:// or wss:// URLs');
  }
  const normalizedPrimary = primaryAdapterUrl
    ? validateBridgeUrl(primaryAdapterUrl, ['ws:', 'wss:'], 'Environment adapter URL').toString()
    : undefined;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const validated = validateBridgeUrl(item, ['ws:', 'wss:'], 'Additional adapter URL').toString();
    if (validated === normalizedPrimary || seen.has(validated)) continue;
    seen.add(validated);
    result.push(validated);
  }
  return result;
}

export function bridgeHostOverridesPath(rootDir = systemPaths.root): string {
  return path.join(rootDir, 'etc', 'environment-bridge.json');
}

function withBridgeConfigLock<T>(operation: () => T): T {
  const deadline = Date.now() + BRIDGE_CONFIG_LOCK_WAIT_MS;
  while (true) {
    try {
      const lock = acquireLock(BRIDGE_CONFIG_LOCK, { exitOnSignal: false });
      try {
        return operation();
      } finally {
        lock.release();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && Date.now() < deadline) {
        Atomics.wait(SLEEP_BUFFER, 0, 0, 15);
        continue;
      }
      throw error;
    }
  }
}

export function readBridgeHostOverrides(rootDir = systemPaths.root): BridgeHostOverrides {
  const filePath = bridgeHostOverridesPath(rootDir);
  if (!fs.existsSync(filePath)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  const overrides: BridgeHostOverrides = {};
  if (typeof record.adapterUrl === 'string' && record.adapterUrl.trim()) {
    overrides.adapterUrl = record.adapterUrl.trim();
  }
  if (typeof record.mdnsDiscovery === 'boolean') {
    overrides.mdnsDiscovery = record.mdnsDiscovery;
  }
  if (Array.isArray(record.additionalEndpoints) || typeof record.additionalEndpoints === 'string') {
    overrides.additionalEndpoints = Array.isArray(record.additionalEndpoints)
      ? record.additionalEndpoints.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim())
      : record.additionalEndpoints.split(/[\r\n,]+/).map(v => v.trim()).filter(Boolean);
  }
  return overrides;
}

export function writeBridgeHostOverrides(
  updates: Partial<BridgeHostOverrides>,
  rootDir = systemPaths.root,
): BridgeHostOverrides {
  return withBridgeConfigLock(() => {
    const current = readBridgeHostOverrides(rootDir);
    const next: BridgeHostOverrides = { ...current };
    if ('adapterUrl' in updates) {
      const text = typeof updates.adapterUrl === 'string' ? updates.adapterUrl.trim() : '';
      if (!text) {
        delete next.adapterUrl;
      } else {
        next.adapterUrl = validateBridgeUrl(text, ['ws:', 'wss:'], 'Environment adapter URL').toString();
      }
    }
    if ('mdnsDiscovery' in updates && updates.mdnsDiscovery !== undefined) {
      next.mdnsDiscovery = Boolean(updates.mdnsDiscovery);
    }
    if ('additionalEndpoints' in updates) {
      next.additionalEndpoints = parseAdditionalBridgeEndpoints(
        updates.additionalEndpoints ?? [],
        next.adapterUrl,
      );
    } else if (next.additionalEndpoints && next.adapterUrl) {
      next.additionalEndpoints = next.additionalEndpoints.filter(url => url !== next.adapterUrl);
    }

    const filePath = bridgeHostOverridesPath(rootDir);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tempPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tempPath, filePath);
    } finally {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {}
    }
    return next;
  });
}

export function resolveBridgeConnectionSettings(
  serviceEntry: Record<string, unknown> = {},
  rootDir = systemPaths.root,
): ResolvedBridgeConnectionSettings {
  const overrides = readBridgeHostOverrides(rootDir);
  const serviceAdapterUrl = typeof serviceEntry.adapterUrl === 'string' ? serviceEntry.adapterUrl.trim() : '';
  const rawAdapterUrl = overrides.adapterUrl || serviceAdapterUrl || DEFAULT_LOCAL_BRIDGE_ADAPTER_URL;
  const adapterUrl = validateBridgeUrl(rawAdapterUrl, ['ws:', 'wss:'], 'Environment adapter URL').toString();

  const mdnsDiscovery = typeof overrides.mdnsDiscovery === 'boolean'
    ? overrides.mdnsDiscovery
    : (typeof serviceEntry.mdnsDiscovery === 'boolean' ? serviceEntry.mdnsDiscovery : true);

  const rawMdnsService = typeof serviceEntry.mdnsService === 'string' && serviceEntry.mdnsService.trim()
    ? serviceEntry.mdnsService.trim()
    : DEFAULT_BRIDGE_MDNS_SERVICE;
  if (!/^_[a-z0-9-]+\._(?:tcp|udp)$/i.test(rawMdnsService)) {
    throw new Error('Environment Bridge mDNS service type is invalid');
  }

  const rawAdditional = overrides.additionalEndpoints ?? serviceEntry.additionalEndpoints ?? [];
  const additionalEndpoints = parseAdditionalBridgeEndpoints(rawAdditional, adapterUrl);

  return {
    adapterUrl,
    mdnsDiscovery,
    mdnsService: rawMdnsService,
    additionalEndpoints,
  };
}
