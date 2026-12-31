import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-training-curator-'))
process.env.METAHUMAN_ROOT = root
globalThis.fetch = async () => { throw new Error('Curator graph test must not call a real model') }
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../../system/audit.js')
setAuditEnabled(false)
const { validateSvelteFlowGraph } = await import('../../graph/cognitive-graph-schema.js')
const { ExecutionCheckpointer } = await import('../../durable-execution/checkpointer.js')
const { executionDefinition } = await import('../../durable-execution/graph-contract.js')
const { openExecutionStore } = await import('../../durable-execution/storage.js')
const {
  readEnvironmentTrainingBank,
  readEnvironmentTrainingProposal,
  refreshEnvironmentTrainingBank,
} = await import('../../training/environment-training-bank.js')
const { executeGraph } = await import('../../graph/graph-executor.js')
const { nodeExecutors } = await import('../index.js')
const { environmentTrainingReviewSaveNode } = await import('./training-review.node.js')
const { EXECUTION_OBSERVATION_ENCODING } = await import('../../durable-execution/execution-context-helpers.js')
after(() => { eventBus.disconnect(); fs.rmSync(root, { recursive: true, force: true }) })

test('curator LLM call runs through graph and saves a proposal from original input and evidence', async () => {
  const curatorGraph = validateSvelteFlowGraph(JSON.parse(fs.readFileSync(
    path.resolve(import.meta.dirname, '../../../../../etc/cognitive-graphs/environment-training-curator-mode.json'), 'utf8')))
  const envGraph = validateSvelteFlowGraph({
    version: '1.0',
    format: 'svelte-flow',
    scheduler: {
      version: 1,
      activation: 'demand',
      skippedState: 'explicit',
      sideEffectOrder: 'serial-topological',
      maxLoopIterations: 0,
    },
    cognitiveMode: 'environment',
    name: 'Curator Source Fixture',
    nodes: [
      {
        id: 'fast-triage',
        type: 'llmNode',
        position: { x: 0, y: 0 },
        data: {
          label: 'Fast Triage',
          nodeType: 'orchestrator_llm',
          properties: { outputContract: 'slim_triage' },
          activation: { mode: 'always' },
        },
      },
      {
        id: 'fast-one-shot',
        type: 'llmNode',
        position: { x: 300, y: 0 },
        data: {
          label: 'Fast One Shot',
          nodeType: 'model_router',
          properties: { role: 'environmentActionSelector' },
          activation: { mode: 'always' },
        },
      },
    ],
    edges: [],
  })
  const envDefinition = executionDefinition(envGraph)
  const username = 'curator-fixture'
  const store = openExecutionStore(username)
  const originalMessage = 'Please wave.'
  const source = store.enter(username, envDefinition, 'original-request', {
    graph: envGraph, context: { userMessage: originalMessage,
      userMessageEntry: { role: 'user', content: originalMessage, timestamp: '2026-10-25T12:00:00Z' },
      providerConfiguration: { privateToken: 'never-send-to-curator' } },
  })
  const lease = store.claim(source.executionId, envDefinition)
  const saver = new ExecutionCheckpointer(store, lease)
  const now = Date.parse('2026-10-25T12:00:00Z')
  const triageEntries = [
    ['fast-triage', {
      nodeId: 'fast-triage', status: 'completed', startTime: now, endTime: now + 1,
      inputs: { message: originalMessage },
      outputs: {
        raw: '{"route":"one_shot_action","needsMemory":false,"needsToolUse":false}',
        modelMessages: [
          { role: 'system', content: 'Original routing instructions' },
          { role: 'user', content: 'Current user message: Please wave.' },
        ],
      },
    }],
  ]
  const firstConfig = await saver.put({ configurable: { thread_id: source.executionId, checkpoint_ns: '' } }, {
    v: 4, id: randomUUID(), ts: new Date(now).toISOString(),
    channel_values: { nodeEntries: triageEntries }, channel_versions: {}, versions_seen: {},
  }, { source: 'loop', step: 0, parents: {} })
  await saver.putWrites(firstConfig, [['nodeEntries', triageEntries], ['counts', { 'fast-triage': 1 }]], 'first')

  const taskEntries = [
    ['fast-one-shot', {
      nodeId: 'fast-one-shot', status: 'completed', startTime: now + 2, endTime: now + 3,
      inputs: {
        messages: [
          { role: 'system', content: 'Original task instructions' },
          { role: 'user', content: '{"currentInstruction":"Please wave."}' },
        ],
      },
      outputs: { response: '{"delegatePlanning":true}' },
    }],
  ]
  const secondConfig = await saver.put(firstConfig, {
    v: 4, id: randomUUID(), ts: new Date(now + 3).toISOString(),
    channel_values: { nodeEntries: taskEntries }, channel_versions: {}, versions_seen: {},
  }, { source: 'loop', step: 1, parents: {} })
  await saver.putWrites(secondConfig, [['nodeEntries', taskEntries], ['counts', { 'fast-triage': 1, 'fast-one-shot': 1 }]], 'second')

  await refreshEnvironmentTrainingBank(store, username, envGraph)
  const savedCandidates = readEnvironmentTrainingBank(username).candidates
  const candidate = savedCandidates.find(item => item.specialist === 'intent')!
  const taskCandidate = savedCandidates.find(item => item.specialist === 'task')!
  assert.ok(candidate)
  assert.ok(taskCandidate)

  store.db.transaction(() => store.commitTransition(source.executionId, 'task', {
    transitionId: 'task', task: { executionId: source.executionId, objectiveId: 'wave-objective',
      objective: 'Wave at the person.', instruction: originalMessage, source: 'user',
      completionCriteria: 'The selected gesture has been performed.',
      decision: { outcome: 'incomplete', objectiveComplete: false, reason: 'Only acceptance is recorded.',
        requiredCompletionBasis: 'action_result' }, selectedAction: { type: 'requestMotion', description: 'wave' },
      actionId: 'wave-action', actionStatus: 'accepted', feedback: null, baselineFrame: null,
      updatedAt: '2026-10-25T12:00:00Z' },
  }))()
  store.appendEvent(source.executionId, { eventId: 'wave-accepted', kind: 'action_accepted', actionId: 'wave-action',
    payload: { state: 'accepted' } })
  store.appendEvent(source.executionId, { eventId: 'user-revision', kind: 'user_steering',
    payload: { userMessage: 'Wave with the other leg.',
      userMessageEntry: { role: 'user', content: 'Wave with the other leg.' } } })
  const observation = { frameId: 'result-frame', target: { identity: null,
    box: { x: .2, y: .3, width: .1, height: .2 }, uncertainty: 'Gesture not visually confirmed.' } }
  store.appendEvent(source.executionId, { eventId: 'visual-result', kind: 'work_result',
    payload: { effectId: 'visual-review', result: { state: 'completed',
      graphResults: [{ nodeId: 'vision', outputs: observation }] } } })
  store.cancel(source.executionId, { eventId: 'user-stop', kind: 'user_cancelled',
    payload: { reason: 'Stop the gesture.' } })
  store.close()
  const previous = nodeExecutors.get('model_router')!
  let modelMessages: unknown
  nodeExecutors.set('model_router', async inputs => {
    modelMessages = inputs.messages
    return { response: JSON.stringify({ verdict: 'correct', reason: 'The saved output selected the action route.' }) }
  })
  try {
    const state = await executeGraph(curatorGraph, { username, userId: username, cognitiveMode: 'environment',
      environmentTrainingReview: { bank: 'decision', candidateId: candidate.id } })
    assert.equal(state.status, 'completed', state.error?.stack)
    const messages = modelMessages as Array<{ role: string; content: string }>
    const prompt = curatorGraph.nodes.find(node => node.data.nodeType === 'environment_training_review_input')?.data.properties?.systemPrompt
    assert.deepEqual(messages[0], { role: 'system', content: prompt }, 'Review instructions remain unchanged')
    const supplied = JSON.parse(messages[1].content)
    assert.deepEqual(supplied.decisionIdentity,
      { id: candidate.id, sourceDigest: candidate.sourceDigest, executionId: source.executionId })
    assert.deepEqual(supplied.originalInput, { system: candidate.system, user: candidate.user })
    const evidence = supplied.executionEvidence
    assert.equal(evidence.trajectory.originalInput.userMessage, originalMessage)
    assert.equal(evidence.trajectory.originalInput.userMessageEntry.role, 'user')
    assert.equal(evidence.trajectory.task.actionStatus, 'accepted')
    assert.equal(evidence.trajectory.task.decision.objectiveComplete, false)
    assert.equal(evidence.trajectory.status, 'cancelled')
    assert.equal(evidence.trajectory.observationEncoding, EXECUTION_OBSERVATION_ENCODING)
    assert.deepEqual(evidence.trajectory.events.map((event: any) => event.eventId),
      ['wave-accepted', 'user-revision', 'visual-result', 'user-stop'])
    assert.equal(evidence.trajectory.events[0].actionId, 'wave-action')
    assert.equal(evidence.trajectory.events[1].payload.userMessage, 'Wave with the other leg.')
    assert.deepEqual(evidence.trajectory.events[2].payload.result.graphResults[0].outputs, observation)
    assert.deepEqual(new Set(evidence.trajectory.decisions.map((decision: any) => decision.id)),
      new Set([candidate.id, taskCandidate.id]), 'Both recorded decisions in the episode remain visible')
    assert.match(evidence.scope, /does not automatically attribute/)
    assert.doesNotMatch(messages[1].content, /privateToken|never-send-to-curator/)
    assert.equal(readEnvironmentTrainingProposal(username, 'decision', candidate.id)?.verdict, 'correct')

    // M8: review save node rejects non-object JSON and mismatched bank/candidateId
    await assert.rejects(
      environmentTrainingReviewSaveNode.execute(
        { bank: 'decision', candidateId: taskCandidate.id, sourceDigest: candidate.sourceDigest, response: '{"verdict":"correct","reason":"ok"}' },
        { username, environmentTrainingReview: { bank: 'decision', candidateId: candidate.id } },
        {},
      ),
      /identity does not match/,
    )
    await assert.rejects(
      environmentTrainingReviewSaveNode.execute(
        { bank: 'other', candidateId: candidate.id, sourceDigest: candidate.sourceDigest, response: '{"verdict":"correct","reason":"ok"}' },
        { username, environmentTrainingReview: { bank: 'decision', candidateId: candidate.id } },
        {},
      ),
      /identity does not match/,
    )
    for (const badJson of ['null', '[]', '"string"', '123']) {
      await assert.rejects(
        environmentTrainingReviewSaveNode.execute(
          { bank: 'decision', candidateId: candidate.id, sourceDigest: candidate.sourceDigest, response: badJson },
          { username, environmentTrainingReview: { bank: 'decision', candidateId: candidate.id } },
          {},
        ),
        /incomplete review/,
      )
    }
  } finally { nodeExecutors.set('model_router', previous) }
})
