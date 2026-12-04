import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerProfileStorageConfigGetter } from '@metahuman/core/path-builder'

import { applyPersonaLearningProposal, type PersonaCore } from '@metahuman/core'

import {
  computePsychoanalyzerInputDigest,
  executePsychoanalysis,
  selectMemories,
  parsePsychoanalyzerArgs,
  run,
  type PsychoanalyzerExecutionDependencies,
  type PsychoanalyzerMemory,
  type PsychoanalyzerTarget,
  type PsychoanalyzerConfig,
} from './core.js'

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
