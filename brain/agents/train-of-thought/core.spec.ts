import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_GRAPH_SCHEDULER,
  setAuditEnabled,
  type GraphExecutionState,
  type SvelteFlowGraph,
} from '@metahuman/core'
import {
  evaluateTrainOfThoughtGraph,
  parseTrainOfThoughtArgs,
  run,
  runTrainOfThought,
  type TrainOfThoughtDependencies,
} from './core.js'

setAuditEnabled(false)

const NOW = '2026-08-29T12:00:00.000Z'
const graph: SvelteFlowGraph = {
  version: '1.0',
  format: 'svelte-flow',
  name: 'test train',
  cognitiveMode: 'agent',
  scheduler: { ...DEFAULT_GRAPH_SCHEDULER },
  nodes: [
    { id: 'aggregate', type: 'cognitiveNode', position: { x: 0, y: 0 }, data: { label: 'aggregate', nodeType: 'thought_aggregator', properties: {} } },
    { id: 'persist', type: 'outputNode', position: { x: 1, y: 0 }, data: { label: 'persist', nodeType: 'inner_dialogue_buffer', properties: {} } },
    { id: 'memory', type: 'outputNode', position: { x: 2, y: 0 }, data: { label: 'memory', nodeType: 'inner_dialogue_saver', properties: {} } },
  ],
  edges: [],
}

function completedState(overrides: Record<string, Record<string, any>> = {}): GraphExecutionState {
  const nodes = new Map<string, any>([
    ['aggregate', {
      nodeId: 'aggregate',
      status: 'completed',
      outputs: {
        result: 'A coherent chain.',
        insight: 'A new grounded connection.',
        thoughtCount: 3,
        ...overrides.aggregate,
      },
      definition: { type: 'thought_aggregator' },
    }],
    ['persist', {
      nodeId: 'persist',
      status: 'completed',
      outputs: {
        saved: true,
        persisted: true,
        ...overrides.persist,
      },
      definition: { type: 'inner_dialogue_buffer' },
    }],
    ['memory', {
      nodeId: 'memory', status: 'completed',
      outputs: { saved: true, eventId: 'evt-train', eventPath: 'memory/episodic/train.json', ...overrides.memory },
      definition: { type: 'inner_dialogue_saver' },
    }],
  ])
  return { nodes, startTime: 0, endTime: 1, status: 'completed' }
}

function dependencies(overrides: Partial<TrainOfThoughtDependencies> = {}): TrainOfThoughtDependencies {
  return {
    resolveTargetUser: () => ({ userId: 'user-id', username: 'test-user', role: 'owner' }),
    sampleSeed: async () => 'A sampled historical memory.',
    loadGraph: async () => graph,
    executeGraph: async () => completedState(),
    runWithUserContext: (async (_user: unknown, operation: () => Promise<any>) => operation()) as any,
    newExecutionId: () => 'execution-generated',
    now: () => NOW,
    ...overrides,
  }
}

test('Train of Thought uses an upstream result as the exact graph seed', async () => {
  let graphContext: Record<string, any> | undefined
  const seed = 'Original reflection. ' + 'x'.repeat(12_100) + ' Complete final evidence. 🤖'
  const outcome = await runTrainOfThought({
    username: 'test-user',
    seed,
    sourceAgent: 'reflector',
    executionId: 'parent-execution',
    executionTimestamp: NOW,
  }, dependencies({
    sampleSeed: async () => { throw new Error('manual sampler must not run') },
    executeGraph: async params => {
      graphContext = params.context
      return completedState()
    },
  }))

  assert.equal(outcome.status, 'generated')
  if (outcome.status !== 'generated') return
  assert.equal(outcome.seedSource, 'supplied')
  assert.equal(outcome.sourceAgent, 'reflector')
  assert.equal(outcome.thoughtCount, 3)
  assert.equal(graphContext?.seedMemory, seed)
  assert.equal(graphContext?.username, 'test-user')
  assert.equal(graphContext?.idempotencyKey, 'train-of-thought:test-user:parent-execution')
})

test('manual Train of Thought uses the bounded canonical memory sampler and skips honestly when empty', async () => {
  let sampleCalls = 0
  const generated = await runTrainOfThought({ username: 'test-user' }, dependencies({
    sampleSeed: async () => { sampleCalls += 1; return 'Historical seed.' },
  }))
  assert.equal(generated.status, 'generated')
  assert.equal(generated.seedSource, 'memory')
  assert.equal(sampleCalls, 1)

  const skipped = await runTrainOfThought({ username: 'test-user' }, dependencies({
    sampleSeed: async () => null,
  }))
  assert.deepEqual(skipped, {
    status: 'skipped',
    reason: 'no-memories',
    username: 'test-user',
    executionId: 'execution-generated',
    seedSource: 'memory',
    sourceAgent: undefined,
  })
})

test('Train of Thought rejects graph and persistence failures', async () => {
  assert.throws(() => evaluateTrainOfThoughtGraph(graph, completedState({ memory: { saved: false } }), {
    username: 'test-user', executionId: 'execution', seedSource: 'supplied',
  }), /did not confirm long-term memory capture/)
  const failed = completedState()
  failed.status = 'failed'
  failed.nodes.set('aggregate', {
    nodeId: 'aggregate',
    status: 'failed',
    error: new Error('model unavailable'),
    definition: { type: 'thought_aggregator' },
  })
  await assert.rejects(
    runTrainOfThought({ username: 'test-user', seed: 'Seed.' }, dependencies({
      executeGraph: async () => failed,
    })),
    /model unavailable/,
  )

  assert.throws(
    () => evaluateTrainOfThoughtGraph(graph, completedState({ persist: { saved: false, persisted: false, error: 'disk full' } }), {
      username: 'test-user',
      executionId: 'execution',
      seedSource: 'supplied',
    }),
    /disk full/,
  )

  const ttsWaiting: GraphExecutionState = { ...completedState(), status: 'waiting', endTime: 2, pending: [] }
  const accepted = evaluateTrainOfThoughtGraph(graph, ttsWaiting, {
    username: 'test-user',
    executionId: 'execution-tts',
    seedSource: 'supplied',
  })
  assert.equal(accepted.status, 'generated')

  const unfinishedWaiting: GraphExecutionState = { ...completedState(), status: 'waiting', endTime: undefined }
  assert.throws(
    () => evaluateTrainOfThoughtGraph(graph, unfinishedWaiting, {
      username: 'test-user',
      executionId: 'execution-unfinished',
      seedSource: 'supplied',
    }),
    /Train of Thought graph did not complete/,
  )
})

test('Train of Thought CLI parsing consumes coordinator identity and seeded payload', () => {
  const seed = 'Original result. ' + 'x'.repeat(12_100) + ' Complete terminal evidence. 🤖'
  assert.deepEqual(parseTrainOfThoughtArgs([], {
    MH_TRIGGER_USERNAME: 'test-user',
    MH_TASK_ID: 'task-follow-on',
    MH_TASK_CREATED_AT: NOW,
    MH_TASK_PAYLOAD: JSON.stringify({
      seed,
      sourceAgent: 'inner-curiosity',
      executionId: 'inner-curiosity:test-user:execution-1',
    }),
  }), {
    username: 'test-user',
    executionId: 'inner-curiosity:test-user:execution-1',
    executionTimestamp: NOW,
    seed,
    sourceAgent: 'inner-curiosity',
  })

  assert.deepEqual(parseTrainOfThoughtArgs([
    '--username', 'manual-user',
    '--seed', 'Manual seed.',
    '--source-agent', 'reflector',
  ], {}), {
    username: 'manual-user',
    executionId: undefined,
    executionTimestamp: undefined,
    seed: 'Manual seed.',
    sourceAgent: 'reflector',
  })
  assert.throws(() => parseTrainOfThoughtArgs(['--single-user'], {}), /Unknown train-of-thought option/)
  assert.throws(
    () => parseTrainOfThoughtArgs([], { MH_TASK_PAYLOAD: '{broken' }),
    /valid JSON/,
  )
  assert.throws(
    () => parseTrainOfThoughtArgs(['--source-agent', 'Not Valid'], {}),
    /must be kebab-case/,
  )

  assert.deepEqual(parseTrainOfThoughtArgs([], {
    MH_TRIGGER_USERNAME: 'test-user',
    MH_TASK_ID: 'task-auto-1',
    MH_TASK_CREATED_AT: NOW,
    MH_TASK_PAYLOAD: JSON.stringify({
      triggeredBy: 'robot-autonomy-controller',
      plannerDecision: { instruction: 'Ponder why the proving lab has a rubber duck under a starry sky.' },
    }),
  }), {
    username: 'test-user',
    executionId: 'task-auto-1',
    executionTimestamp: NOW,
    seed: 'Ponder why the proving lab has a rubber duck under a starry sky.',
    sourceAgent: 'robot-autonomy-controller',
  })

  assert.throws(
    () => parseTrainOfThoughtArgs(['--username', 'victim'], { MH_TRIGGER_USERNAME: 'alice' }),
    /conflicts with the triggering user/i,
  )
  assert.throws(
    () => parseTrainOfThoughtArgs(['--username=a', '--username=a'], {}),
    /Duplicate train-of-thought option/i,
  )
  assert.throws(
    () => parseTrainOfThoughtArgs(['--username', '../escape'], {}),
    /Invalid username format/i,
  )
})

test('C2: Train of Thought runtime rejects cross-user options and args', async () => {
  const conflictOpt = await run({ username: 'alice', dataDir: '/tmp' }, { options: { username: 'bob' } })
  assert.equal(conflictOpt.success, false)
  assert.match(conflictOpt.error || '', /conflicts with the triggering user/i)

  const conflictArg = await run({ username: 'alice', dataDir: '/tmp' }, { args: ['--username=bob'] })
  assert.equal(conflictArg.success, false)
  assert.match(conflictArg.error || '', /conflicts with the triggering user/i)
})
