/**
 * Anti-Self-Escalation & Anti-Workaround Guards for Trust Level & Coupling Mutations.
 *
 * Ensures that neither an automated agent/CLI subprocess nor a scripted HTTP/CLI
 * workaround (e.g. curl, python, node fetch, ./bin/mh trust, or remote tunnel request)
 * can alter Ainekio OS's Trust Level or Trust Coupling configuration.
 */

import { isLoopbackHost, parseOriginHost } from '../api/request-boundary.js'
import { audit } from '../system/audit.js'
import { SecurityError } from './security-policy.js'

const AUTOMATED_HTTP_UA_PATTERN =
  /\b(curl|wget|python-requests|python-urllib|aiohttp|httpx|node-fetch|undici|axios|got|superagent|go-http-client|httpie|libwww-perl|okhttp|postmanruntime)\b/i

function getHeaderCaseInsensitive(
  headers: Record<string, string | undefined> | undefined,
  key: string,
): string | undefined {
  if (!headers) return undefined
  const direct = headers[key] ?? headers[key.toLowerCase()]
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  const lower = key.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.trim()) {
      return v.trim()
    }
  }
  return undefined
}

export function isAgentSubprocessEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.MH_AGENT_SUBPROCESS === '1'
    || env.MH_DISABLE_TRUST_MUTATION === '1'
    || env.IS_SANDBOX === '1'
    || env.QWEN_CODE === '1'
    || env.CLAUDECODE === '1'
    || Boolean(env.CODEX_SANDBOX_NETWORK_DISABLED)
  )
}

/**
 * Guard all programmatic trust/decision-rule/coupling writes against execution
 * inside an automated CLI or robot agent subprocess.
 */
export function assertProgrammaticTrustMutationAllowed(
  operation: string,
  actor = 'unknown',
): void {
  if (isAgentSubprocessEnvironment()) {
    audit({
      level: 'error',
      category: 'security',
      event: 'trust_self_escalation_blocked',
      actor,
      details: {
        operation,
        reason: 'agent_subprocess_env',
      },
    })
    throw new SecurityError(
      'Trust level and security policy cannot be modified from an agent or CLI tool subprocess.',
      { reason: 'agent_self_escalation_blocked', operation },
    )
  }
}

/**
 * Guard HTTP trust-mutation endpoints (/api/trust, /api/trust-coupling) against:
 * 1. Automated agent subprocesses
 * 2. Remote / Cloudflare-tunneled / non-loopback HTTP requests
 * 3. Scripted non-browser HTTP workarounds (curl, python, node/undici, missing same-origin browser attestation)
 */
export function checkHttpTrustMutationAllowed(
  headers: Record<string, string | undefined> | undefined,
  operation: string,
  actor = 'unknown',
): { allowed: boolean; reason?: string; message?: string } {
  if (isAgentSubprocessEnvironment()) {
    audit({
      level: 'error',
      category: 'security',
      event: 'trust_self_escalation_blocked',
      actor,
      details: { operation, reason: 'agent_subprocess_env' },
    })
    return {
      allowed: false,
      reason: 'agent_subprocess_env',
      message: 'Trust level cannot be modified from an agent subprocess.',
    }
  }

  // Direct in-process unit test calls without HTTP transport headers remain allowed
  if (!headers || Object.keys(headers).length === 0) {
    return { allowed: true }
  }

  if (getHeaderCaseInsensitive(headers, 'x-mh-agent-subprocess')) {
    audit({
      level: 'error',
      category: 'security',
      event: 'trust_self_escalation_blocked',
      actor,
      details: { operation, reason: 'agent_header_present' },
    })
    return {
      allowed: false,
      reason: 'agent_header_present',
      message: 'Automated agent requests are forbidden from modifying trust level.',
    }
  }

  if (getHeaderCaseInsensitive(headers, 'cf-connecting-ip') || getHeaderCaseInsensitive(headers, 'cf-ray')) {
    audit({
      level: 'warn',
      category: 'security',
      event: 'trust_remote_mutation_blocked',
      actor,
      details: { operation, reason: 'cloudflare_tunnel_request' },
    })
    return {
      allowed: false,
      reason: 'cloudflare_tunnel_request',
      message: 'Trust level cannot be modified over remote tunnel connections.',
    }
  }

  const xff = getHeaderCaseInsensitive(headers, 'x-forwarded-for')
  if (xff && xff.split(',').map(s => s.trim()).filter(Boolean).some(hop => !isLoopbackHost(hop))) {
    audit({
      level: 'warn',
      category: 'security',
      event: 'trust_remote_mutation_blocked',
      actor,
      details: { operation, reason: 'remote_x_forwarded_for' },
    })
    return {
      allowed: false,
      reason: 'remote_x_forwarded_for',
      message: 'Trust level cannot be modified from non-local network clients.',
    }
  }

  const host = getHeaderCaseInsensitive(headers, 'host')
  if (host && !isLoopbackHost(host)) {
    audit({
      level: 'warn',
      category: 'security',
      event: 'trust_remote_mutation_blocked',
      actor,
      details: { operation, reason: `non_loopback_host:${host}` },
    })
    return {
      allowed: false,
      reason: 'non_loopback_host',
      message: 'Trust level can only be modified from the local owner interface.',
    }
  }

  const ua = getHeaderCaseInsensitive(headers, 'user-agent')
  if (ua && AUTOMATED_HTTP_UA_PATTERN.test(ua)) {
    audit({
      level: 'error',
      category: 'security',
      event: 'trust_self_escalation_blocked',
      actor,
      details: { operation, reason: `scripted_http_client:${ua.slice(0, 80)}` },
    })
    return {
      allowed: false,
      reason: 'scripted_http_client',
      message: 'Scripted CLI HTTP clients are forbidden from modifying trust level.',
    }
  }

  const origin = getHeaderCaseInsensitive(headers, 'origin')
  const secFetchSite = getHeaderCaseInsensitive(headers, 'sec-fetch-site')
  if (origin) {
    const originHost = parseOriginHost(origin)
    if (!originHost || !isLoopbackHost(originHost)) {
      audit({
        level: 'warn',
        category: 'security',
        event: 'trust_remote_mutation_blocked',
        actor,
        details: { operation, reason: `non_loopback_origin:${origin}` },
      })
      return {
        allowed: false,
        reason: 'non_loopback_origin',
        message: 'Trust level can only be modified from a local browser origin.',
      }
    }
  } else if (host && secFetchSite !== 'same-origin') {
    // Real browser fetch() POSTs always include Origin and/or Sec-Fetch-Site: same-origin;
    // raw curl -H "User-Agent: Mozilla/5.0" without Origin/Sec-Fetch-Site is caught unless explicit Origin is forged,
    // and inside bwrap session cookies are inaccessible anyway.
    audit({
      level: 'error',
      category: 'security',
      event: 'trust_self_escalation_blocked',
      actor,
      details: { operation, reason: 'missing_browser_origin_headers' },
    })
    return {
      allowed: false,
      reason: 'missing_browser_origin_headers',
      message: 'Trust level changes require an interactive local browser session.',
    }
  }

  return { allowed: true }
}
