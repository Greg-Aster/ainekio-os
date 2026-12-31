import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import { DEFAULT_AGENCY_CONFIG } from '../../agency/config.js'
import { initializeDesireMetrics, type Desire, type PlanStep } from '../../agency/types.js'
import { withUserContext } from '../../storage/context.js'
import { ROOT } from '../../storage/path-builder.js'
import {
  executeStep,
  resolveDesireStepToolAccess,
  type DesireStepExecutionDependencies,
} from './desire-executor.node.js'

function makeStep(overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    order: 1,
    executionTarget: 'operator',
    action: 'Inspect workspace diagnostics',
    expectedOutcome: 'Diagnostics summary returned',
    risk: 'low',
    requiresApproval: false,
    ...overrides,
  }
}

function makeDesire(overrides: Partial<Desire> = {}): Desire {
  const step = makeStep()
  return {
    id: 'desire-exec-1',
    title: 'Run diagnostics',
    description: 'Check system status',
    reason: 'Contract test',
    source: 'user_request',
    status: 'executing',
    currentStage: 'executing',
    strength: 0.9,
    baseWeight: 0.9,
    threshold: 0.7,
    decayRate: 0.03,
    lastReviewedAt: '2026-09-01T00:00:00.000Z',
    reinforcements: 1,
    runCount: 1,
    risk: 'low',
    requiredTrustLevel: 'suggest',
    metrics: initializeDesireMetrics(),
    plan: {
      id: 'plan-1',
      version: 2,
      steps: [step],
      estimatedRisk: 'low',
      requiredSkills: [],
      requiredTrustLevel: 'suggest',
      operatorGoal: 'Inspect diagnostics',
      createdAt: '2026-09-01T00:00:00.000Z',
    },
    review: {
      id: 'review-desire-exec-1-v2',
      verdict: 'approve',
      reasoning: 'Safe low-risk plan',
      riskAssessment: 'Low risk',
      alignmentScore: 0.95,
      reviewedAt: '2026-09-01T00:00:10.000Z',
      planId: 'plan-1',
      planVersion: 2,
      autoApprove: true,
    },
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    ...overrides,
  }
}

test('resolveDesireStepToolAccess defaults to read-only and restricts repair access to authorized writes (C1)', () => {
  const readOnlyStep = makeStep({ risk: 'none' })
  const lowRiskStep = makeStep({ risk: 'low' })
  const mediumRiskStep = makeStep({ risk: 'medium' })

  assert.equal(
    resolveDesireStepToolAccess(readOnlyStep, makeDesire({ review: { ...makeDesire().review!, autoApprove: false } }), {
      trustLevel: 'adaptive_auto',
      agencyMode: 'yolo',
    }),
    'read-only',
    'risk: none steps always stay read-only',
  )
  assert.equal(
    resolveDesireStepToolAccess(lowRiskStep, makeDesire(), {
      trustLevel: 'bounded_auto',
      agencyMode: 'autonomous',
    }),
    'read-only',
    'auto-approved non-none steps stay read-only without adaptive_auto or yolo',
  )
  assert.equal(
    resolveDesireStepToolAccess(lowRiskStep, makeDesire({ review: { ...makeDesire().review!, autoApprove: false } }), {
      trustLevel: 'observe',
      agencyMode: 'supervised',
    }),
    'read-only',
    'observe trust level clamps even owner-approved steps to read-only',
  )
  assert.equal(
    resolveDesireStepToolAccess(lowRiskStep, makeDesire({ review: { ...makeDesire().review!, autoApprove: false } }), {
      trustLevel: 'suggest',
      agencyMode: 'supervised',
    }),
    'read-only',
    'suggest trust level clamps even owner-approved steps to read-only',
  )
  assert.equal(
    resolveDesireStepToolAccess(mediumRiskStep, makeDesire(), {
      trustLevel: 'suggest',
      agencyMode: 'yolo',
    }),
    'read-only',
    'suggest trust level clamps even agencyMode yolo to read-only',
  )
  assert.equal(
    resolveDesireStepToolAccess(lowRiskStep, makeDesire({ review: { ...makeDesire().review!, autoApprove: false } }), {
      trustLevel: 'supervised_auto',
      agencyMode: 'supervised',
    }),
    'repair',
    'explicit owner approval authorizes repair access for non-none risk steps above suggest trust',
  )
  assert.equal(
    resolveDesireStepToolAccess(mediumRiskStep, makeDesire(), {
      trustLevel: 'adaptive_auto',
      agencyMode: 'autonomous',
    }),
    'repair',
  )
  assert.equal(
    resolveDesireStepToolAccess(mediumRiskStep, makeDesire(), {
      trustLevel: 'bounded_auto',
      agencyMode: 'yolo',
    }),
    'repair',
    'agencyMode yolo authorizes repair access above suggest trust',
  )
})

test('executeStep rejects non-owner execution before invoking tool or model owners (C1)', async () => {
  let toolCalls = 0
  let modelCalls = 0
  const deps: Partial<DesireStepExecutionDependencies> = {
    resolveDelegatedModel: () => null,
    callModel: async () => {
      modelCalls += 1
      throw new Error('should not be called')
    },
    executeTool: async () => {
      toolCalls += 1
      throw new Error('should not be called')
    },
  }

  await assert.rejects(
    executeStep(makeStep(), makeDesire(), 'profile-a', undefined, undefined, undefined, undefined, 'exec-1', deps),
    /requires (?:an authenticated owner|owner role)/i,
  )
  await assert.rejects(
    withUserContext(
      { userId: 'std-1', username: 'profile-a', role: 'standard' },
      () => executeStep(makeStep(), makeDesire(), 'profile-a', undefined, undefined, undefined, undefined, 'exec-1', deps),
    ),
    /requires owner role/i,
  )
  await assert.rejects(
    withUserContext(
      { userId: 'guest-1', username: 'profile-a', role: 'guest' },
      () => executeStep(makeStep(), makeDesire(), 'profile-a', undefined, undefined, undefined, undefined, 'exec-1', deps),
    ),
    /requires owner role/i,
  )
  assert.equal(toolCalls, 0)
  assert.equal(modelCalls, 0)
})

test('executeStep routes delegated digital steps through sandboxed executeBigBrotherTool with unique toolTaskId and AbortSignal (C1/M2)', async () => {
  const configuredBackend = DEFAULT_AGENCY_CONFIG.execution!.preferredBackend
  const calls: Array<{ options: Parameters<DesireStepExecutionDependencies['executeTool']>[0]; signal?: AbortSignal }> = []
  const controller = new AbortController()
  const baseDeps: Partial<DesireStepExecutionDependencies> = {
    resolveDelegatedModel: () => ({
      id: 'delegated-role-entry',
      metadata: { cliProvider: configuredBackend },
    } as any),
    ensureBackends: async () => undefined,
    getBackend: id => ({
      id: id!,
      name: `Backend(${id})`,
      isAvailable: async () => true,
    } as any),
    loadAgencyConfig: async () => structuredClone(DEFAULT_AGENCY_CONFIG),
    loadTrust: () => 'bounded_auto',
    executeTool: async (options, signal) => {
      calls.push({ options, signal })
      return {
        success: true,
        output: 'Sandboxed tool run completed',
        executionTime: 42,
        metadata: {},
      }
    },
  }

  const readOnlyResult = await withUserContext(
    { userId: 'owner-1', username: 'profile-a', role: 'owner' },
    () => executeStep(
      makeStep({ risk: 'low' }),
      makeDesire(),
      'profile-a',
      undefined,
      undefined,
      controller.signal,
      undefined,
      'exec-auto',
      baseDeps,
    ),
  )
  assert.equal(readOnlyResult.success, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.access, 'read-only')
  assert.equal(calls[0].options.username, 'profile-a')
  assert.equal(calls[0].options.provider, configuredBackend)
  assert.equal(calls[0].options.toolTaskId, 'desire:desire-exec-1:v2:step:1:exec-auto')
  assert.equal(calls[0].signal, controller.signal)

  const ownerApprovedDesire = makeDesire({
    review: { ...makeDesire().review!, autoApprove: false },
  })
  const repairResult = await withUserContext(
    { userId: 'owner-1', username: 'profile-a', role: 'owner' },
    () => executeStep(
      makeStep({ risk: 'low' }),
      ownerApprovedDesire,
      'profile-a',
      undefined,
      undefined,
      controller.signal,
      undefined,
      'exec-approved',
      baseDeps,
    ),
  )
  assert.equal(repairResult.success, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].options.access, 'repair')
  assert.notEqual(calls[0].options.toolTaskId, calls[1].options.toolTaskId)

  const nodeSource = fs.readFileSync(`${ROOT}/packages/core/src/nodes/agency/desire-executor.node.ts`, 'utf8')
  assert.doesNotMatch(nodeSource, /DEFAULT_EXECUTION_TIMEOUT/, 'no hardcoded 10-minute execution cutoff')
  assert.doesNotMatch(nodeSource, /\bescalate\s*\(/, 'unsandboxed escalate() removed')
  assert.match(nodeSource, /executeBigBrotherTool/, 'canonical sandboxed Big Brother tool owner wired')
})
