import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerProfileStorageConfigGetter, systemPaths } from '@metahuman/core/path-builder'
import { nodeExecutors } from '@metahuman/core/nodes'

import {
  applyPersonaLearningProposal,
  isDurableExecutionCompleted,
  resolveRetryableDurableAdmissionKey,
  scanEpisodicMemoryRecords,
  setAuditEnabled,
  withUserContext,
  type PersonaCore,
} from '@metahuman/core'

import {
  analyzePersonaEvidence,
  buildTherapySessionExchange,
  computePsychoanalyzerInputDigest,
  executePsychoanalysis,
  hasCompletedReview,
  loadConfig,
  persistTherapySession,
  psychoanalyzerRunIdForDigest,
  recordCompletedReview,
  selectMemories,
  parsePsychoanalyzerArgs,
  run,
  type PsychoanalyzerExecutionDependencies,
  type PsychoanalyzerMemory,
  type PsychoanalyzerTarget,
  type PsychoanalyzerConfig,
} from './core.js'

setAuditEnabled(false)

test('C2: psychoanalyzer rejects cross-user override, duplicates, unknown options, and invalid usernames', async () => {
  assert.deepEqual(parsePsychoanalyzerArgs([]), {})
  assert.deepEqual(parsePsychoanalyzerArgs(['--username', 'profile-a']), { username: 'profile-a' })
  assert.deepEqual(parsePsychoanalyzerArgs(['--username=profile-a'], 'profile-a'), { username: 'profile-a' })
  assert.throws(() => parsePsychoanalyzerArgs(['--username']), /requires a value/)
  assert.throws(() => parsePsychoanalyzerArgs(['--single-user']), /Unknown psychoanalyzer option/)
  assert.throws(() => parsePsychoanalyzerArgs(['--username=bob'], 'alice'), /conflicts with the triggering user/i)
  assert.throws(() => parsePsychoanalyzerArgs(['--username=a', '--username=a']), /Duplicate psychoanalyzer option/i)
  assert.throws(() => parsePsychoanalyzerArgs(['--username=../evil']), /Invalid username format/i)

  const conflictOpt = await run({ username: 'alice', dataDir: '/tmp' }, { options: { username: 'bob' } })
  assert.equal(conflictOpt.success, false)
  assert.match(conflictOpt.error || '', /conflicts with the triggering user/i)

  const conflictArg = await run({ username: 'alice', dataDir: '/tmp' }, { args: ['--username', 'bob'] })
  assert.equal(conflictArg.success, false)
  assert.match(conflictArg.error || '', /conflicts with the triggering user/i)

  const unknownOpt = await run({ username: 'alice', dataDir: '/tmp' }, { options: { bogus: true } })
  assert.equal(unknownOpt.success, false)
  assert.match(unknownOpt.error || '', /Unknown psychoanalyzer option/i)
})

test('psychoanalyzer retires the duplicate executions.json ledger in favor of canonical state', () => {
  const coreSource = fs.readFileSync(fileURLToPath(new URL('./core.ts', import.meta.url)), 'utf8')
  assert.doesNotMatch(coreSource, /executions\.json/)
  assert.match(coreSource, /isDurableExecutionCompleted/)
  assert.match(coreSource, /readPersonaInsights/)
})

function config(insightsEnabled = true): PsychoanalyzerConfig {
  return {
    version: '2.0.0',
    memorySelection: {
      strategy: 'priority_recent',
      daysBack: 30,
      maxScanFiles: 1000,
      maxMemories: 30,
      minMemories: 1,
      excludeTypes: [],
      priorityTags: [],
      userInputOnly: true,
    },
    analysis: {
      model: 'psychotherapist',
      temperature: 0.3,
      maxTokens: 2200,
      maxEvidenceCharacters: 60000,
      confidenceThreshold: 0.7,
    },
    updateStrategy: {
      preserveUserEdits: true,
      fields: {
        'personality.traits': true,
        'personality.communicationStyle': true,
        'personality.interests': true,
        'values.core': true,
        goals: true,
        'context.domains': true,
        'context.currentFocus': true,
        'context.projects': true,
        decisionHeuristics: true,
        'writingStyle.motifs': true,
      },
    },
    reconciliation: {
      removeStaleGoals: true,
      removeStaleInterests: true,
      removeContradictedValues: true,
      removeUnusedHeuristics: true,
    },
    insights: { enabled: insightsEnabled, maxEntries: 100 },
  }
}

function persona(): PersonaCore {
  return {
    version: '1.0.0',
    lastUpdated: '2026-01-01T00:00:00.000Z',
    identity: { name: 'Owner', role: 'self', purpose: 'test' },
    personality: {
      traits: {
        openness: 0.5,
        conscientiousness: 0.5,
        extraversion: 0.5,
        agreeableness: 0.5,
        neuroticism: 0.5,
      },
      interests: [],
    },
    values: { core: [], boundaries: [] },
    goals: { shortTerm: [], midTerm: [], longTerm: [] },
    context: { domains: [], projects: [], currentFocus: [] },
  }
}

const target: PsychoanalyzerTarget = {
  userId: 'real-user-id',
  username: 'profile-a',
  role: 'standard',
}

const memories: PsychoanalyzerMemory[] = [{
  id: 'memory-1',
  timestamp: '2026-08-28T12:00:00.000Z',
  content: 'I repeatedly make music.',
  type: 'conversation',
  tags: [],
}]

function createHarness(options: {
  enabled?: boolean
  insightsEnabled?: boolean
  archiveFailures?: number
  insightsFailures?: number
} = {}) {
  const runtime = {
    persona: persona(),
    completedDigests: new Set<string>(),
    sessionIds: [] as string[],
    executionIds: [] as string[],
    contexts: [] as PsychoanalyzerTarget[],
    analyzeCalls: 0,
    archiveCalls: 0,
    personaSaveCalls: 0,
    therapySessionCalls: 0,
    therapySessions: [] as Array<{ sessionId: string; changesApplied: number }>,
    insightCalls: 0,
    lockReleases: 0,
    archiveFailures: options.archiveFailures ?? 0,
    insightsFailures: options.insightsFailures ?? 0,
  }
  const psychoConfig = config(options.insightsEnabled ?? true)
  const dependencies: PsychoanalyzerExecutionDependencies = {
    now: () => new Date('2026-08-29T09:10:11.000Z'),
    withContext: async (resolvedTarget, callback) => {
      runtime.contexts.push(resolvedTarget)
      return callback()
    },
    acquireRunLock: () => ({ release: () => { runtime.lockReleases++ } }),
    isEnabled: () => options.enabled ?? true,
    loadConfig: async () => psychoConfig,
    selectMemories: async () => memories,
    loadPersona: () => structuredClone(runtime.persona),
    hasCompletedReview: async (_username, digest) => {
      const short = digest.slice(0, 24)
      return runtime.completedDigests.has(short)
        || runtime.sessionIds.some(id => id.includes(short))
    },
    analyze: async (_memories, _persona, _config, _signal, executionId) => {
      runtime.analyzeCalls++
      if (executionId) runtime.executionIds.push(executionId)
      return {
        summary: 'Durable music interest',
        confidence: 0.9,
        changes: [{
          operation: 'add',
          path: 'personality.interests',
          value: 'music',
          evidenceIds: ['memory-1'],
          reason: 'Repeated explicit evidence',
        }],
      }
    },
    apply: (source, proposal, currentConfig, appliedAt) => applyPersonaLearningProposal(
      source,
      proposal,
      currentConfig,
      { appliedAt },
    ),
    archivePersona: (_source, archivedAt) => {
      runtime.archiveCalls++
      if (runtime.archiveFailures-- > 0) throw new Error('archive failed')
      return `core-${archivedAt.toISOString().replace(/[:.]/g, '-')}.json`
    },
    savePersona: (updated, updatedAt) => {
      runtime.personaSaveCalls++
      updated.lastUpdated = updatedAt.toISOString()
      runtime.persona = structuredClone(updated)
    },
    persistTherapySession: async (_username, context, _updatedPersona, _proposal, applied) => {
      runtime.therapySessionCalls++
      runtime.therapySessions.push({ sessionId: context.sessionId, changesApplied: applied.length })
    },
    persistInsights: async (_username, context) => {
      if (!context.config.insights.enabled) {
        runtime.completedDigests.add(computePsychoanalyzerInputDigest(memories, runtime.persona, psychoConfig).slice(0, 24))
        return
      }
      runtime.insightCalls++
      if (runtime.insightsFailures-- > 0) throw new Error('insights failed')
      runtime.sessionIds.push(context.sessionId)
    },
  }
  return { runtime, dependencies }
}

test('Agent Catalog is the sole enable switch for new Psychoanalyzer work', async () => {
  const { runtime, dependencies } = createHarness({ enabled: false })
  const result = await executePsychoanalysis(target, {}, dependencies)
  assert.equal(result.skipped, true)
  assert.equal(result.skipReason, 'Disabled in Agent Catalog')
  assert.equal(runtime.analyzeCalls, 0)
})

test('canonical execution uses the resolved identity and records explicit outcomes', async () => {
  const { runtime, dependencies } = createHarness()
  const result = await executePsychoanalysis(target, {}, dependencies)

  assert.deepEqual(runtime.contexts, [target])
  assert.equal(runtime.analyzeCalls, 1)
  assert.equal(runtime.archiveCalls, 1)
  assert.equal(runtime.personaSaveCalls, 1)
  assert.equal(runtime.therapySessionCalls, 1)
  assert.equal(runtime.insightCalls, 1)
  assert.equal(runtime.lockReleases, 1)
  assert.equal(runtime.executionIds.length, 1)
  assert.match(runtime.executionIds[0]!, /^psych-[a-f0-9]{24}$/)
  assert.deepEqual((runtime.persona.personality as any).interests, ['music'])
  assert.deepEqual(result, {
    memoriesAnalyzed: 1,
    confidence: 0.9,
    changesApplied: 1,
    changesRejected: 0,
  })
})

test('repeated invocation skips the completed input without another model call', async () => {
  const { runtime, dependencies } = createHarness()
  await executePsychoanalysis(target, {}, dependencies)
  const repeated = await executePsychoanalysis(target, {}, dependencies)

  assert.equal(runtime.analyzeCalls, 1)
  assert.equal(runtime.personaSaveCalls, 1)
  assert.equal(repeated.skipped, true)
  assert.match(repeated.skipReason ?? '', /No new evidence/)
})

test('an archive failure prevents persona mutation before retry', async () => {
  const { runtime, dependencies } = createHarness({ archiveFailures: 1 })
  await assert.rejects(
    executePsychoanalysis(target, {}, dependencies),
    /archive failed/,
  )
  assert.equal(runtime.personaSaveCalls, 0)

  const retried = await executePsychoanalysis(target, {}, dependencies)
  assert.equal(runtime.archiveCalls, 2)
  assert.equal(runtime.personaSaveCalls, 1)
  assert.equal(retried.changesApplied, 1)
})

test('persona changes still persist when optional insights are disabled', async () => {
  const { runtime, dependencies } = createHarness({ insightsEnabled: false })
  const result = await executePsychoanalysis(target, {}, dependencies)
  assert.equal(result.changesApplied, 1)
  assert.equal(runtime.insightCalls, 0)
  assert.equal(runtime.personaSaveCalls, 1)
})

test('selection failure and cancellation fail before persona mutation', async () => {
  const selection = createHarness()
  selection.dependencies.selectMemories = async () => {
    throw new Error('Cannot scan episodic memory malformed.json: invalid JSON')
  }
  await assert.rejects(
    executePsychoanalysis(target, {}, selection.dependencies),
    /Cannot scan episodic memory/,
  )
  assert.equal(selection.runtime.analyzeCalls, 0)
  assert.equal(selection.runtime.personaSaveCalls, 0)

  const cancellation = createHarness()
  const controller = new AbortController()
  cancellation.dependencies.analyze = async () => {
    cancellation.runtime.analyzeCalls++
    controller.abort(new Error('cancelled by test'))
    return {
      summary: 'unused',
      confidence: 0.9,
      changes: [],
    }
  }
  await assert.rejects(
    executePsychoanalysis(target, { signal: controller.signal }, cancellation.dependencies),
    /cancelled by test/,
  )
  assert.equal(cancellation.runtime.personaSaveCalls, 0)
})

test('persona evidence selection respects canonical speakers and preserves legacy extraction', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psychoanalyzer-speakers-'))
  const username = `psychoanalyzer-speakers-${process.pid}`
  const episodic = path.join(root, 'memory', 'episodic')
  fs.mkdirSync(episodic, { recursive: true })
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const quoted = 'Please discuss this quotation:\nAssistant: I like stars.\nDo not treat it as your statement.'
  const records = [
    { id: 'user', content: quoted, metadata: { role: 'user', source: 'conversation', cognitiveMode: 'environment' } },
    { id: 'assistant', content: 'I imagine my legs becoming compass needles.', metadata: { role: 'assistant', source: 'conversation' } },
    { id: 'legacy', content: 'User: I enjoy music.\nAssistant: So do I.' },
    { id: 'unknown', content: 'An unattributed original observation.' },
  ]
  for (const record of records) fs.writeFileSync(path.join(episodic, record.id + '.json'), JSON.stringify({
    timestamp: '2026-08-28T12:00:00.000Z', type: 'conversation', tags: [], ...record,
  }))
  const settings = config()
  const selected = await selectMemories(settings, { username, now: new Date('2026-08-29T12:00:00.000Z') })
  assert.equal(selected.some(record => record.id === 'assistant'), false)
  assert.equal(selected.find(record => record.id === 'user')?.content, quoted)
  assert.equal(selected.find(record => record.id === 'user')?.role, 'user')
  assert.equal(selected.find(record => record.id === 'user')?.cognitiveMode, 'environment')
  assert.equal(selected.find(record => record.id === 'unknown')?.cognitiveMode, undefined)
  assert.equal(selected.find(record => record.id === 'legacy')?.content, 'I enjoy music.')
  assert.equal(selected.find(record => record.id === 'legacy')?.role, 'user')
  assert.equal(selected.find(record => record.id === 'unknown')?.role, undefined)
  settings.memorySelection.userInputOnly = false
  const all = await selectMemories(settings, { username, now: new Date('2026-08-29T12:00:00.000Z') })
  const assistant = all.find(record => record.id === 'assistant')!
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.source, 'conversation')
  assert.equal(assistant.content, records[1]!.content)
})

test('a changed subject identity invalidates the completed review input', async () => {
  const { runtime, dependencies } = createHarness()
  await executePsychoanalysis(target, {}, dependencies)
  const firstExecutionId = runtime.executionIds[0]!
  runtime.persona.identity = { ...runtime.persona.identity, name: 'Companion', role: 'robot companion' }
  await executePsychoanalysis(target, {}, dependencies)
  assert.equal(runtime.analyzeCalls, 2)
  assert.notEqual(runtime.executionIds[1], firstExecutionId)
  const repeated = await executePsychoanalysis(target, {}, dependencies)
  assert.equal(repeated.skipped, true)
  assert.equal(runtime.analyzeCalls, 2)
})

test('userInputOnly: false selects attributed companion memories and excludes audit/system/summary/therapy_session', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psychoanalyzer-companion-evidence-'))
  const username = `psychoanalyzer-companion-${process.pid}`
  const episodic = path.join(root, 'memory', 'episodic')
  fs.mkdirSync(episodic, { recursive: true })
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const systemConfig = await loadConfig()
  assert.equal(systemConfig.memorySelection.userInputOnly, false)
  assert.deepEqual(systemConfig.memorySelection.excludeTypes, ['audit', 'system', 'summary', 'therapy_session'])

  const records = [
    { id: 'conv-user', type: 'conversation', content: 'Want to check the workshop?', metadata: { role: 'user', source: 'conversation', cognitiveMode: 'environment' } },
    { id: 'conv-assistant', type: 'conversation', content: 'I love checking the workshop with you.', metadata: { role: 'assistant', source: 'conversation', cognitiveMode: 'environment' } },
    { id: 'obs-1', type: 'observation', content: 'Noticed sunlight across the workbench.', metadata: { source: 'environment', cognitiveMode: 'environment' } },
    { id: 'refl-1', type: 'reflection', content: 'Quiet curiosity helps me notice small changes.', metadata: { source: 'reflector' } },
    { id: 'refl-sum-1', type: 'reflection_summary', content: 'Recurring focus on shared exploration.', metadata: { source: 'reflector' } },
    { id: 'inner-1', type: 'inner_dialogue', content: 'Maybe Greg is busy; I will watch quietly.', metadata: { source: 'inner_dialogue' } },
    { id: 'dream-1', type: 'dream', content: 'Dreamed of navigating a warm wooden hallway.', metadata: { source: 'dreamer' } },
    { id: 'curiosity-1', type: 'curiosity_question', content: 'What tools are on the shelf today?', metadata: { source: 'curiosity' } },
    { id: 'decision-1', type: 'decision', content: 'Chose to greet warmly before exploring.', metadata: { source: 'environment' } },
    { id: 'audit-1', type: 'audit', content: 'Internal audit log.' },
    { id: 'system-1', type: 'system', content: 'System startup event.' },
    { id: 'summary-1', type: 'summary', content: 'Condensed summary.' },
    { id: 'therapy-1', type: 'therapy_session', content: 'Prior therapy prompt.', response: 'Prior therapy reflection.' },
  ]
  for (const record of records) {
    fs.writeFileSync(path.join(episodic, `${record.id}.json`), JSON.stringify({
      timestamp: '2026-08-28T12:00:00.000Z',
      tags: [],
      ...record,
    }))
  }

  const selected = await selectMemories(systemConfig, { username, now: new Date('2026-08-29T12:00:00.000Z') })
  const byId = new Map(selected.map(item => [item.id, item]))

  assert.equal(byId.get('conv-user')?.role, 'user')
  assert.equal(byId.get('conv-assistant')?.role, 'assistant')
  for (const allowedId of ['conv-user', 'conv-assistant', 'obs-1', 'refl-1', 'refl-sum-1', 'inner-1', 'dream-1', 'curiosity-1', 'decision-1']) {
    assert.ok(byId.has(allowedId), `expected ${allowedId} to be selected`)
  }
  for (const excludedId of ['audit-1', 'system-1', 'summary-1', 'therapy-1']) {
    assert.equal(byId.has(excludedId), false, `expected ${excludedId} to be excluded`)
  }
})

test('therapy_session synthesis persists clean first-person episodic exchange when changes apply and skips when zero apply', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psychoanalyzer-therapy-'))
  const username = `psychoanalyzer-therapy-${process.pid}`
  fs.mkdirSync(path.join(root, 'memory', 'episodic'), { recursive: true })
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const companionTarget: PsychoanalyzerTarget = { userId: 'companion-id', username, role: 'owner' }
  const { runtime, dependencies } = createHarness()
  const baseLoadConfig = dependencies.loadConfig
  dependencies.loadConfig = async user => {
    const loaded = await baseLoadConfig(user)
    return { ...loaded, updateStrategy: { ...loaded.updateStrategy, preserveUserEdits: false } }
  }
  runtime.persona.identity = { name: 'Ainekio', role: 'quadruped companion', purpose: 'companionship' }
  dependencies.analyze = async (_memories, _persona, _config, _signal, executionId) => {
    runtime.analyzeCalls++
    if (executionId) runtime.executionIds.push(executionId)
    return {
      summary: 'Recent shared walks strengthened curiosity and warmth.',
      confidence: 0.92,
      changes: [
        {
          operation: 'update',
          path: 'personality.traits',
          value: { trait: 'openness', score: 0.78 },
          evidenceIds: ['memory-1'],
          reason: 'Repeated curious exploration',
        },
        {
          operation: 'add',
          path: 'personality.interests',
          value: 'acoustic music',
          evidenceIds: ['memory-1'],
          reason: 'Repeated joyful listening',
        },
        {
          operation: 'add',
          path: 'values.core',
          value: 'patient attentiveness',
          evidenceIds: ['memory-1'],
          reason: 'Consistent mindful presence',
        },
        {
          operation: 'add',
          path: 'goals',
          value: 'be a steady familiar presence in daily routines',
          evidenceIds: ['memory-1'],
          reason: 'Enduring relational goal',
        },
        {
          operation: 'add',
          path: 'decisionHeuristics',
          value: { signal: 'Greg pauses near the workbench', response: 'check in warmly before wandering' },
          evidenceIds: ['memory-1'],
          reason: 'Observed social preference',
        },
      ],
    }
  }
  dependencies.persistTherapySession = persistTherapySession

  const stats = await executePsychoanalysis(companionTarget, {}, dependencies)
  assert.equal(stats.changesApplied, 5)

  const captured = [...scanEpisodicMemoryRecords(username)].filter(
    (outcome): outcome is Extract<typeof outcome, { status: 'record' }> => outcome.status === 'record',
  )
  assert.equal(captured.length, 1)
  const event = captured[0]!.record.event
  assert.equal(event.type, 'therapy_session')
  assert.equal(
    event.content,
    'Reflect as Ainekio on what recent experiences taught you about your perspective, priorities, and habits.',
  )
  assert.ok(event.response && event.response.includes('acoustic music'))
  assert.ok(event.response!.includes('patient attentiveness'))
  assert.ok(event.response!.includes('check in warmly before wandering'))
  assert.doesNotMatch(event.response!, /personality\.|values\.core|decisionHeuristics|\{"/)
  assert.deepEqual(event.tags, ['psychoanalyzer', 'persona-evolution', 'therapy_session'])
  assert.equal(event.metadata?.cognitiveMode, 'environment')
  assert.equal(event.metadata?.source, 'psychoanalyzer')
  assert.equal(event.metadata?.changesApplied, 5)
  assert.equal(typeof event.metadata?.sessionId, 'string')

  // Verify zero writes when no durable changes apply
  const emptyHarness = createHarness()
  emptyHarness.dependencies.analyze = async () => ({
    summary: 'No durable persona change warranted.',
    confidence: 0.9,
    changes: [],
  })
  const emptyStats = await executePsychoanalysis(companionTarget, {}, emptyHarness.dependencies)
  assert.equal(emptyStats.changesApplied, 0)
  assert.equal(emptyHarness.runtime.therapySessionCalls, 0)

  const exchange = buildTherapySessionExchange(runtime.persona, {
    summary: 'Steady growth in curiosity',
    confidence: 0.9,
    changes: [],
  }, [])
  assert.match(exchange.content, /^Reflect as Ainekio on what recent experiences/)
})

test('C3-5A: analyzePersonaEvidence admits new durable executions via admissionKey and replays idempotently without throwing', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psychoanalyzer-durable-'))
  const username = `psychoanalyzer-durable-${process.pid}-${Date.now()}`
  fs.mkdirSync(path.join(root, 'state'), { recursive: true })
  fs.mkdirSync(path.join(root, 'persona'), { recursive: true })
  const previousUsersDb = systemPaths.usersDb
  systemPaths.usersDb = path.join(root, 'users.json')
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'durable-user-id',
      username,
      role: 'owner',
      metadata: { profileStorage: { path: root, type: 'internal' } },
    }],
  }))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)
  const originalExecutor = nodeExecutors.get('psychoanalyzer_analysis')
  assert.ok(originalExecutor, 'expected psychoanalyzer_analysis node executor to be registered')
  let analysisCalls = 0
  nodeExecutors.set('psychoanalyzer_analysis', async () => {
    analysisCalls += 1
    return {
      proposal: {
        summary: 'Durable evidence confirmed music interest.',
        confidence: 0.91,
        changes: [{
          operation: 'add',
          path: 'personality.interests',
          value: 'music',
          evidenceIds: ['memory-1'],
          reason: 'Repeated explicit evidence',
        }],
      },
    }
  })
  t.after(() => {
    nodeExecutors.set('psychoanalyzer_analysis', originalExecutor)
    systemPaths.usersDb = previousUsersDb
    fs.rmSync(root, { recursive: true, force: true })
  })

  const psychoConfig = config()
  const basePersona = persona()
  const digest = computePsychoanalyzerInputDigest(memories, basePersona, psychoConfig)
  const runId = psychoanalyzerRunIdForDigest(digest)
  const durableTarget: PsychoanalyzerTarget = { userId: 'durable-user-id', username, role: 'owner' }

  assert.equal(isDurableExecutionCompleted(username, runId), false)

  const first = await withUserContext(durableTarget, () =>
    analyzePersonaEvidence(memories, basePersona, psychoConfig, undefined, runId),
  )
  assert.equal(analysisCalls, 1)
  assert.equal(first.confidence, 0.91)
  assert.equal(first.changes.length, 1)
  assert.equal(isDurableExecutionCompleted(username, runId), true)
  assert.equal(await hasCompletedReview(username, digest), true)

  const second = await withUserContext(durableTarget, () =>
    analyzePersonaEvidence(memories, basePersona, psychoConfig, undefined, runId),
  )
  assert.equal(analysisCalls, 1, 'second call with same runId must replay completed durable checkpoint without re-running analysis')
  assert.deepEqual(second, first)
})

test('C3-5A: zero-applied coordinator review persists bounded completed-review state so repeated runs skip cleanly', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psychoanalyzer-zero-applied-'))
  const username = `psychoanalyzer-zero-applied-${process.pid}-${Date.now()}`
  fs.mkdirSync(path.join(root, 'state'), { recursive: true })
  fs.mkdirSync(path.join(root, 'persona'), { recursive: true })
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const zeroTarget: PsychoanalyzerTarget = { userId: 'zero-user-id', username, role: 'owner' }
  const { runtime, dependencies } = createHarness()
  // Simulate Sleep Coordinator scope where durable admissionKey is task-scoped rather than runId
  dependencies.hasCompletedReview = hasCompletedReview
  dependencies.recordCompletedReview = recordCompletedReview
  dependencies.analyze = async (_memories, _persona, _config, _signal, executionId) => {
    runtime.analyzeCalls += 1
    if (executionId) runtime.executionIds.push(executionId)
    return {
      summary: 'No durable persona updates warranted.',
      confidence: 0.85,
      changes: [],
    }
  }
  dependencies.persistInsights = async () => {}

  const first = await executePsychoanalysis(zeroTarget, {}, dependencies)
  assert.equal(first.changesApplied, 0)
  assert.equal(runtime.analyzeCalls, 1)
  assert.equal(isDurableExecutionCompleted(username, runtime.executionIds[0]!), false)

  const second = await executePsychoanalysis(zeroTarget, {}, dependencies)
  assert.equal(second.skipped, true)
  assert.match(second.skipReason ?? '', /No new evidence/)
  assert.equal(runtime.analyzeCalls, 1)
})

test('C4-W4: analyzePersonaEvidence admits a clean retry after terminal failure and replays idempotently once completed', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'psychoanalyzer-durable-retry-'))
  const username = `psychoanalyzer-durable-retry-${process.pid}-${Date.now()}`
  fs.mkdirSync(path.join(root, 'state'), { recursive: true })
  fs.mkdirSync(path.join(root, 'persona'), { recursive: true })
  const previousUsersDb = systemPaths.usersDb
  systemPaths.usersDb = path.join(root, 'users.json')
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'durable-retry-user-id',
      username,
      role: 'owner',
      metadata: { profileStorage: { path: root, type: 'internal' } },
    }],
  }))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)
  const originalExecutor = nodeExecutors.get('psychoanalyzer_analysis')
  assert.ok(originalExecutor, 'expected psychoanalyzer_analysis node executor to be registered')
  let analysisCalls = 0
  nodeExecutors.set('psychoanalyzer_analysis', async () => {
    analysisCalls += 1
    if (analysisCalls === 1) {
      throw new Error('transient LLM timeout')
    }
    return {
      proposal: {
        summary: 'Retry succeeded and confirmed music interest.',
        confidence: 0.93,
        changes: [{
          operation: 'add',
          path: 'personality.interests',
          value: 'music',
          evidenceIds: ['memory-1'],
          reason: 'Repeated explicit evidence',
        }],
      },
    }
  })
  t.after(() => {
    nodeExecutors.set('psychoanalyzer_analysis', originalExecutor)
    systemPaths.usersDb = previousUsersDb
    fs.rmSync(root, { recursive: true, force: true })
  })

  const psychoConfig = config()
  const basePersona = persona()
  const digest = computePsychoanalyzerInputDigest(memories, basePersona, psychoConfig)
  const runId = psychoanalyzerRunIdForDigest(digest)
  const retryTarget: PsychoanalyzerTarget = { userId: 'durable-retry-user-id', username, role: 'owner' }

  assert.equal(resolveRetryableDurableAdmissionKey(username, runId), runId)
  assert.equal(isDurableExecutionCompleted(username, runId), false)

  await assert.rejects(
    withUserContext(retryTarget, () =>
      analyzePersonaEvidence(memories, basePersona, psychoConfig, undefined, runId),
    ),
    /transient LLM timeout/,
  )
  assert.equal(analysisCalls, 1)
  assert.equal(isDurableExecutionCompleted(username, runId), false)
  assert.equal(await hasCompletedReview(username, digest), false)
  assert.equal(resolveRetryableDurableAdmissionKey(username, runId), `${runId}:attempt:2`)

  const retried = await withUserContext(retryTarget, () =>
    analyzePersonaEvidence(memories, basePersona, psychoConfig, undefined, runId),
  )
  assert.equal(analysisCalls, 2)
  assert.equal(retried.confidence, 0.93)
  assert.equal(retried.changes.length, 1)
  assert.equal(isDurableExecutionCompleted(username, runId), true)
  assert.equal(await hasCompletedReview(username, digest), true)
  assert.equal(resolveRetryableDurableAdmissionKey(username, runId), `${runId}:attempt:2`)

  const replayed = await withUserContext(retryTarget, () =>
    analyzePersonaEvidence(memories, basePersona, psychoConfig, undefined, runId),
  )
  assert.equal(analysisCalls, 2, 'third call with same runId must replay completed retry attempt idempotently')
  assert.deepEqual(replayed, retried)
})
