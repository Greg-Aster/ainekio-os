import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  parseDesireCandidates,
  parseReinforcementResponse,
  validateCandidateSources,
} from '@metahuman/core'
import { encrypt, initializeEncryption, lockProfile } from '@metahuman/core/encryption'
import { registerProfileStorageConfigGetter } from '@metahuman/core/path-builder'
import { getProfileStorageConfig } from '@metahuman/core/users'
import {
  filterFreshGeneratorInputs,
  formatAgencyReview,
  gatherInputs,
  parseDesireGeneratorArgs,
  selectRecentUserRequests,
  selectUniqueDesireCandidates,
} from './core.js'

const ROOT = path.resolve(import.meta.dirname, '../../..')

function readDesireGeneratorSources(): string {
  const files = ['core.ts', 'inputs.ts', 'inputs-freshness.ts', 'graph-runner.ts', 'nurture.ts', 'types.ts']
  return files
    .map(file => fs.readFileSync(path.join(ROOT, 'brain/agents/desire-generator', file), 'utf8'))
    .join('\n')
}

test('generator model contracts fail closed while accepting an intentional empty result', () => {
  assert.deepEqual(parseDesireCandidates('[]'), [])
  const candidates = parseDesireCandidates(JSON.stringify([{
    title: 'Review notes',
    description: 'Review the current notes',
    reason: 'A goal requires it',
    source: 'persona_goal',
    sourceId: 'goal-1',
    risk: 'none',
    suggestedAction: 'Read the notes',
    outcomeKey: 'summarize_notes', completionCriteria: 'A report summarizes the notes with references',
  }]))
  assert.equal(candidates[0].source, 'persona_goal')
  assert.throws(() => parseDesireCandidates('not json'), /not valid JSON/)
  assert.throws(
    () => parseDesireCandidates('[{"title":"Incomplete"}]'),
    /missing required typed fields/,
  )
})

test('reinforcement decisions must use exact desire and evidence identifiers', () => {
  assert.deepEqual(
    parseReinforcementResponse(
      '{"desire-1":{"targetStrength":0.8,"reason":"Recent work supports it","evidenceIds":["task:task-1"]}}',
      new Set(['desire-1']),
      new Set(['task:task-1']),
    ),
    [{ id: 'desire-1', targetStrength: 0.8, reason: 'Recent work supports it', evidenceIds: ['task:task-1'] }],
  )
  assert.throws(
    () => parseReinforcementResponse(
      '{"unknown":{"reason":"Guess","evidenceIds":["task:task-1"]}}',
      new Set(['desire-1']),
      new Set(['task:task-1']),
    ),
    /invalid/,
  )
  assert.deepEqual(
    parseReinforcementResponse(
      '{"desire-1":{"targetStrength":0.8,"reason":"A","evidenceIds":["task:task-1","task:task-1"]}}',
      new Set(['desire-1']),
      new Set(['task:task-1']),
    ),
    [{ id: 'desire-1', targetStrength: 0.8, reason: 'A', evidenceIds: ['task:task-1'] }],
  )
})

test('generator accepts only an explicit profile selector and rejects trigger overrides (C2)', () => {
  assert.deepEqual(parseDesireGeneratorArgs(['--username', 'profile-a'], {}), { username: 'profile-a' })
  assert.deepEqual(
    parseDesireGeneratorArgs([], { MH_TRIGGER_USERNAME: 'profile-a' }),
    { username: 'profile-a' },
  )
  assert.throws(
    () => parseDesireGeneratorArgs(['--username', 'profile-b'], { MH_TRIGGER_USERNAME: 'profile-a' }),
    /cannot override/,
  )
  assert.throws(
    () => parseDesireGeneratorArgs(['--username', 'profile-a', '--username', 'profile-a'], {}),
    /duplicate/,
  )
  assert.throws(
    () => parseDesireGeneratorArgs(['--username', '../victim'], {}),
    /Invalid username/,
  )
  assert.throws(() => parseDesireGeneratorArgs(['--single-user'], {}), /accepts only/)
})

test('equivalent outcomes deduplicate across active records and within one generated batch', () => {
  const candidate = parseDesireCandidates(JSON.stringify([{
    title: 'Review notes', description: 'Review notes', reason: 'A requested report',
    source: 'user_request', sourceId: 'request-1', risk: 'none', suggestedAction: 'Write a report',
    outcomeKey: 'summarize_notes', completionCriteria: 'A report references the notes',
  }]))[0]
  const paraphrase = { ...candidate, title: 'Make a briefing from the notes', sourceId: 'request-2' }
  const separate = { ...candidate, title: 'Check a route', outcomeKey: 'document_route', sourceId: 'request-3' }
  assert.deepEqual(selectUniqueDesireCandidates([candidate, paraphrase, separate], []), [candidate, separate])
  const existing = { ...candidate, id: 'existing', status: 'pending' as const, strength: 0.8 }
  assert.deepEqual(selectUniqueDesireCandidates([paraphrase, separate], [existing]), [separate])
  assert.equal(candidate.goalType, 'one_time')
  const recurringCandidate = parseDesireCandidates(JSON.stringify([{ ...candidate, goalType: 'recurring' }]))[0]
  assert.equal(recurringCandidate.goalType, 'recurring')
  assert.throws(() => parseDesireCandidates(JSON.stringify([{ ...candidate, completionCriteria: '' }])), /completion condition/)
  assert.throws(() => parseDesireCandidates(JSON.stringify(Array(6).fill(candidate))), /at most 5/)
})

test('generator rejects model candidates whose claimed source was not present', () => {
  const candidate = parseDesireCandidates(JSON.stringify([{
    title: 'Review notes', description: 'Review notes', reason: 'Important',
    source: 'persona_goal', risk: 'none', suggestedAction: 'Read',
    outcomeKey: 'summarize_notes', completionCriteria: 'A report summarizes the notes with references',
    sourceId: 'goal-1',
  }]))
  const inputs = {
    userRequests: [], personaGoals: [], urgentTasks: [], activeTasks: [], recentMemories: [], memoryPatterns: [],
    pendingCuriosityQuestions: [], recentReflections: [], recentDreams: [],
    currentTrustLevel: 'suggest', recentlyRejected: [], activeDesires: [],
  } as any
  assert.throws(() => validateCandidateSources(candidate, inputs), /no corresponding input/)
  inputs.personaGoals.push({ id: 'goal-1', goal: 'Review notes', status: 'active' })
  assert.equal(validateCandidateSources(candidate, inputs).length, 1)
})

test('generator scans episodic memories once via encryption-aware owner with explicit username (H1/C2)', () => {
  const source = readDesireGeneratorSources()
  const indexSource = fs.readFileSync(path.join(ROOT, 'brain/agents/desire-generator/index.ts'), 'utf8')
  assert.match(source, /scanEpisodicMemoryRecords\(username\)/)
  assert.equal(source.match(/function loadEpisodicDocuments\(username: string\)/g)?.length, 1)
  assert.doesNotMatch(source, /listEpisodicFiles\(/)
  assert.doesNotMatch(source, /fs\.readFile/)
  assert.doesNotMatch(source, /\bgetTargetUser\(\)/)
  assert.doesNotMatch(source, /\bidentifyDesires\b/)
  assert.doesNotMatch(indexSource, /\bidentifyDesires\b/)
  assert.doesNotMatch(source, /storageClient\.resolvePath/)
  assert.doesNotMatch(source, /username: 'default'/)
  assert.doesNotMatch(source, /singleUser/)
  assert.match(source, /submitDesireAgent\(\{/)
})

test('gatherInputs decrypts AES-256 episodic memories, reflections, and dreams in one pass and fails closed when locked (H1)', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-desire-gen-enc-'))
  const username = `desire_gen_enc_${process.pid}_${Date.now()}`
  const episodicDir = path.join(root, 'memory', 'episodic', '2026')
  fs.mkdirSync(episodicDir, { recursive: true })
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'encrypted', encryption: { type: 'aes256' } }
    : getProfileStorageConfig(candidate))
  const { key } = initializeEncryption(root, 'test-passphrase')
  t.after(() => {
    lockProfile(root)
    registerProfileStorageConfigGetter(getProfileStorageConfig)
    fs.rmSync(root, { recursive: true, force: true })
  })

  const nowIso = new Date().toISOString()
  const writeEncrypted = (filename: string, payload: Record<string, unknown>) => {
    fs.writeFileSync(
      path.join(episodicDir, `${filename}.json.enc`),
      JSON.stringify(encrypt(JSON.stringify(payload), key)),
    )
  }
  writeEncrypted('evt-obs', {
    id: 'evt-obs-1',
    type: 'observation',
    content: 'Encrypted memory about solar sensors',
    timestamp: nowIso,
    tags: ['hardware', 'sensors'],
  })
  writeEncrypted('evt-ref', {
    id: 'evt-ref-1',
    type: 'inner_dialogue',
    content: 'Encrypted reflection about battery telemetry',
    timestamp: nowIso,
    tags: ['idle-thought', 'hardware'],
  })
  writeEncrypted('evt-dream', {
    id: 'evt-dream-1',
    type: 'dream',
    content: 'Encrypted dream about autonomous navigation',
    timestamp: nowIso,
    tags: ['dream', 'navigation'],
  })

  const inputs = await gatherInputs(username, ['memory_pattern', 'reflection', 'dream'])
  assert.equal(inputs.recentMemories.length, 1)
  assert.equal(inputs.recentMemories[0].content, 'Encrypted memory about solar sensors')
  assert.equal(inputs.recentReflections.length, 1)
  assert.equal(inputs.recentReflections[0].content, 'Encrypted reflection about battery telemetry')
  assert.equal(inputs.recentDreams.length, 1)
  assert.equal(inputs.recentDreams[0].content, 'Encrypted dream about autonomous navigation')

  lockProfile(root)
  await assert.rejects(
    gatherInputs(username, ['memory_pattern', 'reflection', 'dream']),
    /locked/i,
  )
})

test('Desire Agent validates the complete model decision before committing storage changes', () => {
  const source = fs.readFileSync(path.join(ROOT, 'brain/agents/desire-generator/core.ts'), 'utf8')
  const start = source.indexOf('export async function generateDesiresForUser')
  const end = source.indexOf('// CLI Entry Point', start)
  const cycle = source.slice(start, end)
  const generationDecision = cycle.indexOf('await runDesireGenerationCycle(')
  const commit = cycle.indexOf('await applyNurtureDecisions(')
  assert.ok(generationDecision >= 0)
  assert.ok(commit > generationDecision)
  assert.match(cycle, /DECISION PHASE: all model output is obtained and validated before mutation/)
  assert.match(cycle, /COMMIT PHASE: apply only the complete, validated cycle decision/)
})

test('Desire Agent reads bounded stable user-request evidence only when it runs', () => {
  const messages = Array.from({ length: 25 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' as const : 'assistant' as const,
    content: `${index}: ${'x'.repeat(1_200)}`,
    timestamp: Date.UTC(2026, 0, index + 1),
    meta: index === 24 ? { idempotencyKey: 'conversation-request-24' } : undefined,
  }))
  const selected = selectRecentUserRequests(messages, 5)
  assert.equal(selected.length, 5)
  assert.equal(selected.at(-1)?.id, 'conversation-request-24')
  assert.deepEqual(selected.map(request => request.content), messages.filter(message => message.role === 'user').slice(-5).map(message => message.content))
  assert.deepEqual(selectRecentUserRequests(messages, 5), selected)
})

test('Agency Review narrative stays compact while operational detail remains in audit data', () => {
  const content = formatAgencyReview({
    reviewedAt: '2026-09-06T00:03:12.000Z',
    freshEvidenceCount: 2,
    evidenceBySource: { 'user requests': 1, 'curiosity questions': 1 },
    modelCalls: [{
      operation: 'reinforce',
      cognitiveMode: 'agent',
      role: 'persona',
      provider: 'ollama',
      model: 'qwen3.5:9b',
      modelId: 'ollama.qwen3.5:9b',
      latencyMs: 5_212,
      tokens: { prompt: 4_098, completion: 141, total: 4_239 },
    }],
    reinforced: [{
      desireId: 'desire-1',
      title: 'Understand the owner',
      previousStrength: 0.188779,
      newStrength: 0.268779,
      change: 0.08,
      reason: 'A recent explicit request directly supports it.',
      evidence: [{ source: 'user_request', sourceId: 'request-1', summary: 'Please learn this preference.' }],
    }],
    decayed: [{
      desireId: 'desire-2',
      title: 'Old idea',
      previousStrength: 0.2,
      newStrength: 0.1985,
      change: -0.0015,
      reason: 'No fresh reinforcing evidence.',
    }],
    archived: [],
    activated: [],
    created: [],
    candidatesRejectedAsDuplicates: 0,
    candidatesBlockedByCapacity: 0,
    generationSkippedReason: null,
  })

  assert.match(content, /2 new evidence items/)
  assert.match(content, /1 reinforced/)
  assert.ok(content.length < 400)
  assert.doesNotMatch(content, /qwen|4239|Please learn|Understand the owner|0\.1888/)
})

test('filterFreshGeneratorInputs prunes already-analyzed historical executions while retaining live and fresh-evidence executions', () => {
  const source = readDesireGeneratorSources()
  assert.match(source, /const retainedExecutionIds = new Set<string>\(\[/)
  assert.match(source, /executions: inputs\.operationalContext\.executions\.filter\(/)
})

test('parseDesireGeneratorArgs extracts Active Operator taskBrief from MH_TASK_PAYLOAD', () => {
  const brief = JSON.stringify({ instruction: 'Form a desire from the spotted yellow duck', reason: 'Idle curiosity' })
  assert.deepEqual(parseDesireGeneratorArgs([], {
    MH_TASK_PAYLOAD: JSON.stringify({ graphContext: { taskBrief: brief } }),
  }), { taskBrief: brief })
  assert.deepEqual(parseDesireGeneratorArgs(['--username', 'Ainekio'], {
    MH_TASK_PAYLOAD: JSON.stringify({ plannerDecision: { instruction: 'Inspect plant', reason: 'Curiosity' } }),
  }), { username: 'Ainekio', taskBrief: JSON.stringify({ instruction: 'Inspect plant', reason: 'Curiosity' }) })
})

test('Desire Generator excludes self-generated autonomous assistant utterances and autonomous execution retries from evidence', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-desire-gen-prov-'))
  const username = `desire_gen_prov_${process.pid}_${Date.now()}`
  const episodicDir = path.join(root, 'memory', 'episodic', '2026')
  fs.mkdirSync(episodicDir, { recursive: true })
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'internal' }
    : getProfileStorageConfig(candidate))
  t.after(() => {
    registerProfileStorageConfigGetter(getProfileStorageConfig)
    fs.rmSync(root, { recursive: true, force: true })
  })

  const nowIso = new Date().toISOString()
  fs.writeFileSync(path.join(episodicDir, 'evt-wakeup.json'), JSON.stringify({
    id: 'evt-wakeup-1',
    type: 'conversation',
    content: 'The scattered boxes look like they have stories to tell—want to investigate any of them together?',
    timestamp: nowIso,
    tags: [],
    metadata: {
      role: 'assistant',
      source: 'autonomy',
      dialogueSource: 'robot-wake-up',
      tags: ['robot-wake-up', 'autonomy-trigger'],
    },
  }))
  fs.writeFileSync(path.join(episodicDir, 'evt-progress.json'), JSON.stringify({
    id: 'evt-progress-1',
    type: 'conversation',
    content: 'Looking around here for your scattered boxes now.',
    timestamp: nowIso,
    tags: [],
    metadata: {
      role: 'assistant',
      origin: 'autonomy',
      source: 'autonomy',
      progressUpdate: true,
    },
  }))
  fs.writeFileSync(path.join(episodicDir, 'evt-human.json'), JSON.stringify({
    id: 'evt-human-1',
    type: 'conversation',
    content: 'My workstation is getting old and slow; I need to plan a replacement computer soon.',
    timestamp: nowIso,
    tags: ['computer', 'planning'],
    metadata: {
      role: 'user',
      origin: 'human',
      source: 'conversation',
    },
  }))

  const gathered = await gatherInputs(username, ['memory_pattern'])
  assert.deepEqual(gathered.recentMemories.map(m => m.id), ['evt-human-1'])

  const filteredRequests = selectRecentUserRequests([
    { role: 'user', content: 'Help me find social clubs nearby', timestamp: Date.now() - 2000 },
    { role: 'user', content: 'Synthetic autonomy probe', timestamp: Date.now() - 1000, meta: { origin: 'autonomy', source: 'autonomy' } },
  ])
  assert.equal(filteredRequests.length, 1)
  assert.equal(filteredRequests[0].content, 'Help me find social clubs nearby')

  const fresh = await filterFreshGeneratorInputs(username, {
    ...gathered,
    operationalContext: {
      readAt: nowIso,
      robotStatus: { readAt: nowIso, executions: [] } as any,
      capabilities: null,
      unavailableExecutionIds: [],
      freshEventReferences: [],
      executions: [
        {
          executionId: 'exec-auto-1',
          source: 'durable-execution',
          graph: 'Environment',
          status: 'completed',
          waitingReason: undefined,
          createdAt: 10,
          updatedAt: 20,
          cancelledAt: null,
          admittedInput: {
            userMessage: undefined,
            userMessageEntry: undefined,
            bodyEventDecision: undefined,
            autonomyDecision: { instruction: 'Explore room sectors' },
          },
          instructions: [{ nodeId: 'req', nodeType: 'environment_event_request', plannerDecision: { source: 'autonomy' } }],
          selections: [],
          task: { objectiveId: 'obj-auto-1', executionId: 'exec-auto-1', objective: 'Look around' } as any,
          events: [{ executionId: 'exec-auto-1', eventId: 'ev-auto-1', kind: 'physical_result', sequence: 1, createdAt: 15, payload: {} }],
        },
        {
          executionId: 'exec-user-1',
          source: 'durable-execution',
          graph: 'Environment',
          status: 'completed',
          waitingReason: undefined,
          createdAt: 30,
          updatedAt: 40,
          cancelledAt: null,
          admittedInput: {
            userMessage: 'Please wave hello',
            userMessageEntry: { role: 'user', content: 'Please wave hello' },
            bodyEventDecision: undefined,
            autonomyDecision: undefined,
          },
          instructions: [{ nodeId: 'u1', nodeType: 'user_input', message: 'Please wave hello' }],
          selections: [],
          task: { objectiveId: 'obj-user-1', executionId: 'exec-user-1', objective: 'Wave hello' } as any,
          events: [{ executionId: 'exec-user-1', eventId: 'ev-user-1', kind: 'physical_result', sequence: 1, createdAt: 35, payload: {} }],
        },
      ],
    },
  })
  assert.deepEqual(fresh.inputs.operationalContext?.freshEventReferences, [
    'operational:execution:exec-user-1:event:ev-user-1',
  ])
  assert.deepEqual(
    fresh.inputs.operationalContext?.executions.map(e => e.executionId),
    ['exec-user-1'],
  )
})

test('gatherInputs retains all linked memory executionIds without numeric slice caps', async t => {
  const source = fs.readFileSync(path.join(ROOT, 'brain/agents/desire-generator/core.ts'), 'utf8')
  assert.doesNotMatch(source, /MAX_HISTORICAL_EXECUTION_IDS/)

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-desire-gen-execs-'))
  const username = `desire_gen_execs_${process.pid}_${Date.now()}`
  const episodicDir = path.join(root, 'memory', 'episodic', '2026')
  fs.mkdirSync(episodicDir, { recursive: true })
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'internal' }
    : getProfileStorageConfig(candidate))
  t.after(() => {
    registerProfileStorageConfigGetter(getProfileStorageConfig)
    fs.rmSync(root, { recursive: true, force: true })
  })

  const expectedExecutionIds: string[] = []
  for (let idx = 0; idx < 12; idx += 1) {
    const executionId = `exec-linked-${idx}`
    expectedExecutionIds.push(executionId)
    const ts = new Date(Date.now() - idx * 60_000).toISOString()
    fs.writeFileSync(path.join(episodicDir, `evt-${idx}.json`), JSON.stringify({
      id: `evt-linked-${idx}`,
      type: 'conversation',
      content: `User request ${idx} linked to durable execution`,
      timestamp: ts,
      tags: ['linked'],
      metadata: {
        role: 'user',
        origin: 'human',
        source: 'conversation',
        executionId,
      },
    }))
  }

  const gathered = await gatherInputs(username, ['memory_pattern'])
  const requestedIds = new Set([
    ...(gathered.operationalContext?.executions.map(e => e.executionId) ?? []),
    ...(gathered.operationalContext?.unavailableExecutionIds ?? []),
  ])
  assert.equal(requestedIds.size, 12, 'all 12 linked historical executions must be requested without truncation')
  for (const id of expectedExecutionIds) {
    assert.ok(requestedIds.has(id), `expected linked execution ${id} to be preserved`)
  }
})
