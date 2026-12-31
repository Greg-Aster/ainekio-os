/**
 * Authoritative Trust Level & Online Exposure Safety Policy for Terminal CLI execution.
 *
 * Binds Ainekio OS's 5-tier TrustLevel ('observe' | 'suggest' | 'supervised_auto' |
 * 'bounded_auto' | 'adaptive_auto') and live online/tunnel exposure state directly
 * to concrete, kernel-backed CLI permission controls across Qwen Code, Codex,
 * Claude Code, and Gemini.
 *
 * Security invariants:
 * 1. Fail closed to 'observe' / 'read-only' whenever encrypted storage is locked,
 *    decision-rules.json is corrupt, or cognitive mode is 'emulation'.
 * 2. Never write configuration files on read.
 * 3. When Ainekio OS is exposed online (MH_EXPOSURE_MODE === 'shared', active
 *    Cloudflare tunnel, or MH_ONLINE_EXPOSURE_SHIELD=1), clamp autonomous/delegated
 *    CLI calls ('tool' / 'execute') strictly to 'read-only', and clamp local owner
 *    interactive sessions ('chat') to at most 'workspace-bounded' (no unsandboxed
 *    host 'full' / YOLO shell or outbound command network).
 */

import { getExposureMode, isLoopbackHost, parseOriginHost } from '../api/request-boundary.js'
import type { UnifiedRequest } from '../api/types.js'
import type { TrustLevel } from '../tools/skills.js'
import { storageClient } from '../storage/storage-client.js'
import { listUsers } from '../auth/users.js'
import type {
  TerminalAccess,
  TerminalPolicyTier,
  TerminalTrustStatus,
} from './types.js'

export interface OnlineExposureDetection {
  exposed: boolean
  source: string | null
}

export interface ProfileTrustResolution {
  configured: boolean
  trustLevel: TrustLevel
  yoloMode: boolean
  failClosedReason?: string
}

export interface ResolvedTerminalTrustPolicy {
  configured: boolean
  trustLevel: TrustLevel
  yoloMode: boolean
  policyTier?: TerminalPolicyTier
  onlineExposed: boolean
  exposureSource: string | null
  clamped: boolean
  clampedReason?: string
  status?: TerminalTrustStatus
}

const VALID_TRUST_LEVELS = new Set<TrustLevel>([
  'observe',
  'suggest',
  'supervised_auto',
  'bounded_auto',
  'adaptive_auto',
])

function isTruthyShieldEnv(value: string | undefined): boolean {
  if (!value) return false
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on'
}

/**
 * Detect whether Ainekio OS is currently placed in shared/public online exposure
 * mode (`MH_EXPOSURE_MODE=shared` or `MH_ONLINE_EXPOSURE_SHIELD=1`).
 *
 * Note: An authenticated owner's background Cloudflare tunnel (`cloudflared`) for
 * private Body Control / physical robot transport does NOT clamp the owner's
 * configured Trust Level or YOLO mode; only explicit shared/public exposure mode
 * clamps Terminal/Big Brother permissions below the profile's Trust Level.
 */
export function detectTerminalOnlineExposure(): OnlineExposureDetection {
  if (isTruthyShieldEnv(process.env.MH_ONLINE_EXPOSURE_SHIELD)) {
    return {
      exposed: true,
      source: process.env.MH_EXPOSURE_SOURCE || 'online-exposure-shield',
    }
  }

  if (getExposureMode() === 'shared') {
    return {
      exposed: true,
      source: process.env.MH_EXPOSURE_SOURCE || 'shared-exposure',
    }
  }

  return { exposed: false, source: null }
}

function getHeader(headers: Record<string, string | undefined> | undefined, key: string): string | undefined {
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

/**
 * Detect whether an incoming HTTP API request arrived over a remote / proxied /
 * Cloudflare-tunneled connection rather than direct local loopback.
 */
export function isRemoteTerminalHttpRequest(
  req: Pick<UnifiedRequest, 'headers'>,
): { remote: boolean; reason?: string } {
  const headers = req.headers
  if (!headers) return { remote: false }

  if (getHeader(headers, 'cf-connecting-ip') || getHeader(headers, 'cf-ray')) {
    return { remote: true, reason: 'cloudflare-proxy-header' }
  }

  const xff = getHeader(headers, 'x-forwarded-for')
  if (xff) {
    const hops = xff.split(',').map(part => part.trim()).filter(Boolean)
    if (hops.some(hop => !isLoopbackHost(hop))) {
      return { remote: true, reason: 'x-forwarded-for-remote' }
    }
  }

  const host = getHeader(headers, 'host')
  if (host && !isLoopbackHost(host)) {
    return { remote: true, reason: `non-loopback-host:${host}` }
  }

  const origin = getHeader(headers, 'origin')
  if (origin) {
    const originHost = parseOriginHost(origin)
    if (!originHost || !isLoopbackHost(originHost)) {
      return { remote: true, reason: `non-loopback-origin:${origin}` }
    }
  }

  return { remote: false }
}

function readActiveCognitiveModeNonMutating(username: string): string | null {
  try {
    const read = storageClient.readSync({
      username,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'cognitive-mode.json',
      encoding: 'utf8',
    })
    if (!read.success) return null
    const raw = typeof read.data === 'string' ? read.data : read.data?.toString('utf8')
    if (!raw) return null
    const parsed = JSON.parse(raw) as { currentMode?: unknown }
    return typeof parsed?.currentMode === 'string' ? parsed.currentMode : null
  } catch {
    return null
  }
}

/**
 * Read the user's persisted TrustLevel without writing files on read.
 * Fails closed to 'observe' on locked profiles, corrupt JSON, invalid trust values,
 * or 'emulation' cognitive mode.
 */
export function resolveProfileTrustState(username?: string): ProfileTrustResolution {
  const trimmed = typeof username === 'string' ? username.trim() : ''
  let hasRegisteredUsers = false
  try {
    hasRegisteredUsers = listUsers().length > 0
  } catch {
    return { configured: true, trustLevel: 'observe', yoloMode: false, failClosedReason: 'user_registry_unreadable' }
  }

  if (!trimmed || trimmed === 'anonymous' || trimmed === 'guest') {
    return hasRegisteredUsers
      ? { configured: true, trustLevel: 'observe', yoloMode: false, failClosedReason: 'missing_authenticated_owner' }
      : { configured: false, trustLevel: 'observe', yoloMode: false }
  }

  const read = storageClient.readSync({
    username: trimmed,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'decision-rules.json',
    encoding: 'utf8',
  })

  if (!read.success) {
    if (read.error?.startsWith('File not found:')) {
      if (hasRegisteredUsers) {
        return { configured: true, trustLevel: 'observe', yoloMode: false, failClosedReason: 'missing_decision_rules' }
      }
      return { configured: false, trustLevel: 'observe', yoloMode: false }
    }
    return { configured: true, trustLevel: 'observe', yoloMode: false, failClosedReason: 'profile_locked_or_unreadable' }
  }

  const raw = typeof read.data === 'string' ? read.data : read.data?.toString('utf8')
  if (!raw) {
    return { configured: true, trustLevel: 'observe', yoloMode: false, failClosedReason: 'empty_decision_rules' }
  }

  let parsed: { trustLevel?: unknown; yoloMode?: unknown }
  try {
    parsed = JSON.parse(raw) as { trustLevel?: unknown; yoloMode?: unknown }
  } catch {
    return { configured: true, trustLevel: 'observe', yoloMode: false, failClosedReason: 'corrupt_decision_rules' }
  }

  const candidate = parsed?.trustLevel
  if (typeof candidate !== 'string' || !VALID_TRUST_LEVELS.has(candidate as TrustLevel)) {
    return { configured: true, trustLevel: 'observe', yoloMode: false, failClosedReason: 'invalid_trust_level' }
  }

  if (readActiveCognitiveModeNonMutating(trimmed) === 'emulation') {
    return { configured: true, trustLevel: 'observe', yoloMode: false, failClosedReason: 'emulation_mode_lock' }
  }

  const trustLevel = candidate as TrustLevel
  const yoloMode = trustLevel === 'adaptive_auto' && parsed?.yoloMode === true

  return {
    configured: true,
    trustLevel,
    yoloMode,
  }
}

export function mapTrustLevelToPolicyTier(trustLevel: TrustLevel, yoloMode = false): TerminalPolicyTier {
  switch (trustLevel) {
    case 'observe':
    case 'suggest':
      return 'read-only'
    case 'supervised_auto':
      return 'edit-only'
    case 'bounded_auto':
      return 'workspace-bounded'
    case 'adaptive_auto':
      return yoloMode ? 'full' : 'workspace-bounded'
    default:
      return 'read-only'
  }
}

export function describePolicyTier(tier: TerminalPolicyTier): string {
  switch (tier) {
    case 'read-only':
      return 'read-only (repo-only, secrets hidden)'
    case 'edit-only':
      return 'edit-only (repo file edits, shell off, secrets hidden)'
    case 'workspace-bounded':
      return 'repo-bounded (repo R/W + shell, outside & secrets blocked)'
    case 'full':
      return 'full computer access (YOLO)'
  }
}

function tierRank(tier: TerminalPolicyTier): number {
  switch (tier) {
    case 'read-only': return 0
    case 'edit-only': return 1
    case 'workspace-bounded': return 2
    case 'full': return 3
  }
}

function clampTier(current: TerminalPolicyTier, maxAllowed: TerminalPolicyTier): TerminalPolicyTier {
  return tierRank(current) > tierRank(maxAllowed) ? maxAllowed : current
}

export function resolveTerminalTrustPolicy(input: {
  username?: string
  requestedAccess?: TerminalAccess
  isCodeReview?: boolean
  source?: Record<string, unknown>
}): ResolvedTerminalTrustPolicy {
  const exposure = detectTerminalOnlineExposure()
  const profile = resolveProfileTrustState(input.username)
  const externalSource = input.source?.origin === 'external' || input.source?.untrusted === true

  if (!profile.configured && !exposure.exposed && !input.isCodeReview && !externalSource && input.requestedAccess !== 'read-only') {
    return {
      configured: false,
      trustLevel: profile.trustLevel,
      yoloMode: false,
      policyTier: undefined,
      onlineExposed: false,
      exposureSource: null,
      clamped: false,
    }
  }

  const baseTier: TerminalPolicyTier = input.isCodeReview
    ? (profile.trustLevel === 'adaptive_auto' ? 'full' : 'read-only')
    : mapTrustLevelToPolicyTier(profile.trustLevel, profile.yoloMode)

  let effectiveTier = baseTier
  let clamped = false
  let clampedReason: string | undefined = profile.failClosedReason

  if (input.requestedAccess === 'read-only' && (!profile.configured || input.isCodeReview)) {
    effectiveTier = 'read-only'
  }

  if (externalSource) {
    const next = clampTier(effectiveTier, 'read-only')
    if (next !== effectiveTier) {
      effectiveTier = next
      clamped = true
    }
    clampedReason ||= 'untrusted_external_source'
  }

  if (exposure.exposed) {
    const next = clampTier(effectiveTier, 'read-only')
    if (next !== effectiveTier) {
      effectiveTier = next
      clamped = true
    }
    clampedReason = `online_exposure:${exposure.source || 'shared'}`
  }

  if (profile.failClosedReason) {
    clamped = true
  }

  const trustLabel = profile.yoloMode ? 'YOLO' : profile.trustLevel
  const summary = exposure.exposed
    ? `ONLINE SHIELD (${exposure.source || 'shared'}) · Trust ${trustLabel} → ${describePolicyTier(effectiveTier)}`
    : profile.failClosedReason
      ? `FAIL-CLOSED (${profile.failClosedReason}) → ${describePolicyTier(effectiveTier)}`
      : `Trust: ${trustLabel} → ${describePolicyTier(effectiveTier)}`

  const status: TerminalTrustStatus = {
    trustLevel: profile.trustLevel,
    yoloMode: profile.yoloMode,
    effectiveTier,
    onlineExposed: exposure.exposed,
    exposureSource: exposure.source,
    ...(clampedReason ? { clampedReason } : {}),
    summary,
  }

  return {
    configured: true,
    trustLevel: profile.trustLevel,
    yoloMode: profile.yoloMode,
    policyTier: effectiveTier,
    onlineExposed: exposure.exposed,
    exposureSource: exposure.source,
    clamped,
    ...(clampedReason ? { clampedReason } : {}),
    status,
  }
}
