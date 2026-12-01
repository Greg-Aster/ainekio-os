const TUNNEL_EXPOSURE_SOURCE = 'cloudflare-tunnel'
const TUNNEL_ADDED_HOSTS_ENV = 'MH_TUNNEL_ADDED_HOSTS'
const TUNNEL_ADDED_ORIGINS_ENV = 'MH_TUNNEL_ADDED_ORIGINS'

export interface TunnelExposureState {
  mode: 'local' | 'shared'
  source: string | null
  hostname: string | null
  origin: string | null
}

const tunnelAddedHosts = new Set<string>()
const tunnelAddedOrigins = new Set<string>()

function parseCsvValues(current: string | undefined): string[] {
  return (current || '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
}

function isValidTunnelHostname(hostname: string): boolean {
  if (!hostname) return false
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.length > 2
  }
  return hostname
    .split('.')
    .every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

export function parseTunnelEndpoint(hostname: string): { hostname: string; origin: string } {
  const raw = hostname.trim()
  if (!raw) throw new Error('Cloudflare tunnel hostname is required for shared exposure')
  if (/[\s\x00-\x1f\x7f]/.test(raw)) {
    throw new Error(`Invalid Cloudflare tunnel hostname: ${hostname}`)
  }

  let url: URL
  try {
    url = new URL(raw.includes('://') ? raw : `https://${raw}`)
  } catch {
    throw new Error(`Invalid Cloudflare tunnel hostname: ${hostname}`)
  }

  if (
    url.protocol !== 'https:'
    || !isValidTunnelHostname(url.hostname)
    || url.username
    || url.password
    || url.pathname !== '/'
    || url.search
    || url.hash
  ) {
    throw new Error(`Invalid Cloudflare tunnel hostname: ${hostname}`)
  }

  return {
    hostname: url.host,
    origin: url.origin,
  }
}

function removeCsvValues(envKey: 'MH_ALLOWED_HOSTS' | 'MH_ALLOWED_ORIGINS', toRemove: Set<string>): void {
  if (toRemove.size === 0) return
  const current = parseCsvValues(process.env[envKey])
  if (current.length === 0) return

  const remaining = current.filter(entry => !toRemove.has(entry))
  if (remaining.length > 0) {
    process.env[envKey] = remaining.join(',')
  } else {
    delete process.env[envKey]
  }
}

/**
 * Admit requests from the configured Cloudflare hostname without widening the
 * listener itself. Runtime request guards read these values for every request.
 */
export function activateTunnelExposure(hostname: string): TunnelExposureState {
  const endpoint = parseTunnelEndpoint(hostname)
  const externallyShared = process.env.MH_EXPOSURE_MODE === 'shared'
    && process.env.MH_EXPOSURE_SOURCE !== TUNNEL_EXPOSURE_SOURCE

  if (process.env.MH_EXPOSURE_MODE !== 'shared') {
    process.env.MH_EXPOSURE_MODE = 'shared'
    process.env.MH_EXPOSURE_SOURCE = TUNNEL_EXPOSURE_SOURCE
  }

  process.env.HOST ||= '127.0.0.1'

  // In explicit unrestricted shared LAN mode (MH_EXPOSURE_MODE=shared without
  // MH_ALLOWED_HOSTS), restricting MH_ALLOWED_HOSTS to only the tunnel host
  // would break LAN clients.
  const currentHosts = parseCsvValues(process.env.MH_ALLOWED_HOSTS)
  if (!externallyShared || currentHosts.length > 0) {
    if (!currentHosts.includes(endpoint.hostname)) {
      currentHosts.push(endpoint.hostname)
      process.env.MH_ALLOWED_HOSTS = currentHosts.join(',')
      tunnelAddedHosts.add(endpoint.hostname)
    }
  }

  const currentOrigins = parseCsvValues(process.env.MH_ALLOWED_ORIGINS)
  if (!externallyShared || currentOrigins.length > 0) {
    if (!currentOrigins.includes(endpoint.origin)) {
      currentOrigins.push(endpoint.origin)
      process.env.MH_ALLOWED_ORIGINS = currentOrigins.join(',')
      tunnelAddedOrigins.add(endpoint.origin)
    }
  }

  return getTunnelExposureState(endpoint)
}

/**
 * Return to local request handling only when Cloudflare was the component that
 * enabled sharing. An explicitly shared LAN/server launch remains shared.
 */
export function deactivateTunnelExposure(): TunnelExposureState {
  const hostsToRemove = new Set(tunnelAddedHosts)
  for (const host of parseCsvValues(process.env[TUNNEL_ADDED_HOSTS_ENV])) {
    hostsToRemove.add(host)
  }
  removeCsvValues('MH_ALLOWED_HOSTS', hostsToRemove)
  tunnelAddedHosts.clear()
  delete process.env[TUNNEL_ADDED_HOSTS_ENV]

  const originsToRemove = new Set(tunnelAddedOrigins)
  for (const origin of parseCsvValues(process.env[TUNNEL_ADDED_ORIGINS_ENV])) {
    originsToRemove.add(origin)
  }
  removeCsvValues('MH_ALLOWED_ORIGINS', originsToRemove)
  tunnelAddedOrigins.clear()
  delete process.env[TUNNEL_ADDED_ORIGINS_ENV]

  if (process.env.MH_EXPOSURE_SOURCE === TUNNEL_EXPOSURE_SOURCE) {
    process.env.MH_EXPOSURE_MODE = 'local'
    delete process.env.MH_EXPOSURE_SOURCE
  }

  return getTunnelExposureState()
}

export function getTunnelExposureState(
  endpoint?: { hostname: string; origin: string },
): TunnelExposureState {
  return {
    mode: process.env.MH_EXPOSURE_MODE === 'shared' ? 'shared' : 'local',
    source: process.env.MH_EXPOSURE_SOURCE || null,
    hostname: endpoint?.hostname || null,
    origin: endpoint?.origin || null,
  }
}
