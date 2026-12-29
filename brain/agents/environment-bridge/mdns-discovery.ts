import { execFile } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import {
  isLoopbackBridgeHost,
  validateBridgeUrl,
} from '@metahuman/core/environment-interface';

const DEFAULT_AVAHI_TIMEOUT_MS = 2_500;

export type ExecAvahiFn = (
  serviceType: string,
  signal?: AbortSignal,
) => Promise<string>;

function defaultExecAvahi(serviceType: string, signal?: AbortSignal): Promise<string> {
  return new Promise(resolve => {
    const child = execFile(
      'avahi-browse',
      ['-rtkp', serviceType],
      { timeout: DEFAULT_AVAHI_TIMEOUT_MS, maxBuffer: 256 * 1024, signal },
      (error, stdout) => {
        if (error && !stdout) {
          resolve('');
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : '');
      },
    );
    child.on('error', () => resolve(''));
  });
}

function localInterfaceAddresses(): Set<string> {
  const ips = new Set<string>(['127.0.0.1', '::1', 'localhost']);
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry?.address) {
        ips.add(entry.address.toLowerCase().split('%', 1)[0]);
      }
    }
  }
  return ips;
}

function parseTxtFlags(tokens: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (const raw of tokens) {
    const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    for (const part of unquoted.split('" "')) {
      const eq = part.indexOf('=');
      if (eq > 0) {
        flags.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
      }
    }
  }
  return flags;
}

/**
 * Parses `avahi-browse -rtkp <serviceType>` output into candidate `/environment`
 * WebSocket URLs, excluding addresses belonging to this host when local loopback
 * already watches the same port.
 */
export function parseAvahiBrowseOutput(
  stdout: string,
  options: {
    primaryAdapterUrl?: string;
    ownAddresses?: ReadonlySet<string>;
  } = {},
): string[] {
  let primaryLoopbackPort: number | undefined;
  let primaryUrlString: string | undefined;
  if (options.primaryAdapterUrl) {
    try {
      const parsedPrimary = new URL(options.primaryAdapterUrl);
      primaryUrlString = parsedPrimary.toString();
      if (isLoopbackBridgeHost(parsedPrimary.hostname)) {
        primaryLoopbackPort = Number(parsedPrimary.port || (parsedPrimary.protocol === 'wss:' ? 443 : 80));
      }
    } catch {}
  }
  const ownIps = options.ownAddresses ?? localInterfaceAddresses();
  const discovered: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('=;')) continue;
    const fields = line.split(';');
    if (fields.length < 9) continue;
    const rawAddress = fields[7]?.trim() ?? '';
    const rawPort = fields[8]?.trim() ?? '';
    if (!rawAddress || rawAddress.includes('%')) continue;
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;

    const normalizedAddress = rawAddress.toLowerCase();
    if (primaryLoopbackPort === port && ownIps.has(normalizedAddress)) {
      continue;
    }

    const ipKind = net.isIP(rawAddress);
    let hostLiteral: string;
    if (ipKind === 4) {
      hostLiteral = rawAddress;
    } else if (ipKind === 6) {
      hostLiteral = `[${rawAddress}]`;
    } else {
      continue;
    }

    const txt = parseTxtFlags(fields.slice(9));
    const scheme = txt.get('tls') === '1' ? 'wss' : 'ws';
    const candidate = `${scheme}://${hostLiteral}:${port}/environment`;
    let normalized: string;
    try {
      normalized = validateBridgeUrl(candidate, ['ws:', 'wss:'], 'Discovered mDNS adapter URL').toString();
    } catch {
      continue;
    }
    if (normalized === primaryUrlString || seen.has(normalized)) continue;
    seen.add(normalized);
    discovered.push(normalized);
  }

  return discovered;
}

export async function discoverMdnsBridgeEndpoints(options: {
  serviceType: string;
  primaryAdapterUrl?: string;
  signal?: AbortSignal;
  execAvahi?: ExecAvahiFn;
  ownAddresses?: ReadonlySet<string>;
}): Promise<string[]> {
  if (options.signal?.aborted) return [];
  const runner = options.execAvahi ?? defaultExecAvahi;
  const stdout = await runner(options.serviceType, options.signal);
  if (!stdout || options.signal?.aborted) return [];
  return parseAvahiBrowseOutput(stdout, {
    primaryAdapterUrl: options.primaryAdapterUrl,
    ownAddresses: options.ownAddresses,
  });
}
