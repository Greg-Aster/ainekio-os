import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { randomUUID } from 'node:crypto'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'environment-reviewed-training-'))
process.env.METAHUMAN_ROOT = root
after(() => fs.rmSync(root, { recursive: true, force: true }))

const { createUser, setAuditEnabled, validateSvelteFlowGraph } = await import('@metahuman/core')
setAuditEnabled(false)
const { eventBus } = await import('../packages/core/src/infrastructure/event-bus/client.js')
eventBus.disconnect()
after(() => eventBus.disconnect())
const { ExecutionCheckpointer } = await import('../packages/core/src/durable-execution/checkpointer.js')
const { executionDefinition } = await import('../packages/core/src/durable-execution/graph-contract.js')
const { openExecutionStore } = await import('../packages/core/src/durable-execution/storage.js')
const {
  readEnvironmentTrainingBank,
  refreshEnvironmentTrainingBank,
  reviewEnvironmentTrainingCandidate,
  exportReviewedEnvironmentTraining,
} = await import('../packages/core/src/training/environment-training-bank.js')
const { DEVELOPMENT_CASES, EVALUATION_CASES, buildDevelopmentRecords } = await import('../brain/training/environment-action-selector/generate-training-data.js')
const { main } = await import('../brain/training/environment-action-selector/train.js')

async function recordIntentCheckpoint(
  store: ReturnType<typeof openExecutionStore>,
  envGraph: ReturnType<typeof validateSvelteFlowGraph>,
  username: string,
  executionId: string,
  example: { system: string; user: string; output: string },
) {
  const definition = executionDefinition(envGraph)
  store.create(username, definition, executionId as Parameters<typeof store.create>[2])
  const lease = store.claim(executionId, definition)
  const saver = new ExecutionCheckpointer(store, lease)
  const now = Date.now()
  const entries = [
    ['fast-triage', {
      nodeId: 'fast-triage',
      status: 'completed',
      startTime: now,
      endTime: now + 1,
      inputs: { message: 'fixture message' },
      outputs: {
        raw: example.output,
        modelMessages: [
          { role: 'system', content: example.system },
          { role: 'user', content: example.user },
        ],
      },
    }],
  ]
  const config = await saver.put({ configurable: { thread_id: executionId } }, {
    v: 4, id: randomUUID(), ts: new Date(now).toISOString(),
    channel_values: { nodeEntries: entries }, channel_versions: {}, versions_seen: {},
  }, { source: 'loop', step: 0, parents: {} })
  await saver.putWrites(config, [['nodeEntries', entries], ['counts', { 'fast-triage': 1 }]], 'step-0')
  await refreshEnvironmentTrainingBank(store, username, envGraph)
  return readEnvironmentTrainingBank(username).candidates.find(item => item.executionId === executionId)!
}

test('reviewed-data training checks the human review and excludes frozen evaluation sources', async () => {
  const username = 'reviewed-training-fixture'
  createUser(username, 'fixture-only-password', 'owner')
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
    name: 'Reviewed Training Fixture',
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
    ],
    edges: [],
  })
  const source = DEVELOPMENT_CASES.find(item => item.specialist === 'intent')!
  const [example] = await buildDevelopmentRecords([source])
  const store = openExecutionStore(username)
  try {
    const candidate = await recordIntentCheckpoint(store, envGraph, username, 'runtime-training-fixture', example)
    reviewEnvironmentTrainingCandidate(username, {
      candidateId: candidate.id, decision: 'accept', reason: 'Approved fixture output.',
    })
    const file = path.join(exportReviewedEnvironmentTraining(username).directory, 'intent.jsonl')
    await main(['--specialist', 'intent', '--reviewed-data', file, '--dry-run'])

    const tampered = JSON.parse(fs.readFileSync(file, 'utf8').trim())
    tampered.output = '{"needsAction":false}'
    fs.writeFileSync(file, `${JSON.stringify(tampered)}\n`)
    await assert.rejects(main(['--specialist', 'intent', '--reviewed-data', file, '--dry-run']),
      /does not match its saved candidate and human review/)

    const frozen = await recordIntentCheckpoint(store, envGraph, username, EVALUATION_CASES[0].id, example)
    reviewEnvironmentTrainingCandidate(username, {
      candidateId: frozen.id, decision: 'accept', reason: 'Approved fixture output.',
    })
    exportReviewedEnvironmentTraining(username)
    await assert.rejects(main(['--specialist', 'intent', '--reviewed-data', file, '--dry-run']),
      /frozen evaluation source/)
  } finally {
    store.close()
  }
})
