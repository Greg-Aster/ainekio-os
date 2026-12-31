import assert from 'node:assert/strict'
import test from 'node:test'

import { withUserContext } from '../storage/context.js'
import {
  initializeDesireMetrics,
  initializeScratchpadSummary,
  type Desire,
  type DesireScratchpadEntry,
} from './types.js'
import { approveDesireForExecution } from './user-approval-transition.js'

function candidate(status: Desire['status'] = 'awaiting_approval'): Desire {
  return {
    id: 'desire-approval',
    title: 'Approve canonical plan',
    description: 'Test approval transition',
    reason: 'Contract test',
    metrics: initializeDesireMetrics(),
    source: 'reflection',
    status,
    strength: 0.8,
    baseWeight: 1,
    threshold: 0.7,
    decayRate: 0.03,
    lastReviewedAt: '2026-09-02T00:00:00.000Z',
    reinforcements: 1,
    runCount: 1,
    risk: 'low',
    requiredTrustLevel: 'suggest',
    createdAt: '2026-09-02T00:00:00.000Z',
    updatedAt: '2026-09-02T00:00:00.000Z',
    plan: {
      id: 'plan-approval',
      version: 3,
      completionCriteria: "A returned receipt verifies the approved step",
      steps: [{
        order: 1,
        executionTarget: "operator",
        action: 'Perform approved step',
        expectedOutcome: 'Done',
        risk: 'low',
        requiresApproval: true,
      }],
      estimatedRisk: 'low',
      requiredSkills: [],
      requiredTrustLevel: 'suggest',
      operatorGoal: 'Complete approved work',
      createdAt: '2026-09-02T00:00:00.000Z',
    },
    review: {
      id: 'review-desire-approval-v3',
      verdict: 'approve',
      reasoning: 'Safe after explicit approval.',
      riskAssessment: 'Low risk',
      alignmentScore: 0.9,
      reviewedAt: '2026-09-02T00:01:00.000Z',
      planId: 'plan-approval',
      planVersion: 3,
      autoApprove: false,
      autoApproveReason: 'Explicit approval required',
    },
  }
}

test('user approval writes one idempotent audit entry and advances the reviewed plan', async () => {
  const entries: DesireScratchpadEntry[] = []
  const saved: Desire[] = []
  const result = await withUserContext(
    { userId: 'owner-1', username: 'profile-a', role: 'owner' },
    () => approveDesireForExecution(candidate(), 'profile-a', {
      loadDesire: async () => null,
      now: () => '2026-09-02T00:02:00.000Z',
      addScratchpadEntry: async (_id, entry) => {
        entries.push(entry)
        return { ...initializeScratchpadSummary(), entryCount: 1, lastEntryNumber: 1 }
      },
      saveManifest: async desire => { saved.push(structuredClone(desire)) },
    }),
  )

  assert.equal(result.status, 'approved')
  assert.equal(result.currentStage, 'executing')
  assert.equal(result.metrics?.userApprovalCount, 1)
  assert.equal(result.stageIterations?.userApproval, 1)
  assert.equal(entries[0]?.type, 'approved')
  assert.equal((entries[0]?.data as Record<string, unknown>).idempotencyKey, 'desire-plan-approval:desire-approval:v3')
  assert.equal(saved.length, 1)
})

test('user approval cannot bypass the reviewer state or approve a stale review', async () => {
  await withUserContext(
    { userId: 'owner-1', username: 'profile-a', role: 'owner' },
    async () => {
      await assert.rejects(
        approveDesireForExecution(candidate('reviewing'), 'profile-a', { loadDesire: async () => null }),
        /must first produce 'awaiting_approval'/,
      )
      const stale = candidate()
      stale.review!.planVersion = 2
      await assert.rejects(
        approveDesireForExecution(stale, 'profile-a', { loadDesire: async () => null }),
        /does not match the current plan version/,
      )
    },
  )
})

test('user approval enforces owner RBAC and refuses to reopen archived desires', async () => {
  await assert.rejects(
    approveDesireForExecution(candidate(), 'profile-a', { loadDesire: async () => null }),
    /owner/i,
  )
  await withUserContext(
    { userId: 'std-1', username: 'profile-a', role: 'standard' },
    async () => {
      await assert.rejects(
        approveDesireForExecution(candidate(), 'profile-a', { loadDesire: async () => null }),
        /owner role/i,
      )
    },
  )
  await withUserContext(
    { userId: 'owner-1', username: 'profile-a', role: 'owner' },
    async () => {
      let wroteScratchpad = false
      let wroteManifest = false
      await assert.rejects(
        approveDesireForExecution(candidate(), 'profile-a', {
          loadDesire: async () => ({ ...candidate('archived'), strength: 0 }),
          addScratchpadEntry: async () => {
            wroteScratchpad = true
            return initializeScratchpadSummary()
          },
          saveManifest: async () => { wroteManifest = true },
        }),
        /Cannot approve archived desire/,
      )
      assert.equal(wroteScratchpad, false)
      assert.equal(wroteManifest, false)
    },
  )
})
