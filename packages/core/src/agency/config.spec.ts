import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { ROOT } from '../storage/path-builder.js'
import { withUserContext } from '../storage/context.js'
import { storageClient } from '../storage/storage-client.js'
import {
  assertAgencyOwner,
  canAutoApprove,
  DEFAULT_AGENCY_CONFIG,
  loadConfig,
  resolveAutoApprovalTrustRequirement,
  validateConfig,
} from './config.js'
import { createDesireFromCandidate } from './desire-strength.js'

test('Agency config leaves scheduling to Trigger Manager and validates execution policy', () => {
  const tracked = JSON.parse(fs.readFileSync(`${ROOT}/etc/agency.json`, 'utf8'))
  assert.equal('scheduling' in tracked, false)
  assert.deepEqual(Object.keys(tracked.execution).sort(), [
    'fallbackBackend',
    'feasibilityCheckEnabled',
    'maxPlanRetries',
    'preferredBackend',
  ])
  assert.equal(validateConfig(DEFAULT_AGENCY_CONFIG).valid, true)
  assert.equal(validateConfig({ ...DEFAULT_AGENCY_CONFIG, mode: 'yolo' }).valid, true)
  assert.equal('ratePerDay' in DEFAULT_AGENCY_CONFIG.thresholds.decay, true)
  assert.equal('ratePerRun' in DEFAULT_AGENCY_CONFIG.thresholds.decay, false)
  assert.deepEqual(
    Object.keys(tracked.sources).sort(),
    Object.keys(DEFAULT_AGENCY_CONFIG.sources).sort(),
  )
  assert.deepEqual(Object.keys(tracked.riskPolicy).sort(), [
    'autoApproveRisk',
    'autoApproveTrustLevel',
    'blockRisk',
    'requireApprovalRisk',
    'reviewBypass',
  ])
  assert.equal(validateConfig({
    ...DEFAULT_AGENCY_CONFIG,
    execution: { ...DEFAULT_AGENCY_CONFIG.execution, maxPlanRetries: -1 },
  }).valid, false)
  assert.equal(validateConfig({
    ...DEFAULT_AGENCY_CONFIG,
    riskPolicy: { ...DEFAULT_AGENCY_CONFIG.riskPolicy, reviewBypass: 'sometimes' as never },
  }).valid, false)
  assert.equal(validateConfig({
    ...DEFAULT_AGENCY_CONFIG,
    riskPolicy: { ...DEFAULT_AGENCY_CONFIG.riskPolicy, autoApproveTrustLevel: 'absolute' as never },
  }).valid, false)
  assert.equal(validateConfig({
    ...DEFAULT_AGENCY_CONFIG,
    thresholds: { ...DEFAULT_AGENCY_CONFIG.thresholds, activation: Number.NaN },
  }).valid, false)
  assert.equal(validateConfig({
    ...DEFAULT_AGENCY_CONFIG,
    limits: { ...DEFAULT_AGENCY_CONFIG.limits, maxActiveDesires: 1.5 },
  }).valid, false)
  assert.equal(validateConfig({
    ...DEFAULT_AGENCY_CONFIG,
    sources: {
      ...DEFAULT_AGENCY_CONFIG.sources,
      user_request: { enabled: true, weight: Number.POSITIVE_INFINITY },
    },
  }).valid, false)
  const { user_request: _missingUserRequest, ...missingSource } = DEFAULT_AGENCY_CONFIG.sources
  assert.equal(validateConfig({
    ...DEFAULT_AGENCY_CONFIG,
    sources: missingSource as typeof DEFAULT_AGENCY_CONFIG.sources,
  }).valid, false)
})

test('very strong mature desires can reduce trust requirements without bypassing observe', () => {
  const desire = createDesireFromCandidate({
    title: 'Persistent goal',
    description: 'A repeatedly reinforced low-risk goal',
    reason: 'Trust policy test',
    source: 'user_request',
    sourceId: 'request-1',
    risk: 'low',
    suggestedAction: 'Plan it',
    outcomeKey: 'identify_owner',
    completionCriteria: 'A report identifies the canonical owner with a source reference',
  }, DEFAULT_AGENCY_CONFIG)
  desire.strength = 0.99
  const requirement = resolveAutoApprovalTrustRequirement(DEFAULT_AGENCY_CONFIG, desire.strength, desire)
  assert.equal(requirement.requiredTrust, 'suggest')
  assert.equal(requirement.reduction, 2)
})

test('the tracked supervised mode always requires owner approval', async () => {
  const result = await canAutoApprove('low', 1, 'adaptive_auto')
  assert.equal(result.autoApprove, false)
  assert.match(result.reason, /supervised mode requires owner approval/i)
})

test('dead config fields are removed and prototype keys cannot bypass config validation or trust resolution', async t => {
  const tracked = JSON.parse(fs.readFileSync(`${ROOT}/etc/agency.json`, 'utf8'))
  assert.equal('minStrength' in tracked.thresholds.decay, false)
  assert.equal('reinforcementBoost' in tracked.thresholds.decay, false)
  assert.equal('logToTerminal' in tracked.logging, false)
  assert.equal('minStrength' in DEFAULT_AGENCY_CONFIG.thresholds.decay, false)
  assert.equal('reinforcementBoost' in DEFAULT_AGENCY_CONFIG.thresholds.decay, false)
  assert.equal('logToTerminal' in DEFAULT_AGENCY_CONFIG.logging, false)

  // Legacy user overrides containing retired fields merge cleanly without re-emitting dead fields
  t.mock.method(storageClient, 'read', async () => ({
    success: true,
    data: JSON.stringify({
      thresholds: { decay: { enabled: true, ratePerDay: 0.04, minStrength: 0.05, reinforcementBoost: 0.08, initialStrength: 0.2 } },
      logging: { verbose: false, logToTerminal: true, logToInnerDialogue: true },
    }),
  }))
  const merged = await loadConfig('profile-legacy')
  assert.equal(merged.thresholds.decay.ratePerDay, 0.04)
  assert.equal('minStrength' in merged.thresholds.decay, false)
  assert.equal('reinforcementBoost' in merged.thresholds.decay, false)
  assert.equal('logToTerminal' in merged.logging, false)

  // Prototype-chain keys must be rejected by validateConfig and ignored in trust resolution
  const protoSources = Object.assign({}, DEFAULT_AGENCY_CONFIG.sources, {
    constructor: { enabled: true, weight: 0.5 },
    toString: { enabled: true, weight: 0.5 },
  })
  const validation = validateConfig({
    ...DEFAULT_AGENCY_CONFIG,
    sources: protoSources as typeof DEFAULT_AGENCY_CONFIG.sources,
  })
  assert.equal(validation.valid, false)
  assert.ok(validation.errors.some(e => e.includes('constructor')))

  const desire = createDesireFromCandidate({
    title: 'Proto check',
    description: 'Check prototype trust key',
    reason: 'Security test',
    source: 'user_request',
    sourceId: 'req-proto',
    risk: 'low',
    suggestedAction: 'Check',
    outcomeKey: 'proto_check',
    completionCriteria: 'Verified',
  }, DEFAULT_AGENCY_CONFIG)
  desire.requiredTrustLevel = 'constructor' as never
  const requirement = resolveAutoApprovalTrustRequirement(DEFAULT_AGENCY_CONFIG, 0.85, desire)
  assert.equal(requirement.requiredTrust, 'bounded_auto')
})

test('non-owners can never auto-approve even in autonomous or yolo agency modes', async t => {
  t.mock.method(storageClient, 'read', async () => ({
    success: true,
    data: JSON.stringify({ mode: 'yolo' }),
  }))

  // Unauthenticated / unregistered caller cannot auto-approve
  const unauth = await canAutoApprove('none', 1, 'adaptive_auto', 'unknown-profile')
  assert.equal(unauth.autoApprove, false)
  assert.match(unauth.reason, /owner/i)

  // Non-owner ALS role cannot auto-approve
  const standardResult = await withUserContext(
    { userId: 'std-1', username: 'profile-std', role: 'standard' },
    () => canAutoApprove('none', 1, 'adaptive_auto', 'profile-std'),
  )
  assert.equal(standardResult.autoApprove, false)
  assert.match(standardResult.reason, /owner role/i)

  // Owner ALS role can auto-approve in yolo mode
  const ownerResult = await withUserContext(
    { userId: 'owner-1', username: 'profile-owner', role: 'owner' },
    () => canAutoApprove('none', 1, 'adaptive_auto', 'profile-owner'),
  )
  assert.equal(ownerResult.autoApprove, true)

  // assertAgencyOwner fails closed on guest, standard, and unauthenticated users
  assert.throws(() => assertAgencyOwner('guest', 'Test'), /owner/i)
  await withUserContext(
    { userId: 'std-1', username: 'profile-std', role: 'standard' },
    async () => {
      assert.throws(() => assertAgencyOwner('profile-std', 'Test'), /owner role/i)
    },
  )
})
