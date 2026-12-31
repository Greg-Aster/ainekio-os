import assert from 'node:assert/strict'
import test from 'node:test'
import { DesireQuestionTransitionNode } from '../nodes/agency/desire-question-transition.node.js'
import { storageClient } from '../storage/storage-client.js'
import {
  addScratchpadEntryToFolder,
  advanceDesireMilestone,
  applyDesireRelevance,
  getDesireFolderPath,
  listAllDesires,
  listDesiresFromFolders,
  listPlanVersions,
  listScratchpadEntries,
  loadDesire,
  loadDesireReviewFromFolder,
  loadExecutionAttempt,
  loadExecutionAttempts,
  loadMetrics,
  loadPlanFromFolder,
  loadScratchpadEntry,
  pruneExpiredDesires,
  recordDesireCheckin,
  saveDesire,
  saveDesireProgress,
  saveDesireReviewToFolder,
} from './storage.js'
import { DEFAULT_AGENCY_CONFIG } from './config.js'
import { systemPaths } from '../storage/path-builder.js'
import fs from 'node:fs'
import path from 'node:path'
import { archiveDesireWork } from './desire-outcome-service.js'
import { OPEN_DESIRE_STATUSES } from './lifecycle-policy.js'
import {
  generateDesireId,
  generateOutcomeReviewId,
  getScratchpadEntryFilename,
  initializeDesireMetrics,
  type Desire,
  type DesireEvidence,
} from './types.js'
import { buildDesireAgentTaskInput } from '../queue/work-submission.js'
import type { QueuedTask } from '../queue/types.js'

function desire(status: Desire['status'] = 'nascent'): Desire {
  return { id: 'desire-test', status, currentStage: 'strengthening', strength: .4,
    metrics: initializeDesireMetrics(), evidence: [], runCount: 0, reinforcements: 0,
    updatedAt: '2026-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z',
    title: 'Test desire', description: 'Test', reason: 'Evidence', source: 'user_request',
    baseWeight: .4, threshold: .7, decayRate: .03, lastReviewedAt: '2026-01-01T00:00:00Z',
    risk: 'low', requiredTrustLevel: 'suggest' }
}
const evidence = (id: string): DesireEvidence => ({ id, kind: 'relevance', source: 'user_request',
  sourceId: id, observedAt: '2026-01-01T00:00:00Z', summary: 'Attributed review' })

test('absolute relevance changes preserve evidence and retries; late progress retains latest strength and archive with actual results', async t => {
  const files = new Map<string, string>([['folders/desire-test/manifest.json', JSON.stringify(desire())]])
  t.mock.method(storageClient, 'read', async (r: { relativePath: string }) => ({ success: files.has(r.relativePath), data: files.get(r.relativePath) }))
  t.mock.method(storageClient, 'write', async (r: { relativePath: string; data: string }) => { files.set(r.relativePath, r.data); return { success: true } })
  const first = await applyDesireRelevance('desire-test', { targetStrength: .8, reason: 'More relevant', evidence: evidence('one') }, 'profile-a')
  assert.equal(first?.strength, .8)
  const replay = await applyDesireRelevance('desire-test', { targetStrength: .2, reason: 'Repeated observation', evidence: evidence('one') }, 'profile-a')
  assert.deepEqual(replay, first)
  const lower = await applyDesireRelevance('desire-test', { targetStrength: .2, reason: 'Less relevant', evidence: evidence('two') }, 'profile-a')
  assert.equal(lower?.strength, .2)
  const unchanged = await applyDesireRelevance('desire-test', { targetStrength: .2, reason: 'Still relevant', evidence: evidence('three') }, 'profile-a')
  assert.equal(unchanged?.evidence?.length, 3)
  assert.equal(unchanged?.strength, .2)
  const archived = await applyDesireRelevance('desire-test', {
    targetStrength: 0, reason: 'No longer relevant', evidence: evidence('four'),
  }, 'profile-a')
  assert.equal(archived?.status, 'archived')
  assert.equal(archived?.currentStage, 'archived')
  assert.equal(JSON.parse(files.get('folders/desire-test/manifest.json')!).status, 'archived',
    'zero strength is terminal before returning, without waiting for cancellation work')
  const late = { ...first!, status: 'awaiting_review', execution: { startedAt: '2026-01-01T00:00:00Z', status: 'outcome_unknown', error: 'Interrupted', stepResults: [] } } as Desire
  await saveDesireProgress(late, 'profile-a', true)
  assert.equal(late.status, 'archived')
  assert.equal(late.strength, 0)
  assert.equal(late.evidence?.length, 4)
  assert.equal(late.execution?.status, 'outcome_unknown')
  assert.equal(late.dispositionReason, archived!.dispositionReason)
  const delayedQuestions: Desire = { ...first!, status: 'questioning', currentStage: 'questioning',
    clarifyingQuestions: { phase: 'before_planning', questions: [{ id: 'q1', text: 'Which target?', type: 'free_text', required: true }], answers: [] } }
  const returned = await DesireQuestionTransitionNode.execute({ desire: delayedQuestions }, { username: 'profile-a' }, {})
  assert.equal(returned.desire.status, 'archived', 'actual delayed question producer cannot reopen archived work')
  assert.equal(returned.desire.strength, 0)
  assert.equal(returned.desire.execution?.status, 'outcome_unknown')
  assert.equal(JSON.parse(files.get('folders/desire-test/manifest.json')!).status, 'archived')
})

test('zero archives every open stage and reconciles exact work without cancelling unrelated batches or fabricating outcomes', async () => {
  for (const status of OPEN_DESIRE_STATUSES) {
    let stored = { ...desire(status), strength: 0, execution: { executionId: 'execution-1', status: 'outcome_unknown' } } as Desire
    const cancelled: string[] = []
    const executionIds: string[] = []
    const tasks = [
      { id: 'exact', username: 'profile-a', state: 'leased', input: { desireId: stored.id } },
      { id: 'planner', username: 'profile-a', state: 'queued', handler: 'agent.desire-planner', input: { args: ['--desire-id', stored.id] } },
      { id: 'batch', username: 'profile-a', state: 'leased', input: {} },
      { id: 'other', username: 'profile-b', state: 'queued', input: { desireId: stored.id } },
      { id: 'self', username: 'profile-a', state: 'leased', input: { desireId: stored.id } },
    ].map(task => ({ type: 'generic' as const, handler: 'agency.desire-execute',
      priority: 'normal' as const, source: 'system' as const, resource: 'remote-llm',
      createdAt: '2026-01-01T00:00:00Z', attempt: 0, maxAttempts: 1, ...task,
      state: task.state as QueuedTask['state'],
    }))
    const coordinator = { getAllTasks: () => tasks, cancelTask: (id: string) => { cancelled.push(id); return null },
      cancelExecution: (_username: string, id: string) => { executionIds.push(id) } }
    const storage = { loadDesire: async () => structuredClone(stored), saveDesireManifest: async (d: Desire) => { stored = structuredClone(d) } }
    const result = await archiveDesireWork('profile-a', stored.id, 'Zero relevance', 'self', coordinator, storage)
    assert.equal(stored.status, 'archived', status)
    assert.equal(stored.execution?.status, 'outcome_unknown')
    assert.equal(stored.outcomeReview, undefined)
    assert.deepEqual(cancelled, ['exact', 'planner'])
    assert.deepEqual(executionIds, ['execution-1'])
    assert.equal(result.operation, 'archive')
    cancelled.length = 0
    await archiveDesireWork('profile-a', stored.id, 'Zero relevance', 'self', coordinator, storage)
    assert.deepEqual(cancelled, ['exact', 'planner'], 'retry reconciles already archived work')
    stored.strength = .6
    cancelled.length = 0
    const newer = await archiveDesireWork('profile-a', stored.id, 'Old request', 'self', coordinator, storage)
    assert.equal(newer.archived, false)
    assert.deepEqual(cancelled, [])
  }
})

test('archive uses the existing outcome handler with an explicit operation', () => {
  const task = buildDesireAgentTaskInput({ operation: 'archive', username: 'profile-a', desireId: 'desire-test', reason: 'Zero relevance', source: 'system' })
  assert.equal(task.handler, 'agency.desire-outcome-review')
  assert.equal(task.input?.operation, 'archive')
  assert.equal(task.input?.reason, 'Zero relevance')
  assert.throws(() => buildDesireAgentTaskInput({ operation: 'archive', username: 'profile-a', source: 'system' }), /requires a desire ID/)
})

test('pruneExpiredDesires removes expired terminal folders while retaining open and unexpired terminal desires', async () => {
  const username = `agency-prune-fixture-${process.pid}`
  const tmpProfile = path.join(systemPaths.profiles, username)
  try {
    const desiresDir = path.join(tmpProfile, 'persona', 'desires')
    const writeDesire = (id: string, status: Desire['status'], updatedAt: string) => {
      const folder = path.join(desiresDir, 'folders', id)
      fs.mkdirSync(path.join(folder, 'plans'), { recursive: true })
      fs.writeFileSync(
        path.join(folder, 'manifest.json'),
        JSON.stringify({ ...desire(status), id, status, updatedAt, completedAt: updatedAt }),
      )
    }
    writeDesire('expired-archived', 'archived', '2026-01-01T00:00:00.000Z')
    writeDesire('recent-archived', 'archived', '2026-01-06T00:00:00.000Z')
    writeDesire('open-nascent', 'nascent', '2025-11-01T00:00:00.000Z')

    const pruned = await pruneExpiredDesires(username, DEFAULT_AGENCY_CONFIG, '2026-01-10T00:00:00.000Z')
    assert.deepEqual(pruned, ['expired-archived'])
    assert.equal(fs.existsSync(path.join(desiresDir, 'folders', 'expired-archived')), false)
    assert.equal(fs.existsSync(path.join(desiresDir, 'folders', 'recent-archived', 'manifest.json')), true)
    assert.equal(fs.existsSync(path.join(desiresDir, 'folders', 'open-nascent', 'manifest.json')), true)
  } finally {
    fs.rmSync(tmpProfile, { recursive: true, force: true })
  }
})

test('storage rejects intra-category path traversal and invalid numeric identifiers (H3)', async () => {
  assert.throws(() => getDesireFolderPath('../config'), /Invalid desire ID/)
  assert.throws(() => getDesireFolderPath('desire/nested'), /Invalid desire ID/)
  assert.throws(() => getDesireFolderPath(''), /Invalid desire ID/)

  await assert.rejects(
    loadScratchpadEntry('desire-test', '../manifest.json', 'profile-a'),
    /Invalid scratchpad filename/,
  )
  await assert.rejects(
    loadDesireReviewFromFolder('desire-test', '../../../config', 'profile-a'),
    /Invalid review ID/,
  )
  await assert.rejects(
    saveDesireReviewToFolder(
      'desire-test',
      { id: '../escape' } as any,
      'profile-a',
    ),
    /Invalid review ID/,
  )
  await assert.rejects(
    loadPlanFromFolder('desire-test', 0, 'profile-a'),
    /Invalid plan version/,
  )
  await assert.rejects(
    loadExecutionAttempt('desire-test', 1.5, 'profile-a'),
    /Invalid execution attempt number/,
  )
  assert.throws(
    () => getScratchpadEntryFilename(0, 'origin'),
    /Invalid scratchpad entry number/,
  )
  assert.throws(
    () => getScratchpadEntryFilename(1, '../evil' as any),
    /Invalid scratchpad entry type/,
  )
})

test('storage propagates 423 ProfileLockedError instead of returning null or empty lists (H3/H4)', async t => {
  const lockedResult = { success: false, error: 'Profile is locked. Please unlock first.' }
  t.mock.method(storageClient, 'read', async () => lockedResult)
  t.mock.method(storageClient, 'list', async () => lockedResult)

  await assert.rejects(loadDesire('desire-test', 'profile-a'), /locked/i)
  await assert.rejects(loadMetrics('profile-a'), /locked/i)
  await assert.rejects(listScratchpadEntries('desire-test', 'profile-a'), /locked/i)
  await assert.rejects(listPlanVersions('desire-test', 'profile-a'), /locked/i)
  await assert.rejects(loadExecutionAttempts('desire-test', 'profile-a'), /locked/i)
  await assert.rejects(listDesiresFromFolders('profile-a'), /locked/i)
  await assert.rejects(listAllDesires('profile-a'), /locked/i)
})

test('storage writes with mode 0o600, serializes concurrent RMW scratchpad entries, and refuses archived milestone/check-in mutations (H2/H4)', async t => {
  const files = new Map<string, string>([
    ['folders/desire-lock/manifest.json', JSON.stringify({ ...desire('executing'), id: 'desire-lock' })],
  ])
  const writeModes: Array<number | undefined> = []
  t.mock.method(storageClient, 'read', async (r: { relativePath: string }) => ({
    success: files.has(r.relativePath),
    data: files.get(r.relativePath),
  }))
  t.mock.method(storageClient, 'write', async (r: { relativePath: string; data: string; mode?: number }) => {
    writeModes.push(r.mode)
    await Promise.resolve()
    files.set(r.relativePath, r.data)
    return { success: true }
  })

  await saveDesire({ ...desire('executing'), id: 'desire-lock' }, 'profile-a')
  const nowIso = '2026-01-01T00:00:00.000Z'
  const [firstSummary, secondSummary] = await Promise.all([
    addScratchpadEntryToFolder('desire-lock', {
      timestamp: nowIso,
      type: 'plan_generated',
      actor: 'agent',
      description: 'First concurrent entry',
      data: { seq: 1 },
    }, 'profile-a'),
    addScratchpadEntryToFolder('desire-lock', {
      timestamp: nowIso,
      type: 'review_completed',
      actor: 'agent',
      description: 'Second concurrent entry',
      data: { seq: 2 },
    }, 'profile-a'),
  ])

  assert.ok(writeModes.length > 0 && writeModes.every(mode => mode === 0o600), 'all writes use mode 0o600')
  assert.equal(Math.max(firstSummary.entryCount, secondSummary.entryCount), 2)
  assert.equal(files.has('folders/desire-lock/scratchpad/0001-plan_generated.json'), true)
  assert.equal(files.has('folders/desire-lock/scratchpad/0002-review_completed.json'), true)

  const archivedManifest = {
    ...desire('archived'),
    id: 'desire-archived-guard',
    goalType: 'long_running' as const,
    milestones: [
      { id: 'm1', order: 1, title: 'First', description: 'Step 1', status: 'in_progress' as const },
      { id: 'm2', order: 2, title: 'Second', description: 'Step 2', status: 'pending' as const },
    ],
    goalProgress: {
      currentMilestone: 0,
      totalMilestones: 2,
      completedMilestones: 0,
      progressPercent: 0,
    },
  }
  files.set('folders/desire-archived-guard/manifest.json', JSON.stringify(archivedManifest))
  const milestoneResult = await advanceDesireMilestone('desire-archived-guard', 'profile-a')
  const checkinResult = await recordDesireCheckin('desire-archived-guard', 'profile-a', 'late checkin')
  assert.equal(milestoneResult, null)
  assert.equal(checkinResult, null)
  assert.equal(JSON.parse(files.get('folders/desire-archived-guard/manifest.json')!).status, 'archived')
})

test('storage preserves ANSI output in execution attempts, avoids redundant 19-dir legacy scans, and uses cryptographic IDs (M2/L2/L3)', async t => {
  const ansiExecution = {
    attemptNumber: 1,
    startedAt: '2026-01-01T00:00:00Z',
    completedAt: '2026-01-01T00:01:00Z',
    status: 'completed',
    stepsCompleted: 1,
    stepsTotal: 1,
    stepResults: [{ order: 1, action: 'test', success: true, result: { response: '\u001b[32mPASS\u001b[0m' } }],
  }
  const listedPaths: string[] = []
  t.mock.method(storageClient, 'list', async (r: { relativePath?: string }) => {
    listedPaths.push(r.relativePath ?? '')
    if (r.relativePath === 'folders/desire-ansi/executions') {
      return { success: true, files: ['attempt-001.json'] }
    }
    if (!r.relativePath) {
      return { success: true, files: ['folders', 'config.json', 'metrics.json'] }
    }
    if (r.relativePath === 'folders') {
      return { success: true, files: ['desire-ansi'] }
    }
    return { success: true, files: [] }
  })
  t.mock.method(storageClient, 'read', async (r: { relativePath: string }) => {
    if (r.relativePath === 'folders/desire-ansi/executions/attempt-001.json') {
      return { success: true, data: JSON.stringify(ansiExecution) }
    }
    if (r.relativePath === 'folders/desire-ansi/manifest.json') {
      return { success: true, data: JSON.stringify({ ...desire('executing'), id: 'desire-ansi' }) }
    }
    return { success: false }
  })

  const attempts = await loadExecutionAttempts('desire-ansi', 'profile-a')
  assert.equal(attempts.length, 1)
  assert.match(JSON.stringify(attempts[0]), /\\u001b\[32mPASS/)

  listedPaths.length = 0
  const all = await listAllDesires('profile-a')
  assert.equal(all.length, 1)
  assert.deepEqual(listedPaths, ['folders', ''])

  const desireIds = new Set(Array.from({ length: 20 }, () => generateDesireId()))
  const reviewIds = new Set(Array.from({ length: 20 }, () => generateOutcomeReviewId('desire-1')))
  assert.equal(desireIds.size, 20)
  assert.equal(reviewIds.size, 20)
  for (const id of desireIds) {
    assert.match(id, /^desire-\d+-[0-9a-f]{12}$/i)
  }
  for (const id of reviewIds) {
    assert.match(id, /^outcome-review-desire-1-\d+-[0-9a-f]{8}$/i)
  }
})
