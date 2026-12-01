/**
 * Canonical HTTP request boundary policy shared by Site middleware and Core API router.
 *
 * Enforces MH_EXPOSURE_MODE ('local' | 'shared'), MH_ALLOWED_HOSTS, and MH_ALLOWED_ORIGINS
 * consistently across preflight CORS, read requests, and mutating API routes.
 */

export type ExposureMode = 'local' | 'shared';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function isMutatingMethod(method: string): boolean {
  return MUTATING_METHODS.has(method.toUpperCase());
}

export function getExposureMode(): ExposureMode {
  return process.env.MH_EXPOSURE_MODE === 'shared' ? 'shared' : 'local';
}

export function stripHostPort(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (normalized.startsWith('[')) {
    const end = normalized.indexOf(']');
    return end >= 0 ? normalized.slice(1, end) : normalized.slice(1);
  }
  return normalized.split(':')[0];
}

export function isLoopbackHost(host: string | undefined | null): boolean {
  if (!host) return false;
  const hostname = stripHostPort(host);
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function parseValidOrigin(origin: string | undefined | null): URL | undefined {
  if (!origin) return undefined;
  const trimmed = origin.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === 'null') return undefined;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !parsed.hostname
    || parsed.username
    || parsed.password
    || parsed.pathname !== '/'
    || parsed.search
    || parsed.hash
  ) {
    return undefined;
  }

  return parsed;
}

export function parseOriginHost(origin: string | undefined | null): string | undefined {
  return parseValidOrigin(origin)?.host;
}

export function configuredAllowedHosts(): Set<string> {
  return new Set((process.env.MH_ALLOWED_HOSTS || '')
    .split(',')
    .map(host => stripHostPort(host))
    .filter(Boolean));
}

export function configuredAllowedOrigins(): Set<string> {
  const allowed = new Set<string>();
  for (const entry of (process.env.MH_ALLOWED_ORIGINS || '').split(',')) {
    const parsed = parseValidOrigin(entry);
    if (parsed) allowed.add(parsed.origin);
  }
  return allowed;
}

export function isHostAllowed(host: string | undefined | null, mode: ExposureMode = getExposureMode()): boolean {
  if (!host) return true;
  if (isLoopbackHost(host)) return true;
  if (mode === 'local') return false;

  const allowed = configuredAllowedHosts();
  if (allowed.size === 0) return true;
  return allowed.has(stripHostPort(host));
}

export function isOriginAllowed(
  origin: string | undefined | null,
  host: string | undefined | null,
  _method: string,
  mode: ExposureMode = getExposureMode(),
): boolean {
  if (!origin) return true;

  const parsedOrigin = parseValidOrigin(origin);
  if (!parsedOrigin) return false;

  const canonicalOrigin = parsedOrigin.origin;
  const originHost = parsedOrigin.host.toLowerCase();
  const normalizedHost = (host || '').trim().toLowerCase();

  if (mode === 'local') {
    return isLoopbackHost(originHost) && (!normalizedHost || isLoopbackHost(normalizedHost));
  }

  if (normalizedHost && !isHostAllowed(normalizedHost, mode)) {
    return false;
  }

  if (isLoopbackHost(originHost) && (!normalizedHost || isLoopbackHost(normalizedHost))) {
    return true;
  }

  const allowedOrigins = configuredAllowedOrigins();
  if (allowedOrigins.size > 0) {
    return allowedOrigins.has(canonicalOrigin);
  }

  if (process.env.MH_EXPOSURE_SOURCE === 'cloudflare-tunnel' && parsedOrigin.protocol !== 'https:') {
    return false;
  }

  if (normalizedHost && originHost === normalizedHost) {
    return isHostAllowed(normalizedHost, mode);
  }

  return false;
}
