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

export function parseOriginHost(origin: string | undefined | null): string | undefined {
  if (!origin) return undefined;
  try {
    return new URL(origin).host;
  } catch {
    return undefined;
  }
}

export function configuredAllowedHosts(): Set<string> {
  return new Set((process.env.MH_ALLOWED_HOSTS || '')
    .split(',')
    .map(host => stripHostPort(host))
    .filter(Boolean));
}

export function configuredAllowedOrigins(): Set<string> {
  return new Set((process.env.MH_ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean));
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
  method: string,
  mode: ExposureMode = getExposureMode(),
): boolean {
  if (!origin) return true;

  const normalizedOrigin = origin.trim().replace(/\/+$/, '');
  const normalizedHost = (host || '').trim().toLowerCase();

  if (normalizedOrigin === 'null') {
    return mode === 'local'
      && (!normalizedHost || isLoopbackHost(normalizedHost))
      && !isMutatingMethod(method);
  }

  const originHost = parseOriginHost(normalizedOrigin)?.toLowerCase();
  if (!originHost) return false;

  if (normalizedHost && originHost === normalizedHost) {
    return isHostAllowed(normalizedHost, mode);
  }

  if (mode === 'local') {
    return isLoopbackHost(originHost) && (!normalizedHost || isLoopbackHost(normalizedHost));
  }

  return configuredAllowedOrigins().has(normalizedOrigin);
}
