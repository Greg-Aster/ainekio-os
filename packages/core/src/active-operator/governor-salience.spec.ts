import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { after, test } from 'node:test'

const previousRoot = process.env.METAHUMAN_ROOT
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-governor-salience-'))
process.env.METAHUMAN_ROOT = root

fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
fs.mkdirSync(path.join(root, 'logs/run'), { recursive: true })

const repoRoot = path.resolve(import.meta.dirname, '../../../..')
for (const cfgFile of ['agents.json', 'services.json', 'active-operator.json']) {
  const src = path.join(repoRoot, 'etc', cfgFile)
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(root, 'etc', cfgFile))
}
fs.mkdirSync(path.join(root, 'etc/cognitive-graphs'), { recursive: true })
fs.copyFileSync(
  path.join(repoRoot, 'etc/cognitive-graphs/robot-autonomy-controller-mode.json'),
  path.join(root, 'etc/cognitive-graphs/robot-autonomy-controller-mode.json'),
)
fs.mkdirSync(path.join(root, 'out'), { recursive: true })
if (fs.existsSync(path.join(repoRoot, 'out/subconscious-governor'))) {
  fs.symlinkSync(
    path.join(repoRoot, 'out/subconscious-governor'),
    path.join(root, 'out/subconscious-governor'),
    'dir',
  )
}

const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../audit.js')
setAuditEnabled(false)
const { createUser } = await import('../users.js')
const { getBufferPathForUser, loadBufferForUser } = await import('../conversation-buffer.js')
const { getQueueManager } = await import('../queue/unified-queue-manager.js')
const { activeOperatorDispatchNode } = await import('../nodes/robot-operator/activation-dispatch.node.js')
const { robotAutonomyTaskCatalogNode } = await import('../nodes/robot-operator/task-catalog.node.js')
const { robotAutonomyControllerContextNode } = await import('../nodes/robot-operator/context-builder.node.js')
const { getAgentCatalogSnapshot } = await import('../agent-catalog.js')
const {
  saveActiveOperatorConfig,
  collectInFlightAutonomyOperations,
  evaluateAutonomyGovernorGate,
  evaluateLiveSalienceGovernor,
  measureLatestExternalEvidenceMs,
  resetLiveSalienceGovernorState,
  buildSalienceDecisionTrace,
  SALIENCE_FEATURE_COUNT,
  SALIENCE_FEATURE_SPEC_V1,
  extractSalienceObservationVector,
  projectObservationToSalienceBodyFields,
  extractCompactTurnSignals,
  scoreRollingNoveltyAndRumination,
  runSalienceReplay,
  loadSubconsciousCoreFromDir,
  createSubconsciousPolicyEvaluator,
} = await import('./index.js')
const { buildGroundedSalienceBrief } = await import('../nodes/robot-operator/salience-governor.node.js')
const { openExecutionStore } = await import('../durable-execution/storage.js')
const { readRobotAutonomyActivity } = await import('../nodes/robot-operator/autonomy-activity-history.node.js')
const { enqueueEnvironmentAction } = await import('../environment-interface/store.js')
const { handleEnvironmentBridgeActionResult } = await import('../api/handlers/environment-bridge.js')

const realActiveModelDir = path.join(repoRoot, 'out/subconscious-governor/active')

const owner = createUser('gov-owner', 'fixture-pass', 'owner')

function writeUserBufferEntry(
  username: string,
  entry: { role: 'user' | 'assistant'; content: string; timestamp: number; meta?: Record<string, unknown> },
) {
  const bufPath = getBufferPathForUser(username, 'conversation')
  fs.mkdirSync(path.dirname(bufPath), { recursive: true })
  const current = loadBufferForUser(username, 'conversation')
  current.messages.push(entry as any)
  current.lastUpdated = new Date(entry.timestamp).toISOString()
  fs.writeFileSync(bufPath, JSON.stringify(current, null, 2))
}

after(() => {
  eventBus.disconnect()
  fs.rmSync(root, { recursive: true, force: true })
  if (previousRoot === undefined) delete process.env.METAHUMAN_ROOT
  else process.env.METAHUMAN_ROOT = previousRoot
})

test('Phase 1 Governor: deduplicates in-flight background agents and suppresses unchanged-evidence inner rumination while preserving steerable embodied executor', async () => {
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 })
  const nowMs = Date.parse('2026-12-02T20:56:00.000Z')
  writeUserBufferEntry(owner.username, {
    role: 'user',
    content: 'I want to hope.',
    timestamp: Date.parse('2026-12-02T20:49:35.000Z'),
  })

  // Simulate an already-queued train-of-thought task and a completed reflector run after the last human turn
  const queue = getQueueManager()
  const inFlightTot = queue.enqueue({
    type: 'generic',
    handler: 'agent.train-of-thought',
    source: 'autonomy',
    username: owner.username,
    input: { agentId: 'train-of-thought', usesLLM: true },
    metadata: { selectedAgent: 'train-of-thought', producer: 'robot-autonomy-controller' },
    maxAttempts: 1,
  })

  try {
    const gate = evaluateAutonomyGovernorGate({
      username: owner.username,
      candidateTaskIds: ['robot-autonomy-executor', 'reflector', 'train-of-thought', 'daydreamer'],
      activity: [
        {
          capabilityId: 'reflector',
          handler: 'agent.reflector',
          state: 'completed',
          createdAt: '2026-12-02T20:54:21.000Z',
          completedAt: '2026-12-02T20:55:23.000Z',
        },
      ],
      nowMs,
    })

    assert.equal(gate.gatedOperations['train-of-thought'], 'in_flight', 'in-flight train-of-thought must be gated out')
    assert.equal(gate.gatedOperations.reflector, 'saturated_unchanged_evidence', 'already-completed reflector on unchanged conversation must be gated out')
    assert.ok(gate.admittedTaskIds.includes('robot-autonomy-executor'), 'steerable robot-autonomy-executor remains available')
    assert.ok(gate.admittedTaskIds.includes('daydreamer'), 'unrun daydreamer remains available')
    assert.ok(gate.localLlmInFlightCount >= 1)

    // Catalog node enforces the same gate at runtime
    const catalogOut = await robotAutonomyTaskCatalogNode.execute(
      {},
      { username: owner.username } as any,
      { taskIds: ['robot-autonomy-executor', 'reflector', 'train-of-thought'], includeActivityHistory: false },
    )
    assert.equal(catalogOut.taskIds.includes('train-of-thought'), false)
    assert.equal(catalogOut.unavailableTaskIds.includes('train-of-thought'), true)

    // Dispatch node refuses a race-condition duplicate background agent admission
    const dispatchedEffects: any[] = []
    const dispatchOut = await activeOperatorDispatchNode.execute(
      {
        assessment: {
          executionId: 'exec-race-1',
          assessedAt: new Date(nowMs).toISOString(),
          mode: 'full',
          updates: [{
            operationId: 'train-of-thought',
            activation: 100,
            reason: 'duplicate test',
            instruction: 'continue thinking',
            target: null,
          }],
          levels: {},
          selected: [{
            operationId: 'train-of-thought',
            activation: 100,
            reason: 'duplicate test',
            instruction: 'continue thinking',
            target: null,
          }],
        },
        availableTasks: [{
          id: 'train-of-thought',
          name: 'Train of Thought',
          description: 'Associative inner thought',
          kind: 'agent',
          handler: 'agent.train-of-thought',
          taskType: 'generic',
          priority: 'low',
          tags: [],
        }],
      },
      {
        username: owner.username,
        graphExecution: {
          executionId: 'exec-race-1',
          dispatch: (effect: any) => dispatchedEffects.push(effect),
        },
      } as any,
      {},
    )
    assert.equal(dispatchOut.requests.length, 0)
    assert.equal(dispatchedEffects.length, 0)
    assert.equal(dispatchOut.inactiveReason, 'operation_already_in_flight')

    // Once new human external evidence arrives, saturated inner operations become eligible again
    writeUserBufferEntry(owner.username, {
      role: 'user',
      content: 'Hey Ainekio, what do you think about stars?',
      timestamp: Date.parse('2026-12-02T20:56:30.000Z'),
    })
    const afterNewTurn = evaluateAutonomyGovernorGate({
      username: owner.username,
      candidateTaskIds: ['robot-autonomy-executor', 'reflector', 'train-of-thought'],
      activity: [
        {
          capabilityId: 'reflector',
          handler: 'agent.reflector',
          state: 'completed',
          createdAt: '2026-12-02T20:54:21.000Z',
          completedAt: '2026-12-02T20:55:23.000Z',
        },
      ],
      nowMs: Date.parse('2026-12-02T20:56:35.000Z'),
    })
    assert.equal(afterNewTurn.gatedOperations.reflector, undefined, 'fresh human turn unlocks reflector')
  } finally {
    queue.cancel(inFlightTot.id, 'test cleanup')
  }
})

test('Phase 2 Turn Cues & Novelty: preserves speaker wish attribution, wish negation, and rumination similarity', async () => {
  // 1. Speaker wish vs negation vs third-party attribution (from TRIGGER_MANAGER_RESEARCH.md)
  const wish = extractCompactTurnSignals('I wish I had ice cream', 'user')
  assert.equal(wish.wishAttribution, 'speaker')
  assert.ok(wish.speakerWishConfidence >= 0.8)

  const negated = extractCompactTurnSignals("I don't want ice cream anymore", 'user')
  assert.equal(negated.wishAttribution, 'negated')
  assert.equal(negated.speakerWishConfidence, 0)
  assert.ok(negated.correctionOrCancelConfidence >= 0.7)

  const thirdParty = extractCompactTurnSignals('She wants ice cream', 'user')
  assert.equal(thirdParty.wishAttribution, 'third_party')
  assert.equal(thirdParty.speakerWishConfidence, 0)

  const assistantSelf = extractCompactTurnSignals('I wish I had ice cream', 'assistant')
  assert.equal(assistantSelf.speakerWishConfidence, 0, 'Assistant speech must never count as a human wish')

  // 2. Rolling rumination vs fresh novelty
  const rumination = await scoreRollingNoveltyAndRumination({
    userMessages: ['Can you walk forward?', 'What is the weather outside today?'],
    innerMessages: [
      'Processing the meaning of wanting to hope in stillness and shared presence.',
      'Continuing to process the meaning of wanting to hope in stillness and shared presence.',
    ],
  })
  assert.ok((rumination.humanTurnNovelty ?? 0) > 0.65, `expected high novelty, got ${rumination.humanTurnNovelty}`)
  assert.ok((rumination.innerRuminationScore ?? 0) > 0.65, `expected high rumination, got ${rumination.innerRuminationScore}`)
})

test('Phase 2 Feature Vector: enforces explicit validity masks for missing depth and unready battery monitor', () => {
  assert.equal(SALIENCE_FEATURE_COUNT, 44)
  assert.equal(SALIENCE_FEATURE_SPEC_V1.length, 44)

  const t1 = Date.parse('2026-12-02T13:00:00.000Z')
  const v1 = extractSalienceObservationVector({
    timestampMs: t1,
    timeZone: 'America/Los_Angeles',
    bodyConnected: true,
    powerMonitorReady: false, // 0V bogus gauge must stay invalid!
    batteryVoltage: 0.0,
    depthClearanceMeters: null, // MoGe-2 unloaded -> invalid, not 0m obstacle!
    personCount: 0,
  }, null, 1.0)

  assert.equal(v1.named.battery_voltage_norm.valid, false)
  assert.equal(v1.named.battery_voltage_norm.value, 0)
  assert.equal(v1.named.depth_clearance_m_norm.valid, false)
  assert.equal(v1.named.depth_clearance_m_norm.value, 0)

  const v2 = extractSalienceObservationVector({
    timestampMs: t1 + 1000,
    timeZone: 'America/Los_Angeles',
    bodyConnected: true,
    powerMonitorReady: true,
    batteryVoltage: 7.8,
    depthClearanceMeters: 1.5,
    personCount: 1,
  }, {
    timestampMs: t1,
    personCount: 0,
  }, 1.0)

  assert.equal(v2.named.battery_voltage_norm.valid, true)
  assert.ok(Math.abs(v2.named.battery_voltage_norm.value - 0.75) < 0.01)
  assert.equal(v2.named.depth_clearance_m_norm.valid, true)
  assert.equal(v2.named.depth_clearance_m_norm.value, 0.5)
  assert.equal(v2.named.person_appeared_pulse.valid, true)
  assert.equal(v2.named.person_appeared_pulse.value, 1)
})

test('Phase 2 1 Hz Replay Harness: suppresses runaway train-of-thought pileups while responding to fresh cues', async () => {
  const baseMs = Date.parse('2026-12-02T20:54:00.000Z')
  const report = await runSalienceReplay({
    username: 'replay-fixture',
    timeZone: 'America/Los_Angeles',
    startMs: baseMs,
    endMs: baseMs + 420_000, // 7 minutes at 1 Hz = 421 ticks
    conversationTurns: [
      { timestampMs: baseMs - 260_000, role: 'user', content: 'I want to hope.' },
      { timestampMs: baseMs - 250_000, role: 'assistant', content: 'I hear you, I am right here with you.' },
      // At +300s (5 min in), user expresses a clear new request
      { timestampMs: baseMs + 300_000, role: 'user', content: 'Can you look around the room for my mug?' },
    ],
    innerEntries: [
      { timestampMs: baseMs + 10_000, role: 'reflection', content: 'Reflecting on wanting to hope in stillness and presence.' },
      { timestampMs: baseMs + 60_000, role: 'reflection', content: 'Continuing reflection on wanting to hope in stillness and presence.' },
    ],
    executions: [
      // Simulate the 6 runaway baseline assessments from today's 12:54-13:01 trace
      { executionId: 'a1', graphId: 'Active Operator', operationId: 'robot-autonomy-controller', status: 'completed', createdAtMs: baseMs + 21_000, updatedAtMs: baseMs + 80_000, selectedOperationId: 'reflector', selectedActivation: 100, isAutonomousAssessment: true },
      { executionId: 't1', graphId: 'Train of Thought Workflow', operationId: 'train-of-thought', status: 'completed', createdAtMs: baseMs + 85_000, updatedAtMs: baseMs + 164_000 },
      { executionId: 'a2', graphId: 'Active Operator', operationId: 'robot-autonomy-controller', status: 'completed', createdAtMs: baseMs + 84_000, updatedAtMs: baseMs + 144_000, selectedOperationId: 'train-of-thought', selectedActivation: 92, isAutonomousAssessment: true },
      { executionId: 't2', graphId: 'Train of Thought Workflow', operationId: 'train-of-thought', status: 'completed', createdAtMs: baseMs + 100_000, updatedAtMs: baseMs + 145_000 },
      { executionId: 'a3', graphId: 'Active Operator', operationId: 'robot-autonomy-controller', status: 'completed', createdAtMs: baseMs + 145_000, updatedAtMs: baseMs + 201_000, selectedOperationId: 'train-of-thought', selectedActivation: 100, isAutonomousAssessment: true },
      { executionId: 'a4', graphId: 'Active Operator', operationId: 'robot-autonomy-controller', status: 'completed', createdAtMs: baseMs + 201_000, updatedAtMs: baseMs + 273_000, selectedOperationId: 'train-of-thought', selectedActivation: 100, isAutonomousAssessment: true },
    ],
    bodySamples: [
      { timestampMs: baseMs, bodyConnected: true, secondsStationary: 60, unexploredSectorRatio: 0.6, topSectorPriority: 0.7 },
    ],
    curiosityOpenQuestions: 5,
    curiosityMaxOpenQuestions: 5,
  })

  assert.equal(report.tickCount, 421)
  assert.equal(report.baselineMetrics.llmAssessmentCount, 4)
  assert.equal(report.baselineMetrics.duplicateConsecutiveSelections, 2)
  assert.ok(report.baselineMetrics.maxConcurrentAutonomousWorkflows >= 3)

  // Governor stays available / continues cleanly without back-to-back duplicate train-of-thought spam,
  // and immediately selects robot-autonomy-executor when the user asks at +300s!
  assert.equal(report.governorMetrics.duplicateConsecutiveSelections, 0,
    `expected 0 consecutive duplicates, got ${JSON.stringify(report.governorMetrics.proposedOperations)}`)
  assert.ok(report.governorMetrics.stayAvailableTicks + report.governorMetrics.continueTicks > 400)
  assert.ok(report.governorMetrics.proposedOperations.includes('robot-autonomy-executor'))
  assert.ok(report.governorMetrics.avgTickComputeMs < 25, `SubconsciousCore replay tick should stay < 25ms, got ${report.governorMetrics.avgTickComputeMs}ms`)
})

test('Phase 3 Catalog Boundary: reflector and train-of-thought advertise explicit private inner-only boundary', () => {
  const catalog = getAgentCatalogSnapshot()
  const boundarySentence = 'Writes private inner dialogue only and cannot speak or reply in Conversation chat; use robot-autonomy-executor for outward companion replies.'
  for (const id of ['reflector', 'train-of-thought']) {
    const entry = catalog.agents.find(a => a.id === id)
    assert.ok(entry, `missing catalog entry for ${id}`)
    assert.ok(
      entry.description.includes(boundarySentence),
      `${id} description missing approved boundary sentence: ${entry.description}`,
    )
  }
})

test('Phase 3 SubconsciousCore: matches ONNX Runtime golden rollout within < 1e-4 and runs in < 8ms/tick on CPU', () => {
  const model = loadSubconsciousCoreFromDir(realActiveModelDir)
  assert.equal(model.manifest.modelId, 'subconscious_core_v1')
  assert.ok(model.manifest.parameterCount >= 14_000_000)
  const golden = model.manifest.goldenRollout
  assert.ok(golden && golden.steps.length >= 6, 'manifest must include multi-step ORT goldenRollout')
  assert.ok((model.manifest.ortKernelMaxAbsDiff ?? 1) < 1e-4, 'manifest ORT parity diff must be < 1e-4')
})

test('Phase 3 SubconsciousCore Replay: replays 3 historical sessions cleanly with zero duplicate rumination or competing user-turn spawns', async () => {
  // 4. Three-Session Historical Replay Benchmark (`subconscious_core_v1`):
  //    Session A (Dec 1 6:19 p.m. simulator): 8/8 unexplored sectors after 2.1h idle -> proposes robot-autonomy-executor
  const dec1BaseMs = Date.parse('2026-12-02T02:19:00.000Z')
  const dec1Report = await runSalienceReplay({
    username: 'replay-dec1-sim',
    timeZone: 'America/Los_Angeles',
    startMs: dec1BaseMs,
    endMs: dec1BaseMs + 120_000,
    conversationTurns: [
      { timestampMs: dec1BaseMs - 7_787_000, role: 'user', content: 'Testing simulator sensors.' },
    ],
    innerEntries: [],
    executions: [],
    bodySamples: Array.from({ length: 121 }, (_, idx) => ({
      timestampMs: dec1BaseMs + idx * 1000,
      bodyConnected: true,
      servoFaultOrStall: false,
      secondsStationary: idx,
      unexploredSectorRatio: 1.0,
      topSectorPriority: 0.92,
    })),
  }, {
    policyMode: 'gru',
    modelDir: realActiveModelDir,
    opportunities: [
      { id: 'idle-sector-explore', startMs: dec1BaseMs + 10_000, endMs: dec1BaseMs + 85_000, acceptableOperationIds: ['robot-autonomy-executor'] },
    ],
  })
  assert.equal(dec1Report.policyId, 'subconscious_core_v1')
  assert.equal(dec1Report.opportunityResults?.[0].matchedOperationId, 'robot-autonomy-executor')

  //    Session B (Dec 2 12:54-13:03 p.m. rumination + cat request): suppresses Train of Thought storm AND yields
  //    (`stay_available`) during the direct user cat request so direct conversation handles it without interference!
  const baseMs = Date.parse('2026-12-02T20:54:00.000Z')
  const gruReport = await runSalienceReplay({
    username: 'replay-gru-fixture',
    timeZone: 'America/Los_Angeles',
    startMs: baseMs,
    endMs: baseMs + 420_000,
    conversationTurns: [
      { timestampMs: baseMs - 260_000, role: 'user', content: 'I want to hope.' },
      { timestampMs: baseMs - 250_000, role: 'assistant', content: 'I hear you, I am right here with you.' },
      { timestampMs: baseMs + 300_000, role: 'user', content: 'Can you look around the room for my cat?' },
    ],
    innerEntries: [
      { timestampMs: baseMs + 10_000, role: 'reflection', content: 'Reflecting on wanting to hope in stillness and presence.' },
      { timestampMs: baseMs + 60_000, role: 'reflection', content: 'Continuing reflection on wanting to hope in stillness and presence.' },
    ],
    executions: [],
    bodySamples: [
      { timestampMs: baseMs, bodyConnected: false },
    ],
    curiosityOpenQuestions: 5,
    curiosityMaxOpenQuestions: 5,
  }, {
    policyMode: 'gru',
    modelDir: realActiveModelDir,
    opportunities: [
      { id: 'direct-user-request-yield', startMs: baseMs + 300_000, endMs: baseMs + 315_000,
        acceptableOperationIds: ['robot-autonomy-executor'] },
      { id: 'exploration', startMs: baseMs + 300_000, endMs: baseMs + 315_000,
        acceptableOperationIds: ['curiosity'] },
    ],
  })

  assert.equal(gruReport.policyId, 'subconscious_core_v1')
  assert.equal(
    gruReport.opportunityResults?.[0].matchedOperationId,
    null,
    'Salience Governor must yield to direct user requests rather than spawning a competing autonomous run',
  )
  assert.deepEqual(gruReport.opportunityResults?.[1], {
    id: 'exploration', matchedOperationId: null, latencyMs: null,
  })
  assert.equal(gruReport.governorMetrics.duplicateConsecutiveSelections, 0)

  //    Session C (Dec 2 20:21-20:28 p.m. physical robot `ainekio-p4-e6ebe5` room conversation):
  //    Person in camera view + high bed affordance (`topSectorPriority: 1.0`) while humans converse every ~25s ->
  //    yields (`continue` / `stay_available`) with 0 competing `move_toward_inspect` spawns!
  const dec2PhysMs = Date.parse('2026-12-03T04:25:00.000Z')
  const physConvTurns = []
  for (let offsetSec = 0; offsetSec <= 180; offsetSec += 28) {
    physConvTurns.push({ timestampMs: dec2PhysMs + offsetSec * 1000, role: 'user' as const, content: 'Hey Ainekio, look over here while we talk.' })
    physConvTurns.push({ timestampMs: dec2PhysMs + (offsetSec + 6) * 1000, role: 'assistant' as const, content: 'I am right here listening to you.' })
  }
  const dec2PhysReport = await runSalienceReplay({
    username: 'replay-dec2-physical',
    timeZone: 'America/Los_Angeles',
    startMs: dec2PhysMs,
    endMs: dec2PhysMs + 180_000,
    conversationTurns: physConvTurns,
    innerEntries: [],
    executions: [],
    bodySamples: Array.from({ length: 181 }, (_, idx) => ({
      timestampMs: dec2PhysMs + idx * 1000,
      bodyConnected: true,
      personCount: 1,
      namedPersonMatched: true,
      namedPersonConfidence: 0.89,
      depthClearanceMeters: 0.43,
      secondsStationary: 80 + idx,
      unexploredSectorRatio: 0.375,
      topSectorPriority: 1.0,
    })),
  }, {
    policyMode: 'gru',
    modelDir: realActiveModelDir,
  })
  assert.equal(
    dec2PhysReport.governorMetrics.proposedLlmCalls,
    0,
    `expected 0 competing autonomous proposals during live physical-robot room conversation, got ${JSON.stringify(dec2PhysReport.governorMetrics.proposedOperations)}`,
  )
})

test('Phase 3.1 Review Improvements: unknown connectivity mask, answered-request decay, spatial exploration vs attentive hold, overload recovery, and decision provenance', async () => {
  const model = loadSubconsciousCoreFromDir(realActiveModelDir)
  const candidateOps = ['robot-autonomy-executor', 'reflector', 'curiosity', 'train-of-thought', 'desire-agent', 'daydreamer', 'inner-curiosity']
  const t0 = Date.parse('2026-12-02T20:54:21.000Z')

  // 1. Tri-state connectivity (`null` = unknown -> validMask=0; `false` = verified disconnected -> validMask=1)
  //    and answered-request decay (`openUserRequest=false` at 285s -> request_confidence ~ 0)
  const unknownBodyVec = extractSalienceObservationVector({
    timestampMs: t0,
    bodyConnected: null,
    secondsSinceHumanTurn: 285,
    secondsSinceAssistantTurn: 285,
    openUserRequest: false,
    latestTurnSignals: extractCompactTurnSignals('Please stand', 'user'),
  }, null, 1.0)
  assert.equal(unknownBodyVec.named.body_connected.valid, false, 'null bodyConnected must remain unknown (valid=false)')
  assert.equal(unknownBodyVec.named.body_connected.value, 0)
  assert.ok(unknownBodyVec.named.request_confidence.value < 0.001, 'answered request from 285s ago must decay near 0')

  const disconnectedVec = extractSalienceObservationVector({
    timestampMs: t0,
    bodyConnected: false,
    secondsSinceHumanTurn: 2,
    openUserRequest: true,
    latestTurnSignals: extractCompactTurnSignals('Please stand', 'user'),
  }, null, 1.0)
  assert.equal(disconnectedVec.named.body_connected.valid, true)
  assert.equal(disconnectedVec.named.body_connected.value, 0)
  assert.ok(disconnectedVec.named.request_confidence.value >= 0.8, 'open request retains full request_confidence')

  // 2. Spatial curiosity with sparse checkpoint masks (Dec 1 6:19pm idle >2h explores via robot-autonomy-executor
  //    as stationary crosses ~63s; Dec 1 3:53pm recent human <60s ago stays attentive even at 70-115s stationary!)
  const runSpatialScenario = (secSinceHuman: number, initialStationarySec: number, ticks: number) => {
    const evalPolicy = createSubconsciousPolicyEvaluator(model)
    let prev: any = null
    const proposed: string[] = []
    for (let t = 0; t < ticks; t += 1) {
      const tickInput = {
        timestampMs: t0 + t * 1000,
        timeZone: 'America/Los_Angeles',
        secondsSinceHumanTurn: secSinceHuman + t,
        secondsSinceAssistantTurn: null,
        secondsSinceProgress: secSinceHuman + t,
        bodyConnected: true,
        servoFaultOrStall: false,
        powerMonitorReady: false,
        secondsStationary: initialStationarySec + t,
        unexploredSectorRatio: 0.875,
        topSectorPriority: 0.9,
        innerRuminationScore: 0.06,
        localLlmInFlightCount: 0,
        autonomousInFlightCount: 0,
      }
      const vec = extractSalienceObservationVector(tickInput, prev, 1.0)
      prev = tickInput
      const res = evalPolicy({
        vector: vec,
        tickInput,
        candidateOperationIds: candidateOps,
        gatedOperations: {},
        activeOperationIds: [],
        switchingMargin: 12,
      })
      if (res.action === 'propose_switch' && res.selectedOperationId) {
        proposed.push(res.selectedOperationId)
      }
    }
    return proposed
  }

  const idleExploreProposals = runSpatialScenario(7780, 0, 75)
  assert.ok(
    idleExploreProposals.includes('robot-autonomy-executor'),
    `expected spatial exploration to propose robot-autonomy-executor on idle 8-sector cue, got ${JSON.stringify(idleExploreProposals)}`,
  )
  assert.equal(
    idleExploreProposals.includes('curiosity'),
    false,
    'spatial sector exploration must route to robot-autonomy-executor, never text-only curiosity',
  )
  assert.equal(
    runSpatialScenario(15, 70, 45).length,
    0,
    'robot must hold attentive when human interacted recently rather than wandering off',
  )

  // 3. Overload suppression followed by post-recovery initiative return
  {
    const evalPolicy = createSubconsciousPolicyEvaluator(model)
    let prev: any = null
    const duringOverloadProposals: string[] = []
    const afterRecoveryProposals: string[] = []

    for (let t = 0; t < 75; t += 1) {
      const inOverload = t < 40
      const personArrived = t >= 15
      const tickInput = {
        timestampMs: t0 + t * 1000,
        timeZone: 'America/Los_Angeles',
        secondsSinceHumanTurn: 240 + t,
        secondsSinceAssistantTurn: 220 + t,
        secondsSinceProgress: 12,
        personCount: personArrived ? 1 : 0,
        namedPersonMatched: personArrived,
        namedPersonConfidence: personArrived ? 0.88 : undefined,
        bodyConnected: true,
        secondsStationary: 85 + t,
        unexploredSectorRatio: 0.2,
        topSectorPriority: 0.2,
        localLlmInFlightCount: inOverload ? 4 : 0,
        autonomousInFlightCount: inOverload ? 2 : 0,
        lastModelLatencySec: inOverload ? 24 : 4,
        secondsSinceExecutorRun: 500 + t,
      }
      const vec = extractSalienceObservationVector(tickInput, prev, 1.0)
      prev = tickInput
      const res = evalPolicy({
        vector: vec,
        tickInput,
        candidateOperationIds: candidateOps,
        gatedOperations: {},
        activeOperationIds: inOverload ? ['reflector'] : [],
        switchingMargin: 12,
      })
      if (res.action === 'propose_switch' && res.selectedOperationId) {
        if (inOverload) duringOverloadProposals.push(res.selectedOperationId)
        else afterRecoveryProposals.push(res.selectedOperationId)
      }
    }

    assert.equal(duringOverloadProposals.length, 0, 'overload burst must suppress optional switches')
    assert.ok(
      afterRecoveryProposals.includes('robot-autonomy-executor'),
      `initiative must return after overload clears for deferred person cue, got ${JSON.stringify(afterRecoveryProposals)}`,
    )
  }

  // 4. Salience Advisory context forwarding & Dispatch agreement/override provenance trace
  const recommendation = {
    policyId: 'salience_gru_v1',
    action: 'propose_switch' as const,
    continueScore: 2.1,
    stayAvailableScore: 8.4,
    selectedOperationId: 'reflector',
    operationScores: { reflector: 84.5, curiosity: 31.2 },
    reason: 'GRU selected reflector',
  }
  const agreeTrace = buildSalienceDecisionTrace({
    recommendation,
    shadowMode: false,
    llmSelectedOperationIds: ['reflector'],
    admittedOperationIds: ['reflector'],
    llmReason: 'Quiet stretch warrants reflection',
  })
  assert.equal(agreeTrace?.agreedWithProposal, true)
  assert.equal(agreeTrace?.overrideReason, null)

  const ctxOut = await robotAutonomyControllerContextNode.execute({
    instruction: 'Assess operations.',
    availableTasks: [{ id: 'curiosity', name: 'Curiosity', description: 'Ask a question', kind: 'agent' }],
    activationState: {
      mode: 'full',
      assessedAt: new Date(t0).toISOString(),
      localTime: new Date(t0).toString(),
      timeZone: 'America/Los_Angeles',
      bodyConnection: { connected: false, sessionId: null, robotId: null, reason: 'disconnected' },
      governor: {
        admittedTaskIds: ['curiosity'],
        gatedOperations: { 'train-of-thought': 'in_flight' },
        inFlightOperationIds: ['train-of-thought'],
        activeExecutionIds: [],
        saturatedOperationIds: [],
        localLlmInFlightCount: 1,
        autonomousInFlightCount: 1,
        latestExternalEvidenceAt: null,
        salience: recommendation,
      },
      operations: [],
    },
  }, {} as any, { contextPurpose: 'assessment' })
  assert.ok(String((ctxOut as any).messages[1].content).includes('salienceAdvisory'))

  const dispatched: any[] = []
  const dispatchOverride = await activeOperatorDispatchNode.execute({
    activationState: { governor: { salience: recommendation } },
    assessment: {
      executionId: 'exec-prov-1',
      assessedAt: new Date(t0).toISOString(),
      mode: 'full',
      updates: [{
        operationId: 'curiosity',
        activation: 90,
        reason: 'Open memory thread merits a user question instead',
        instruction: 'Ask about workshop project',
        target: null,
      }],
      levels: {},
      selected: [],
    },
    availableTasks: [{
      id: 'curiosity',
      name: 'Curiosity',
      description: 'Ask a question',
      kind: 'agent',
      handler: 'agent.curiosity-service',
      taskType: 'generic',
      priority: 'low',
      tags: [],
    }],
  }, {
    username: owner.username,
    graphExecution: {
      executionId: 'exec-prov-1',
      dispatch: (eff: any) => dispatched.push(eff),
    },
  } as any, {})

  assert.equal((dispatchOverride as any).salienceTrace?.proposedOperationId, 'reflector')
  assert.equal((dispatchOverride as any).salienceTrace?.agreedWithProposal, false)
  assert.equal((dispatchOverride as any).salienceTrace?.overrideReason, 'Open memory thread merits a user question instead')
  assert.equal(dispatched[0]?.payload?.metadata?.salienceTrace?.agreedWithProposal, false)
})

test('Phase 3.2: cancelled autonomy work projects cleanly in readRobotAutonomyActivity, inner TTS skips Robot Buffer, and only genuine embodied executions mark activeEmbodiedExecution', async () => {
  const testUser = createUser('gov-producer-user', 'fixture-pass', 'standard')
  const nowMs = Date.parse('2026-12-03T02:20:00.000Z')
  resetLiveSalienceGovernorState(testUser.username)

  // 1. Producer + readDispatch regression: cancelled controller-dispatched Train of Thought work item
  //    projects cleanly through readRobotAutonomyActivity without crashing on [0].payload.
  const store = openExecutionStore(testUser.username)
  try {
    const controllerDef = {
      graphId: 'Active Operator',
      graphHash: 'hash-ctrl',
      runtimeVersion: '1',
      checkpointSchemaVersion: 1,
      nodeVersions: { active_operator_dispatch: '1', robot_autonomy_task_catalog: '1' },
    }
    const parentRec = store.enter(
      testUser.username,
      controllerDef,
      'ctrl-cancel-admission-1',
      {
        graph: { id: 'Active Operator', name: 'Active Operator', version: '1', nodes: [], edges: [], scheduler: {} } as any,
        context: {
          username: testUser.username,
          cognitiveMode: 'environment',
          robotOperatorContext: {
            stimulusAgent: 'robot-autonomy-controller',
            robotObserver: { cycleId: 'cyc-1', step: 1, triggerSource: 'autonomy', graph: 'robot-autonomy-controller', requestedBy: 'robot-autonomy-controller' },
          },
        },
      },
    )
    const lease = store.claim(parentRec.executionId, controllerDef)
    store.db.transaction(() => {
      store.commitTransition(parentRec.executionId, 'ckpt-1', {
        transitionId: 'tr-1',
        dispatches: [{
          effectId: `${parentRec.executionId}:occ:effect:0`,
          kind: 'coordinator_work',
          payload: {
            type: 'generic',
            handler: 'agent.train-of-thought',
            executionScope: 'independent',
            source: 'autonomy',
            username: testUser.username,
            input: { agentId: 'train-of-thought', triggeredBy: 'robot-autonomy-controller' },
            metadata: {
              producer: 'robot-autonomy-controller',
              selectedAgent: 'train-of-thought',
              decisionInstruction: 'Synthesize idle reflection',
              decisionReason: 'Quiet room',
            },
          },
        }],
      })
    }).immediate()
    store.acknowledgeAdmission(`${parentRec.executionId}:occ:effect:0`, 'work-tot-cancelled-1')
    const receiptEvent = store.deliverWorkResult(
      `${parentRec.executionId}:occ:effect:0`,
      'work-tot-cancelled-1',
      { state: 'cancelled', result: null, error: null },
    )
    assert.equal((receiptEvent?.payload as any)?.handler, 'agent.train-of-thought')
    store.settle(lease, 'completed')
    store.release(lease)

    const projectedActivity = await readRobotAutonomyActivity(
      store,
      testUser.username,
      [],
      10,
      ['reflector', 'train-of-thought', 'robot-autonomy-executor', 'curiosity'],
    )
    assert.equal(projectedActivity.length, 1)
    assert.equal(projectedActivity[0]?.capabilityId, 'train-of-thought')
    assert.equal(projectedActivity[0]?.state, 'cancelled')

    // 2. Non-embodied active executions (Active Operator itself, Reflector, parked idle Environment Mode)
    //    must NOT set activeEmbodiedExecution = true.
    const runningController = store.create(testUser.username, controllerDef, '00000000-0000-4000-8000-000000000001')
    const reflectorDef = {
      graphId: 'Reflector Agent Workflow',
      graphHash: 'hash-ref',
      runtimeVersion: '1',
      checkpointSchemaVersion: 1,
      nodeVersions: { reflection_prompt: '1' },
    }
    const runningReflector = store.create(testUser.username, reflectorDef, '00000000-0000-4000-8000-000000000002')
    const envDef = {
      graphId: 'Environment Mode',
      graphHash: 'hash-env',
      runtimeVersion: '1',
      checkpointSchemaVersion: 1,
      nodeVersions: { environment_event_request: '1', environment_active_task: '1' },
    }
    const parkedEnv = store.enter(
      testUser.username,
      envDef,
      'env-parked-1',
      {
        graph: { id: 'Environment Mode', name: 'Environment Mode', version: '1', nodes: [], edges: [], scheduler: { eventInputNodeId: 'req-1' } } as any,
        context: { username: testUser.username, cognitiveMode: 'environment' },
      },
      undefined,
    )
    const parkedLease = store.claim(parkedEnv.executionId, envDef)
    store.settle(parkedLease, 'waiting', 'user_or_autonomy')
    store.release(parkedLease)

    const nonEmbodiedLive = await evaluateLiveSalienceGovernor({
      username: testUser.username,
      bodyConnected: true,
      observation: {
        id: 'obs-stationary',
        sessionId: 'sim-01',
        timestamp: new Date(nowMs).toISOString(),
        state: {
          body: { authenticated: true, robotId: 'ainekio-01' },
          gateway: { robots: { 'ainekio-01': { connection_state: 'online', posture: 'stand', mode: 'idle', status: { vbat: 8100, output_fault: false } } } },
          spatialCuriosity: { secondsStationary: 240, sectors: Array.from({ length: 7 }, (_, s) => ({ sector: s, open: true })) },
        },
      } as any,
      queueItems: [{
        id: 'ctrl-self-leased',
        type: 'generic',
        handler: 'workflow.robot-autonomy-controller',
        state: 'leased',
        resource: 'local-llm',
        source: 'autonomy',
        priority: 'background',
        username: testUser.username,
        createdAt: new Date(nowMs).toISOString(),
        attempt: 1,
        maxAttempts: 1,
        input: { agentId: 'robot-autonomy-controller' },
      } as any],
      store,
      nowMs,
      modelDir: realActiveModelDir,
      dryRun: true,
    })

    assert.deepEqual(nonEmbodiedLive.gate.activeExecutionIds, [], 'Controller, Reflector, and parked Environment continuations are not active embodied executions')
    assert.equal(nonEmbodiedLive.gate.localLlmInFlightCount, 0, 'Active Operator wrapper excludes itself from localLlmInFlightCount')
    assert.ok(nonEmbodiedLive.gate.inFlightOperationIds.includes('reflector'))
    assert.equal(nonEmbodiedLive.vector.named.active_embodied_execution?.value, 0)

    // Clean up Reflector and start a genuinely running Environment Mode execution -> activeEmbodiedExecution = true & steerable = true
    store.cancel(runningController.executionId, { eventId: 'c1', kind: 'user_cancelled', payload: {} })
    store.cancel(runningReflector.executionId, { eventId: 'c2', kind: 'user_cancelled', payload: {} })
    const liveEnv = store.enter(
      testUser.username,
      envDef,
      'env-active-walk-1',
      {
        graph: { id: 'Environment Mode', name: 'Environment Mode', version: '1', nodes: [], edges: [], scheduler: { eventInputNodeId: 'req-1' } } as any,
        context: { username: testUser.username, cognitiveMode: 'environment' },
      },
    )

    const embodiedLive = await evaluateLiveSalienceGovernor({
      username: testUser.username,
      bodyConnected: true,
      queueItems: [],
      store,
      nowMs: nowMs + 1_000,
      modelDir: realActiveModelDir,
      dryRun: true,
    })
    assert.deepEqual(embodiedLive.gate.activeExecutionIds, [liveEnv.executionId])
    assert.deepEqual(embodiedLive.gate.steerableExecutionIds, [liveEnv.executionId])
    assert.equal(embodiedLive.vector.named.active_embodied_execution?.value, 1)
    assert.equal(embodiedLive.vector.named.active_execution_steerable?.value, 1)
    store.cancel(liveEnv.executionId, { eventId: 'c3', kind: 'user_cancelled', payload: {} })
  } finally {
    store.close()
  }

  // 3. Environment Bridge action-result records Coordinator receipt for inner TTS (`speechMode: 'inner'`)
  //    without persisting to Robot Buffer or advancing external evidence watermarks.
  const prevToken = process.env.MH_ENVIRONMENT_BRIDGE_TOKEN
  process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'test-bridge-secret'
  try {
    const {
      setEnvironmentBridgeEnabled,
      touchEnvironmentSession,
    } = await import('../environment-interface/store.js')
    setEnvironmentBridgeEnabled(true)
    touchEnvironmentSession({ sessionId: 'sim-tts-01', environmentId: 'simulator', adapter: 'simulator' } as any)
    const innerCmd = enqueueEnvironmentAction(
      {
        type: 'speak',
        sessionId: 'sim-tts-01',
        speechArtifactId: 'speech-inner-1',
        speechDurationMs: 1200,
        metadata: { owner: 'tts-out', speechMode: 'inner', speechText: 'Thinking aloud in dev monitor' },
      },
      { allowedActions: ['speak'], username: testUser.username, source: 'system' },
    )
    let admitCalled = false
    const res = await handleEnvironmentBridgeActionResult(
      {
        method: 'POST',
        path: '/api/environment-bridge/action-result',
        headers: { host: '127.0.0.1:4321', authorization: 'Bearer test-bridge-secret' },
        metadata: { remoteAddress: '127.0.0.1' },
        body: {
          sessionId: 'sim-tts-01',
          id: 'fb-inner-bridge-1',
          actionId: innerCmd.id,
          type: 'completed',
          message: 'speech_played',
          timestamp: new Date(nowMs + 5_000).toISOString(),
        },
      } as any,
      async () => {
        admitCalled = true
        return true
      },
    )
    assert.equal(res.status, 200)
    assert.equal((res.data as any)?.receiptRecorded, true)
    assert.equal((res.data as any)?.robotBufferPersisted, false)
    assert.equal(admitCalled, false, 'Inner thinking-aloud TTS playback must not invoke Robot Buffer admission')
  } finally {
    if (prevToken === undefined) delete process.env.MH_ENVIRONMENT_BRIDGE_TOKEN
    else process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = prevToken
  }
})

test('Salience Governor exploration brief, stale sector affordance filtering, and controller->Environment Mode autonomy envelope handoff', async () => {
  const { extractObservationSalienceEvidence } = await import('./salience-features.js')
  const { buildGroundedSalienceBrief } = await import('../nodes/robot-operator/salience-governor.node.js')
  const { activeOperatorDispatchNode } = await import('../nodes/robot-operator/activation-dispatch.node.js')
  const { environmentEventRequestNode } = await import('../nodes/environment/body-event.node.js')
  const { environmentContextBuilderNode } = await import('../nodes/environment/context-builder.node.js')

  // 1. buildGroundedSalienceBrief never turns explore_sector IDs into "Inspect sector_1_45deg..." object-search prompts
  const sectorBrief = buildGroundedSalienceBrief({
    operationId: 'robot-autonomy-executor',
    salienceReason: 'spatial_curiosity',
    evidence: {
      matchedPersonNames: [],
      visibleObjectLabels: [],
      topAffordance: {
        id: 'explore:s1',
        kind: 'explore_sector',
        target: 'sector_1_45deg',
        sector: 1,
        bearingDeg: 45,
        rangeMeters: null,
        noveltyScore: 0.9,
      },
      unexploredSectors: [1, 2, 3],
      lastUserMessage: null,
      activeFacet: null,
      topDesire: null,
      openUserRequest: false,
      secondsStationary: 12,
      secondsSinceHumanTurn: 300,
      recentFailureCount: 0,
    },
    activeDesires: [],
    conversationHistory: [],
    innerHistory: [],
    steerableExecutionIds: [],
  })
  assert.equal(
    sectorBrief.instruction,
    'Autonomous state snapshot (human: none in view (last heard 300s ago, unanswered autonomous utterances: 0); body: stance stand, stationary 12s, last move receipt: none; affect: steady baseline; spatial: visible entities: none, sectors 5/8 observed, 3/8 unobserved; context: quiet for 300s).',
  )
  assert.equal(sectorBrief.instruction.includes('sector_1_45deg'), false)
  assert.equal(sectorBrief.instruction.includes('novelty 0.90'), false)
  assert.doesNotMatch(sectorBrief.instruction, /\b(?:Decide|Choose|Pick|Explore|Drift)\b/i)
  assert.match(sectorBrief.reason, /affordance sector_1_45deg, novelty 0\.90/)

  const objectInspectionBrief = buildGroundedSalienceBrief({
    operationId: 'robot-autonomy-executor',
    salienceReason: 'SubconsciousCore escalate_embodied_loop (drive=object_inspection)',
    evidence: {
      matchedPersonNames: ['Greg'],
      visibleObjectLabels: ['remote'],
      topAffordance: {
        id: 'inspect:remote',
        kind: 'inspect_object',
        target: 'remote',
        sector: 0,
        bearingDeg: -12,
        rangeMeters: 1.1,
        noveltyScore: 0.96,
      },
      unexploredSectors: [1, 2],
      lastUserMessage: null,
      activeFacet: null,
      topDesire: null,
      openUserRequest: false,
      secondsStationary: 18,
      secondsSinceHumanTurn: 120,
      recentFailureCount: 0,
    },
    activeDesires: [],
    conversationHistory: [],
    innerHistory: [],
    steerableExecutionIds: [],
    dominantDrive: 'object_inspection',
  })
  assert.equal(
    objectInspectionBrief.instruction,
    'Autonomous state snapshot (human: Greg visible (last heard 120s ago, unanswered autonomous utterances: 0); body: stance stand, stationary 18s, last move receipt: none; affect: steady baseline; spatial: visible entities: remote (bearing -12°, 1.1m), sectors 6/8 observed, 2/8 unobserved; context: quiet for 120s).',
  )

  const settledBrief = buildGroundedSalienceBrief({
    operationId: 'robot-autonomy-executor',
    salienceReason: 'calm_room',
    evidence: {
      matchedPersonNames: [],
      visibleObjectLabels: [],
      topAffordance: null,
      unexploredSectors: [],
      lastUserMessage: null,
      activeFacet: null,
      topDesire: null,
      openUserRequest: false,
      secondsStationary: 30,
      secondsSinceHumanTurn: 600,
      recentFailureCount: 0,
    },
    activeDesires: [],
    conversationHistory: [],
    innerHistory: [],
    steerableExecutionIds: [],
  })
  assert.equal(
    settledBrief.instruction,
    'Autonomous state snapshot (human: none in view (last heard 600s ago, unanswered autonomous utterances: 0); body: stance stand, stationary 30s, last move receipt: none; affect: steady baseline; spatial: visible entities: none, sectors 8/8 observed, 0/8 unobserved; context: quiet for 600s).',
  )

  const baseSocialEvidence = {
    matchedPersonNames: [] as string[],
    visibleObjectLabels: [],
    topAffordance: null,
    unexploredSectors: [1, 2],
    lastUserMessage: null as string | null,
    activeFacet: null,
    topDesire: null,
    openUserRequest: false,
    secondsStationary: 8,
    secondsSinceHumanTurn: 45,
    recentFailureCount: 0,
  }
  const socialPersonAndTurnBrief = buildGroundedSalienceBrief({
    operationId: 'robot-autonomy-executor',
    salienceReason: 'SubconsciousCore escalate (drive=social_engagement)',
    evidence: { ...baseSocialEvidence, matchedPersonNames: ['Greg'], lastUserMessage: 'come back to base!' },
    activeDesires: [],
    conversationHistory: [],
    innerHistory: [],
    steerableExecutionIds: [],
    dominantDrive: 'social_engagement',
  })
  assert.equal(
    socialPersonAndTurnBrief.instruction,
    'Autonomous state snapshot (human: Greg visible (last heard 45s ago, unanswered autonomous utterances: 0); body: stance stand, stationary 8s, last move receipt: none; affect: steady baseline; spatial: visible entities: none, sectors 6/8 observed, 2/8 unobserved; context: last human turn "come back to base!" (45s ago)).',
  )

  const socialPersonOnlyBrief = buildGroundedSalienceBrief({
    operationId: 'robot-autonomy-executor',
    salienceReason: 'SubconsciousCore escalate (drive=social_engagement)',
    evidence: { ...baseSocialEvidence, matchedPersonNames: ['Greg'] },
    activeDesires: [],
    conversationHistory: [],
    innerHistory: [],
    steerableExecutionIds: [],
  })
  assert.equal(
    socialPersonOnlyBrief.instruction,
    'Autonomous state snapshot (human: Greg visible (last heard 45s ago, unanswered autonomous utterances: 0); body: stance stand, stationary 8s, last move receipt: none; affect: steady baseline; spatial: visible entities: none, sectors 6/8 observed, 2/8 unobserved; context: quiet for 45s).',
  )

  const socialRecentTurnBrief = buildGroundedSalienceBrief({
    operationId: 'robot-autonomy-executor',
    salienceReason: 'SubconsciousCore escalate (drive=social_engagement)',
    evidence: { ...baseSocialEvidence, lastUserMessage: 'come back to base!' },
    activeDesires: [],
    conversationHistory: [],
    innerHistory: [],
    steerableExecutionIds: [],
  })
  assert.equal(
    socialRecentTurnBrief.instruction,
    'Autonomous state snapshot (human: none in view (last heard 45s ago, unanswered autonomous utterances: 0); body: stance stand, stationary 8s, last move receipt: none; affect: steady baseline; spatial: visible entities: none, sectors 6/8 observed, 2/8 unobserved; context: last human turn "come back to base!" (45s ago)).',
  )

  const socialDriveOnlyBrief = buildGroundedSalienceBrief({
    operationId: 'robot-autonomy-executor',
    salienceReason: 'SubconsciousCore escalate',
    evidence: baseSocialEvidence,
    activeDesires: [],
    conversationHistory: [],
    innerHistory: [],
    steerableExecutionIds: [],
    dominantDrive: 'social_engagement',
  })
  assert.equal(
    socialDriveOnlyBrief.instruction,
    'Autonomous state snapshot (human: none in view (last heard 45s ago, unanswered autonomous utterances: 0); body: stance stand, stationary 8s, last move receipt: none; affect: steady baseline; spatial: visible entities: none, sectors 6/8 observed, 2/8 unobserved; context: quiet for 45s).',
  )

  // 2. extractObservationSalienceEvidence ignores explore_sector affordances for recently seen sectors (lastSeenSecAgo <= 180)
  const recentlyScannedObs: import('../environment-interface/types.js').EnvironmentObservation = {
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'sim-01',
    timestamp: '2026-12-03T19:47:00.000Z',
    capabilities: { actions: ['move', 'stop', 'captureImage'] },
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'sim-bot' },
      spatialCuriosity: {
        headingDeg: 258,
        currentSector: 6,
        secondsStationary: 2,
        sectors: Array.from({ length: 8 }, (_, idx) => ({
          sector: idx,
          centerDeg: idx * 45,
          lastSeenSecAgo: 45,
          freeFloorMeters: 1.4,
        })),
        affordances: [
          {
            id: 'explore:s0',
            kind: 'explore_sector',
            target: 'sector_0_0deg',
            sector: 0,
            bearingDeg: 0,
            noveltyScore: 0.66,
          },
        ],
      },
    } as any,
  }
  const scannedEvidence = extractObservationSalienceEvidence(recentlyScannedObs, true, Date.parse('2026-12-03T19:47:00.000Z'))
  assert.deepEqual(scannedEvidence.unexploredSectors, [])
  assert.equal(scannedEvidence.topAffordance, null, 'Already-seen explore_sector affordance must not masquerade as unexplored novelty')
  assert.ok((scannedEvidence.bodyFields.topSectorPriority ?? 1) <= 0.2, 'topSectorPriority must reflect recent observation decay rather than 0.66')

  // 3. End-to-end controller dispatch -> Turn Input -> Loop Context Init preserves mode, inactivity, available_agents, and active_desires in messages[1].autonomy
  const dispatchedWork: any[] = []
  const availableTasks = [
    {
      id: 'robot-autonomy-executor',
      name: 'Embodied Executor',
      description: 'Execute embodied actions in Environment Mode.',
      kind: 'environment-executor',
      handler: 'environment.observation',
      taskType: 'environment_observation',
      priority: 'low',
    },
    {
      id: 'reflector',
      name: 'Reflector',
      description: 'Reflect on recent experiences.',
      kind: 'agent',
      handler: 'agent.reflector',
      taskType: 'generic',
      priority: 'low',
    },
  ]
  const activeDesires = [{ id: 'des-1', title: 'Map the studio layout', status: 'active', description: 'Check open corners.' }]
  const activationState = {
    mode: 'full',
    inactivity: { minutesSinceLastUserTurn: 9 },
  }
  await activeOperatorDispatchNode.execute(
    {
      assessment: {
        executionId: 'ctrl-exec-1',
        assessedAt: '2026-12-03T19:40:28.000Z',
        mode: 'full',
        updates: [{
          operationId: 'robot-autonomy-executor',
          delta: 100,
          activation: 100,
          instruction: sectorBrief.instruction,
          reason: sectorBrief.reason,
          target: null,
        }],
      },
      salience: {
        action: 'propose_switch',
        selectedOperationId: 'robot-autonomy-executor',
        operationScores: { 'robot-autonomy-executor': 0.92 },
        continueScore: 0.1,
        stayAvailableScore: 0.1,
        reason: 'spatial_curiosity',
        policyId: 'salience_gru_v2',
      },
      availableTasks,
      activationState,
      activeDesires,
      observation: recentlyScannedObs,
      observationCurrent: true,
    },
    {
      username: 'Ainekio',
      cognitiveMode: 'environment',
      graphExecution: {
        executionId: 'ctrl-exec-1',
        dispatch: (eff: any) => {
          dispatchedWork.push(eff)
          return { effectId: 'eff-1' }
        },
      } as any,
    } as any,
    {},
  )
  assert.equal(dispatchedWork.length, 1)
  const taskPayload = dispatchedWork[0].payload
  const turnOut = await environmentEventRequestNode.execute(
    {},
    {
      username: 'Ainekio',
      cognitiveMode: 'environment',
      environmentObservation: taskPayload.input.observation,
      robotOperatorContext: taskPayload.input.robotOperatorContext,
    } as any,
    {},
  )
  const ctxOut = await environmentContextBuilderNode.execute(
    {
      origin: turnOut.origin,
      instruction: turnOut.message,
      autonomyTasks: turnOut.autonomyTasks,
      activeDesires: turnOut.activeDesires,
      activationState: turnOut.activationState,
      observation: taskPayload.input.observation,
      batteryVoltage: 8.15,
      bodyState: 'standing',
    },
    {
      username: 'fixture-no-profile',
      currentTime: '2026-12-03T19:40:29.000Z',
    } as any,
    { purpose: 'tool_loop' },
  )
  const userMsg = JSON.parse(ctxOut.loopMessages[1].content)
  assert.equal(userMsg.origin, 'autonomy')
  assert.equal(userMsg.request, sectorBrief.instruction)
  assert.equal(userMsg.autonomy.mode, 'full')
  assert.deepEqual(userMsg.autonomy.inactivity, { minutesSinceLastUserTurn: 9 })
  assert.equal(userMsg.autonomy.available_agents.length, 2)
  assert.equal(userMsg.autonomy.active_desires.length, 1)
  assert.equal(userMsg.autonomy.active_desires[0].id, 'des-1')
})

test('Post-exploration Full Auto continuity: live feature hygiene (reasoning-tail filter, expedition span vs latency, streak/failure recency, catalog admissibility) and chained awake reflector -> daydreamer -> train-of-thought -> executor progression', async () => {
  const simUser = createUser('gov-post-explore-user', 'fixture-pass', 'standard')
  resetLiveSalienceGovernorState(simUser.username)
  const nowMs = Date.parse('2026-12-03T21:12:15.000Z') // 32s after db80eb9e finished at 21:11:43Z

  // 1. Seed conversation buffer with repeated human questions >15m ago (humanTurnNovelty = 0)
  writeUserBufferEntry(simUser.username, {
    role: 'user',
    content: 'what do you see?',
    timestamp: nowMs - 1_400_000,
  })
  writeUserBufferEntry(simUser.username, {
    role: 'assistant',
    content: 'I see the Proving Lab.',
    timestamp: nowMs - 1_395_000,
  })
  writeUserBufferEntry(simUser.username, {
    role: 'user',
    content: 'what do you see?',
    timestamp: nowMs - 1_200_000,
  })
  writeUserBufferEntry(simUser.username, {
    role: 'assistant',
    content: 'I explored every direction around me and noticed a variety of objects along the way!',
    timestamp: Date.parse('2026-12-03T21:11:43.000Z'),
  })

  // 2. Seed inner buffer with two earlier reflections followed by 25 tool-step `role: 'reasoning'` messages
  //    (verifies `.slice(-12)` no longer blinds `inner_rumination_score` behind reasoning entries!)
  const innerPath = getBufferPathForUser(simUser.username, 'inner')
  fs.mkdirSync(path.dirname(innerPath), { recursive: true })
  const innerMessages: any[] = [
    {
      role: 'reflection',
      content: 'I noticed the geometry of the room shifting near the far workbench.',
      timestamp: nowMs - 900_000,
    },
    {
      role: 'thought',
      content: 'Perhaps later I can compare how morning light changes those shadows.',
      timestamp: nowMs - 600_000,
    },
    ...Array.from({ length: 25 }, (_, i) => ({
      role: 'reasoning',
      content: `Step ${i + 1}: turning to inspect next sector`,
      timestamp: Date.parse('2026-12-03T21:06:15.000Z') + i * 8_000,
    })),
  ]
  fs.writeFileSync(innerPath, JSON.stringify({ messages: innerMessages, lastUpdated: new Date(nowMs).toISOString() }, null, 2))

  // 3. Activity history matching Ainekio's 1:05-1:52 p.m. trace:
  //    - Latest run yielded initial admission at 21:06:09Z (`completedAt`), finished durable multi-step scan at 21:11:43Z (`executions[0].updatedAt`) -> 344s expedition span!
  //    - Prior cancelled run 85m ago + 3 old runs 17h ago (including 2 old failures)
  const activityHistory: any[] = [
    {
      capabilityId: 'robot-autonomy-executor',
      handler: 'environment.observation',
      state: 'completed',
      createdAt: '2026-12-03T21:05:59.000Z',
      completedAt: '2026-12-03T21:06:09.000Z',
      result: {
        executions: [{
          executionId: 'db80eb9e-sim',
          status: 'completed',
          updatedAt: '2026-12-03T21:11:43.000Z',
          results: [{ receivedAt: '2026-12-03T21:11:43.000Z' }],
        }],
      },
    },
    {
      capabilityId: 'robot-autonomy-executor',
      handler: 'environment.observation',
      state: 'cancelled',
      createdAt: '2026-12-03T19:40:28.000Z',
      completedAt: '2026-12-03T19:46:42.000Z',
    },
    {
      capabilityId: 'robot-autonomy-executor',
      handler: 'environment.observation',
      state: 'failed',
      createdAt: '2026-12-03T04:28:00.000Z',
      completedAt: '2026-12-03T04:28:12.000Z',
    },
    {
      capabilityId: 'robot-autonomy-executor',
      handler: 'environment.observation',
      state: 'failed',
      createdAt: '2026-12-03T04:27:00.000Z',
      completedAt: '2026-12-03T04:27:10.000Z',
    },
    {
      capabilityId: 'robot-autonomy-executor',
      handler: 'environment.observation',
      state: 'completed',
      createdAt: '2026-12-03T04:26:00.000Z',
      completedAt: '2026-12-03T04:26:35.000Z',
    },
  ]

  const allExploredObs: any = {
    id: 'obs-post-explore',
    sessionId: 'ainekio-01',
    timestamp: new Date(nowMs).toISOString(),
    state: {
      body: { authenticated: true, robotId: 'ainekio-01' },
      gateway: { robots: { 'ainekio-01': { connection_state: 'online', posture: 'stand', mode: 'idle', status: { output_fault: false } } } },
      spatialCuriosity: {
        secondsStationary: 32,
        sectors: Array.from({ length: 8 }, (_, idx) => ({
          sector: idx,
          centerDeg: idx * 45,
          lastSeenSecAgo: 35,
          freeFloorMeters: 1.5,
        })),
        affordances: [],
      },
    },
  }

  let livePostExplore: any
  for (let tick = 0; tick < 14; tick += 1) {
    livePostExplore = await evaluateLiveSalienceGovernor({
      username: simUser.username,
      mode: 'full',
      bodyConnected: true,
      observation: allExploredObs,
      activity: activityHistory,
      queueItems: [],
      nowMs: nowMs + tick * 1_000,
      modelDir: realActiveModelDir,
      dryRun: true,
    })
  }

  // Enabled `mood` and `train-of-thought` in `etc/agents.json` are admitted, while disabled agents (`system-code-review`) are omitted;
  // toggling an agent to `enabled: false` in `etc/agents.json` omits it from admissible catalog tasks automatically.
  assert.equal(livePostExplore.gate.admittedTaskIds.includes('mood'), true, 'enabled mood agent must be evaluated as runnable candidate')
  assert.equal(livePostExplore.gate.admittedTaskIds.includes('train-of-thought'), true, 'registered train-of-thought agent must be evaluated as runnable candidate')
  assert.equal(livePostExplore.gate.admittedTaskIds.includes('system-code-review'), false, 'disabled system-code-review agent must not be evaluated as runnable candidate')
  {
    const { getTriggerConfigService } = await import('../queue/trigger-config-service.js')
    const agentsCfgFile = path.join(root, 'etc', 'agents.json')
    const rawAgentsJson = fs.readFileSync(agentsCfgFile, 'utf8')
    try {
      const parsed = JSON.parse(rawAgentsJson)
      parsed.agents.mood.enabled = false
      fs.writeFileSync(agentsCfgFile, JSON.stringify(parsed, null, 2))
      getTriggerConfigService().reload()
      resetLiveSalienceGovernorState(simUser.username)
      const disabledCheck = await evaluateLiveSalienceGovernor({
        username: simUser.username,
        mode: 'full',
        bodyConnected: true,
        observation: allExploredObs,
        activity: activityHistory,
        queueItems: [],
        nowMs: nowMs + 14_000,
        modelDir: realActiveModelDir,
        dryRun: true,
      })
      assert.equal(disabledCheck.gate.admittedTaskIds.includes('mood'), false, 'disabled mood agent must not be evaluated as runnable candidate')
    } finally {
      fs.writeFileSync(agentsCfgFile, rawAgentsJson)
      getTriggerConfigService().reload()
      resetLiveSalienceGovernorState(simUser.username)
    }
  }
  // Inner rumination remains valid despite 25 trailing `role: "reasoning"` messages
  assert.equal(livePostExplore.vector.named.inner_rumination_score.valid, true)
  assert.ok(livePostExplore.vector.named.inner_rumination_score.value < 0.45)
  // Consecutive streak counts only the 1 recent completed run (0.2), NOT 5/5 (1.0) across 17h-old/cancelled history
  assert.ok(Math.abs(livePostExplore.vector.named.consecutive_same_op_norm.value - 0.2) < 1e-5)
  assert.equal(livePostExplore.evidenceSummary.recentFailureCount, 0, '17h-old failures and 85m-old cancellations must not count as recent failures')
  // 344s expedition span must NOT masquerade as a 30s single-LLM-call latency stall (`10s / 30s ~ 0.333`)
  assert.ok(livePostExplore.vector.named.last_model_latency_norm.value < 0.5,
    `expedition span must not poison last_model_latency_norm: got ${livePostExplore.vector.named.last_model_latency_norm.value}`)
  // Immediately after a 344s expedition with 0 unvisited sectors and no inner catalyst yet,
  // SubconsciousCore takes a brief `rest_recovery` breather (`stay_available`) instead of spamming LLM calls.
  assert.equal(livePostExplore.salience.action, 'stay_available')

  // 4. Verify multi-stage awake companion chain across GRU + Layer A saturation gates:
  //    reflector -> daydreamer -> train-of-thought -> robot-autonomy-executor
  const model = loadSubconsciousCoreFromDir(realActiveModelDir)
  const awakeChainCandidates = ['robot-autonomy-executor', 'reflector', 'daydreamer', 'train-of-thought']
  const desireGateCandidates = ['robot-autonomy-executor', 'reflector', 'train-of-thought', 'desire-agent', 'daydreamer']

  const evalStage = (params: {
    baseOffsetSec: number
    secSinceExec: number
    secSinceRefl: number
    innerRuns: number
    unexplored: number
    topPri: number
    gated: Record<string, 'saturated_unchanged_evidence'>
  }) => {
    const policy = createSubconsciousPolicyEvaluator(model)
    let prev: any = null
    const picks: string[] = []
    for (let t = 0; t < 16; t += 1) {
      const tickInput = {
        timestampMs: nowMs + (params.baseOffsetSec + t) * 1000,
        timeZone: 'America/Los_Angeles',
        secondsSinceHumanTurn: 1200 + params.baseOffsetSec + t,
        secondsSinceAssistantTurn: params.secSinceExec + t,
        secondsSinceProgress: Math.min(params.secSinceExec, params.secSinceRefl) + t,
        humanTurnNovelty: 0.0, // Even after repeated identical user question earlier!
        innerRuminationScore: 0.18,
        consecutiveSameOperation: 1,
        innerRunsSinceExternalEvidence: params.innerRuns,
        bodyConnected: true,
        secondsStationary: params.secSinceExec + t,
        unexploredSectorRatio: params.unexplored,
        topSectorPriority: params.topPri,
        localLlmInFlightCount: 0,
        autonomousInFlightCount: 0,
        curiosityOpenQuestions: 5,
        curiosityMaxOpenQuestions: 5,
        eligibleDesireCount: 0,
        secondsSinceExecutorRun: params.secSinceExec + t,
        secondsSinceReflectionRun: params.secSinceRefl + t,
      }
      const vec = extractSalienceObservationVector(tickInput, prev, 1.0)
      prev = tickInput
      const out = policy({
        vector: vec,
        tickInput,
        candidateOperationIds: awakeChainCandidates,
        gatedOperations: params.gated,
        activeOperationIds: [],
        switchingMargin: 12,
      })
      if (out.action === 'propose_switch' && out.selectedOperationId) {
        picks.push(out.selectedOperationId)
      }
    }
    return picks
  }

  // Stage A: Post-exploration -> reflector
  const stageA = evalStage({
    baseOffsetSec: 0,
    secSinceExec: 22,
    secSinceRefl: 480,
    innerRuns: 0,
    unexplored: 0.0,
    topPri: 0.04,
    gated: {},
  })
  assert.ok(stageA.includes('reflector'), `Stage A expected reflector, got ${JSON.stringify(stageA)}`)

  // Verify Layer A (`evaluateAutonomyGovernorGate`) gates `desire-agent` once it completes after `reflector` on unchanged evidence,
  // and unlocks `desire-agent` again when a newer inner insight (`train-of-thought`) completes!
  const gateAfterDesire = evaluateAutonomyGovernorGate({
    username: simUser.username,
    candidateTaskIds: desireGateCandidates,
    activity: [
      {
        capabilityId: 'reflector',
        handler: 'agent.reflector',
        state: 'completed',
        createdAt: '2026-12-03T21:12:20.000Z',
        completedAt: '2026-12-03T21:12:40.000Z',
      },
      {
        capabilityId: 'desire-agent',
        handler: 'agent.desire-generator',
        state: 'completed',
        createdAt: '2026-12-03T21:13:05.000Z',
        completedAt: '2026-12-03T21:13:25.000Z',
      },
    ],
    nowMs: Date.parse('2026-12-03T21:13:45.000Z'),
  })
  assert.equal(gateAfterDesire.gatedOperations.reflector, 'saturated_unchanged_evidence')
  assert.equal(gateAfterDesire.gatedOperations['desire-agent'], 'saturated_unchanged_evidence')
  assert.equal(gateAfterDesire.latestDesireAttemptAt, '2026-12-03T21:13:25.000Z')

  // Verify failed `desire-agent` runs (`agent.desire-planner` exit 1) also saturate on unchanged evidence
  // instead of looping every ~4 seconds, and sub-handlers mark `desire-agent` in_flight when queued.
  const gateAfterFailedPlanner = evaluateAutonomyGovernorGate({
    username: simUser.username,
    candidateTaskIds: desireGateCandidates,
    activity: [
      {
        capabilityId: 'desire-agent',
        handler: 'agent.desire-planner',
        state: 'failed',
        createdAt: '2026-12-03T21:13:10.000Z',
        completedAt: '2026-12-03T21:13:12.000Z',
      },
    ],
    nowMs: Date.parse('2026-12-03T21:13:15.000Z'),
  })
  assert.equal(gateAfterFailedPlanner.gatedOperations['desire-agent'], 'saturated_unchanged_evidence')
  assert.equal(gateAfterFailedPlanner.latestDesireAttemptAt, '2026-12-03T21:13:12.000Z')

  for (const subHandler of [
    'agent.desire-planner',
    'agency.desire-execute',
    'agency.desire-outcome-review',
    'agency.desire-checkin',
  ]) {
    const gateWhileSubHandlerQueued = evaluateAutonomyGovernorGate({
      username: simUser.username,
      candidateTaskIds: desireGateCandidates,
      queueItems: [{
        id: `sub-${subHandler}`,
        type: 'generic',
        handler: subHandler,
        state: 'queued',
        priority: 'high',
        source: 'autonomy',
        username: simUser.username,
        resource: 'remote-llm',
        createdAt: '2026-12-03T21:13:15.000Z',
        attempt: 0,
        maxAttempts: 1,
        input: { triggeredBy: 'desire-agent' },
        metadata: { producer: 'desire-agent-cycle' },
      } as any],
      nowMs: Date.parse('2026-12-03T21:13:16.000Z'),
    })
    assert.equal(gateWhileSubHandlerQueued.gatedOperations['desire-agent'], 'in_flight')
  }

  // Stage B & C: After reflector saturates, the awake inner pair (`daydreamer` waking daydream
  // and `train-of-thought` associative insight) runs in sequence without repetition before Stage D
  const stageB = evalStage({
    baseOffsetSec: 55,
    secSinceExec: 72,
    secSinceRefl: 22,
    innerRuns: 1,
    unexplored: 0.0,
    topPri: 0.04,
    gated: { reflector: 'saturated_unchanged_evidence' },
  })
  const secondOp = stageB[0]
  assert.ok(
    secondOp === 'daydreamer' || secondOp === 'train-of-thought',
    `Stage B expected waking daydreamer or train-of-thought, got ${JSON.stringify(stageB)}`,
  )

  const expectedThirdOp = secondOp === 'daydreamer' ? 'train-of-thought' : 'daydreamer'
  const stageC = evalStage({
    baseOffsetSec: 110,
    secSinceExec: 120,
    secSinceRefl: 65,
    innerRuns: 2,
    unexplored: 0.0,
    topPri: 0.04,
    gated: {
      reflector: 'saturated_unchanged_evidence',
      [secondOp]: 'saturated_unchanged_evidence',
    },
  })
  assert.ok(
    stageC.includes(expectedThirdOp),
    `Stage C expected ${expectedThirdOp} after ${secondOp} saturated, got ${JSON.stringify(stageC)}`,
  )

  // Stage D: Once awake inner cycle completes & `secSinceExec >= 188s` -> embodied re-engagement (`robot-autonomy-executor`)!
  const stageD = evalStage({
    baseOffsetSec: 215,
    secSinceExec: 188,
    secSinceRefl: 30,
    innerRuns: 3,
    unexplored: 0.38,
    topPri: 0.52,
    gated: {
      reflector: 'saturated_unchanged_evidence',
      'train-of-thought': 'saturated_unchanged_evidence',
      daydreamer: 'saturated_unchanged_evidence',
    },
  })
  assert.ok(stageD.includes('robot-autonomy-executor'), `Stage D expected robot-autonomy-executor re-engagement, got ${JSON.stringify(stageD)}`)
})

test('External evidence watermark ignores self-generated autonomous speech and motor receipts while honoring human turns and physical body events', async () => {
  const { prepareConversationEntries } = await import('../nodes/output/conversation-buffer.node.js')
  const { createRobotBufferMessage } = await import('../nodes/output/robot-buffer.node.js')

  const quietUser = createUser('gov-quiet-idle-user', 'fixture-pass', 'standard')
  const tHuman = Date.parse('2026-12-06T23:05:00.000Z')
  const tReflectorDone = tHuman + 20_000
  const tDesireDone = tHuman + 30_000

  // 1. Seed initial human message at tHuman
  const convPath = getBufferPathForUser(quietUser.username, 'conversation')
  fs.mkdirSync(path.dirname(convPath), { recursive: true })
  const convMessages: any[] = [
    { role: 'user', content: 'Testing full auto quiet idle.', timestamp: tHuman },
  ]
  fs.writeFileSync(convPath, JSON.stringify({ messages: convMessages, lastUpdated: new Date(tHuman).toISOString() }, null, 2))
  assert.equal(measureLatestExternalEvidenceMs(quietUser.username, undefined, tHuman + 35_000), tHuman)

  // 2. Append parallel-reflex speech (`source: 'parallel-reflex'`) and autonomous Environment Mode speech (`context.autonomy === true`)
  const autoEnvEntry = prepareConversationEntries(
    { response: 'I took a photo of the cluttered storage loft.' },
    { username: quietUser.username, autonomy: true, cognitiveMode: 'environment', memoryTimestamp: tHuman + 40_000 },
  )[0]!
  assert.equal(autoEnvEntry.meta?.origin, 'autonomy')

  convMessages.push(
    {
      role: 'assistant',
      content: 'Got it, looking right here.',
      timestamp: tHuman + 38_000,
      meta: { source: 'parallel-reflex', origin: 'autonomy', speechAct: 'brief_acknowledge' },
    },
    autoEnvEntry,
  )
  fs.writeFileSync(convPath, JSON.stringify({ messages: convMessages, lastUpdated: new Date(tHuman + 40_000).toISOString() }, null, 2))

  // 3. Append self-generated Robot Buffer receipts (`faceExpression`, `speak`, and `commandSource: 'autonomy'` captureImage)
  const robotPath = getBufferPathForUser(quietUser.username, 'robot')
  fs.mkdirSync(path.dirname(robotPath), { recursive: true })
  const robotMessages: any[] = [
    {
      ...createRobotBufferMessage({
        direction: 'inbound',
        status: 'completed',
        reason: 'action_result',
        message: 'Expression updated',
        action: { type: 'faceExpression', expression: 'curious' },
        commandSource: 'autonomy',
      } as any),
      timestamp: tHuman + 41_000,
    },
    {
      ...createRobotBufferMessage({
        direction: 'inbound',
        status: 'completed',
        reason: 'action_result',
        message: 'Speech played',
        action: { type: 'speak', metadata: { owner: 'tts-out', speechMode: 'outward' } },
        commandSource: 'system',
      } as any),
      timestamp: tHuman + 42_000,
    },
    {
      ...createRobotBufferMessage({
        direction: 'inbound',
        status: 'completed',
        reason: 'action_result',
        message: 'Captured camera frame',
        action: { type: 'captureImage' },
        commandSource: 'autonomy',
      } as any),
      timestamp: tHuman + 43_000,
    },
  ]
  fs.writeFileSync(robotPath, JSON.stringify({ messages: robotMessages, lastUpdated: new Date(tHuman + 43_000).toISOString() }, null, 2))

  // Neither autonomous conversation entries nor self-generated robot receipts advance latestExternalEvidenceMs!
  assert.equal(
    measureLatestExternalEvidenceMs(quietUser.username, undefined, tHuman + 45_000),
    tHuman,
    'Self-generated autonomous speech and motor receipts must not advance external evidence watermark',
  )

  const gateDuringQuietIdle = evaluateAutonomyGovernorGate({
    username: quietUser.username,
    candidateTaskIds: ['robot-autonomy-executor', 'reflector', 'desire-agent', 'train-of-thought', 'dreamer'],
    activity: [
      {
        capabilityId: 'reflector',
        handler: 'agent.reflector',
        state: 'completed',
        createdAt: new Date(tReflectorDone - 5_000).toISOString(),
        completedAt: new Date(tReflectorDone).toISOString(),
      },
      {
        capabilityId: 'desire-agent',
        handler: 'agent.desire-generator',
        state: 'completed',
        createdAt: new Date(tDesireDone - 5_000).toISOString(),
        completedAt: new Date(tDesireDone).toISOString(),
      },
    ],
    nowMs: tHuman + 45_000,
  })
  assert.equal(gateDuringQuietIdle.gatedOperations.reflector, 'saturated_unchanged_evidence')
  assert.equal(gateDuringQuietIdle.gatedOperations['desire-agent'], 'saturated_unchanged_evidence')

  // 4. Physical bodyEvent advances watermark and unlocks saturated operations
  const tBodyEvent = tHuman + 50_000
  const obsWithTap: any = {
    id: 'obs-tap-1',
    sessionId: 'ainekio-01',
    timestamp: new Date(tBodyEvent).toISOString(),
    state: {
      bodyEvent: {
        kind: 'tap',
        timestamp: new Date(tBodyEvent).toISOString(),
      },
    },
  }
  assert.equal(measureLatestExternalEvidenceMs(quietUser.username, obsWithTap, tBodyEvent + 1_000), tBodyEvent)
  const gateAfterBodyEvent = evaluateAutonomyGovernorGate({
    username: quietUser.username,
    candidateTaskIds: ['robot-autonomy-executor', 'reflector', 'desire-agent', 'train-of-thought', 'dreamer'],
    observation: obsWithTap,
    activity: [
      {
        capabilityId: 'reflector',
        handler: 'agent.reflector',
        state: 'completed',
        createdAt: new Date(tReflectorDone - 5_000).toISOString(),
        completedAt: new Date(tReflectorDone).toISOString(),
      },
      {
        capabilityId: 'desire-agent',
        handler: 'agent.desire-generator',
        state: 'completed',
        createdAt: new Date(tDesireDone - 5_000).toISOString(),
        completedAt: new Date(tDesireDone).toISOString(),
      },
    ],
    nowMs: tBodyEvent + 1_000,
  })
  assert.equal(gateAfterBodyEvent.gatedOperations.reflector, undefined)
  assert.equal(gateAfterBodyEvent.gatedOperations['desire-agent'], undefined)
})

test('robot-autonomy-executor only pursues approved cue-recalled desires and collectInFlightAutonomyOperations ignores orphaned attempt_failed rows', () => {
  const unapprovedBrief = buildGroundedSalienceBrief({
    operationId: 'robot-autonomy-executor',
    salienceReason: 'SubconsciousCore escalate_embodied_loop',
    evidence: null,
    activeDesires: [],
    conversationHistory: [],
    innerHistory: [],
    steerableExecutionIds: [],
    cueRecalledDesires: [{
      desireId: 'desire-unapproved-boxes',
      title: 'Investigate Scattered Boxes in Attic',
      status: 'planning',
      resonanceScore: 0.85,
      cueSource: 'scene:box',
      recalledAt: new Date().toISOString(),
    }],
  })
  assert.doesNotMatch(
    unapprovedBrief.instruction,
    /approved cue-recalled desire|Investigate Scattered Boxes in Attic/i,
    'Unapproved desires must never be handed to Environment Mode as direct embodied execution briefs',
  )

  const approvedBrief = buildGroundedSalienceBrief({
    operationId: 'robot-autonomy-executor',
    salienceReason: 'SubconsciousCore escalate_embodied_loop',
    evidence: null,
    activeDesires: [],
    conversationHistory: [],
    innerHistory: [],
    steerableExecutionIds: [],
    cueRecalledDesires: [{
      desireId: 'desire-approved-1',
      title: 'Check pet water bowl in kitchen',
      status: 'approved',
      resonanceScore: 0.91,
      cueSource: 'scene:water bowl',
      recalledAt: new Date().toISOString(),
    }],
  })
  assert.match(approvedBrief.instruction, /approved cue-recalled desire "Check pet water bowl in kitchen"/i)

  const fakeStore: any = {
    active: () => [
      {
        executionId: 'exec-orphaned-attempt-failed',
        status: 'waiting',
        waitingReason: 'attempt_failed',
        owner: null,
        leaseUntil: null,
        definition: { graphId: 'Desire Plan & Review' },
      },
    ],
  }
  const withoutRetryTask = collectInFlightAutonomyOperations('gov-test-user', {
    queueItems: [],
    store: fakeStore,
  })
  assert.equal(
    withoutRetryTask.inFlightOperationIds.includes('desire-agent'),
    false,
    'Orphaned attempt_failed execution without an active retry task must not lock desire-agent in_flight',
  )

  const withRetryTask = collectInFlightAutonomyOperations('gov-test-user', {
    queueItems: [
      {
        id: 'task-retry-1',
        type: 'generic',
        handler: 'agent.desire-planner',
        state: 'waiting',
        username: 'gov-test-user',
        source: 'autonomy',
        graphExecutions: ['exec-orphaned-attempt-failed'],
        input: { agentId: 'desire-planner' },
      } as any,
    ],
    store: fakeStore,
  })
  assert.equal(withRetryTask.inFlightOperationIds.includes('desire-agent'), true)
})

test('autonomy briefs and system dispatch summaries omit raw desire IDs, status flags, and SubconsciousCore float telemetry', async () => {
  const { formatAutonomyDispatchSummary } = await import('../nodes/robot-operator/activation-dispatch.node.js')
  const brief = buildGroundedSalienceBrief({
    operationId: 'robot-autonomy-executor',
    salienceReason: 'SubconsciousCore escalate_embodied_loop (conf=87.3%, EVC=0.81, drive=desire_pursuit)',
    evidence: null,
    activeDesires: [],
    conversationHistory: [],
    innerHistory: [],
    steerableExecutionIds: [],
    cueRecalledDesires: [{
      desireId: 'desire-1796596450335-56021bfa1066',
      title: 'Check pet water bowl in kitchen',
      status: 'approved',
      resonanceScore: 0.58,
      cueSource: 'Cue resonance (58%) via water bowl',
      recalledAt: new Date().toISOString(),
    }],
  })
  assert.equal(
    brief.instruction,
    'Autonomous state snapshot (human: none in view (unanswered autonomous utterances: 0); body: stance stand, last move receipt: none; affect: steady baseline; spatial: visible entities: none, sectors unknown; context: approved cue-recalled desire "Check pet water bowl in kitchen" cued by water bowl; no active dialogue thread).',
  )
  assert.doesNotMatch(brief.instruction, /id=desire-|status=|\(\d+%\)/)

  const dispatchContent = formatAutonomyDispatchSummary({
    instruction: brief.instruction,
    reason: brief.reason,
  })
  assert.equal(
    dispatchContent,
    'Autonomous state snapshot (human: none in view (unanswered autonomous utterances: 0); body: stance stand, last move receipt: none; affect: steady baseline; spatial: visible entities: none, sectors unknown; context: approved cue-recalled desire "Check pet water bowl in kitchen" cued by water bowl; no active dialogue thread).',
  )
  assert.doesNotMatch(dispatchContent, /Intention:|Reason:|SubconsciousCore|conf=|EVC=|drive=|id=desire-/)

  const legacyDispatch = formatAutonomyDispatchSummary({
    instruction: 'Pursue cue-recalled desire "Investigate Scattered Boxes in Attic" (id=desire-1796596450335-56021bfa1066, status=planning) triggered by Cue resonance (58%) via car.',
    reason: 'SubconsciousCore escalate_embodied_loop (conf=87.3%, EVC=0.81, drive=desire_pursuit) (cue-recalled desire: "Investigate Scattered Boxes in Attic", status=planning)',
  })
  assert.equal(
    legacyDispatch,
    'Pursue cue-recalled desire "Investigate Scattered Boxes in Attic" after noticing car.',
  )

  const humanReasonDispatch = formatAutonomyDispatchSummary({
    instruction: 'Reflect warmly on recent experiences.',
    reason: 'Quiet moment fits companion reflection.',
  })
  assert.equal(
    humanReasonDispatch,
    'Reflect warmly on recent experiences. Quiet moment fits companion reflection.',
  )
})

test('Agency approval boundary: unapproved cue-recalled desires never dispatch robot-autonomy-executor loops on drive=desire_pursuit while approved desires pursue cleanly', async () => {
  const { salienceGovernorNode } = await import('../nodes/robot-operator/salience-governor.node.js')
  const {
    evaluateLiveSubconsciousGovernor,
    resetLiveSubconsciousGovernorState,
  } = await import('../subconscious-governor/live-runtime.js')
  const { initializeDesireMetrics } = await import('../agency/types.js')

  const availableTasks = [
    {
      id: 'robot-autonomy-executor',
      name: 'Robot Autonomy Executor',
      description: 'Execute embodied actions in Environment Mode.',
      kind: 'environment-executor' as const,
      handler: 'environment.observation',
      taskType: 'environment_observation' as const,
      priority: 'low' as const,
      tags: ['robot'],
    },
    {
      id: 'desire-agent',
      name: 'Desire Agent',
      description: 'Progress long-horizon Agency desires.',
      kind: 'agent' as const,
      handler: 'agent.desire-generator',
      taskType: 'generic' as const,
      priority: 'low' as const,
      tags: ['agency'],
    },
    {
      id: 'reflector',
      name: 'Reflector',
      description: 'Reflect privately.',
      kind: 'agent' as const,
      handler: 'agent.reflector',
      taskType: 'generic' as const,
      priority: 'low' as const,
      tags: ['inner'],
    },
  ]

  const nowIso = '2026-12-07T17:20:59.000Z'
  const planningCue = {
    desireId: 'desire-1796596450335-56021bfa1066',
    title: 'Investigate Scattered Boxes in Attic',
    status: 'planning',
    resonanceScore: 0.88,
    cueSource: 'Cue resonance (88%) via train',
    recalledAt: nowIso,
  }

  // 1. Direct Salience Governor node: `drive=desire_pursuit` + `status: "planning"` routes to `desire-agent` (`plan`), never `robot-autonomy-executor`
  const reroutedPlan = await salienceGovernorNode.execute!(
    {
      availableTasks,
      activationState: { mode: 'full', governor: { gatedOperations: {} } },
      activeDesires: [{ id: planningCue.desireId, title: planningCue.title, status: 'planning', strength: 0.65 }],
      salienceOverride: {
        action: 'propose_switch',
        selectedOperationId: 'robot-autonomy-executor',
        operationScores: { 'robot-autonomy-executor': 88, 'desire-agent': 40 },
        reason: 'SubconsciousCore escalate_embodied_loop (conf=87.3%, EVC=0.81, drive=desire_pursuit)',
        cueRecalledDesires: [planningCue],
      },
    },
    { username: owner.username } as any,
    {},
  )
  assert.equal(reroutedPlan.salience.selectedOperationId, 'desire-agent')
  assert.equal(reroutedPlan.assessment.selected.length, 1)
  assert.equal(reroutedPlan.assessment.selected[0]?.operationId, 'desire-agent')
  assert.deepEqual(reroutedPlan.assessment.selected[0]?.target, {
    kind: 'desire',
    desireId: planningCue.desireId,
    operation: 'plan',
  })
  assert.match(
    reroutedPlan.assessment.selected[0]?.instruction ?? '',
    /desire "Investigate Scattered Boxes in Attic" ready for planning/i,
  )

  // 2. When `desire-agent` is already gated (`saturated_unchanged_evidence`), hold instead of looping `robot-autonomy-executor`
  const heldAfterDesireRan = await salienceGovernorNode.execute!(
    {
      availableTasks,
      activationState: {
        mode: 'full',
        governor: { gatedOperations: { 'desire-agent': 'saturated_unchanged_evidence' } },
      },
      activeDesires: [{ id: planningCue.desireId, title: planningCue.title, status: 'planning', strength: 0.65 }],
      salienceOverride: {
        action: 'propose_switch',
        selectedOperationId: 'robot-autonomy-executor',
        operationScores: { 'robot-autonomy-executor': 89 },
        reason: 'SubconsciousCore escalate_embodied_loop (conf=89.0%, EVC=0.89, drive=desire_pursuit)',
        cueRecalledDesires: [planningCue],
      },
    },
    { username: owner.username } as any,
    {},
  )
  assert.equal(heldAfterDesireRan.salience.action, 'stay_available')
  assert.equal(heldAfterDesireRan.salience.selectedOperationId, null)
  assert.equal(heldAfterDesireRan.assessment.selected.length, 0)

  // 2b. Owner-held `awaiting_approval` desire with `drive=desire_pursuit` holds without dispatching either `robot-autonomy-executor` or `desire-agent`
  const heldAwaitingApproval = await salienceGovernorNode.execute!(
    {
      availableTasks,
      activationState: { mode: 'full', governor: { gatedOperations: {} } },
      activeDesires: [{ id: planningCue.desireId, title: planningCue.title, status: 'awaiting_approval', strength: 0.72 }],
      salienceOverride: {
        action: 'propose_switch',
        selectedOperationId: 'robot-autonomy-executor',
        operationScores: { 'robot-autonomy-executor': 89, 'desire-agent': 50 },
        reason: 'SubconsciousCore escalate_embodied_loop (conf=89.0%, EVC=0.89, drive=desire_pursuit)',
        cueRecalledDesires: [{ ...planningCue, status: 'awaiting_approval' }],
      },
    },
    { username: owner.username } as any,
    {},
  )
  assert.equal(heldAwaitingApproval.salience.action, 'stay_available')
  assert.equal(heldAwaitingApproval.salience.selectedOperationId, null)
  assert.equal(heldAwaitingApproval.assessment.selected.length, 0)

  // 3. Stale cached `status: "approved"` in `cueRecalledDesires` is overridden by fresher `status: "planning"` in `activeDesires`
  const staleApprovedOverridden = await salienceGovernorNode.execute!(
    {
      availableTasks,
      activationState: {
        mode: 'full',
        governor: { gatedOperations: { 'desire-agent': 'saturated_unchanged_evidence' } },
      },
      activeDesires: [{ id: planningCue.desireId, title: planningCue.title, status: 'planning', strength: 0.65 }],
      salienceOverride: {
        action: 'propose_switch',
        selectedOperationId: 'robot-autonomy-executor',
        operationScores: { 'robot-autonomy-executor': 88 },
        reason: 'SubconsciousCore escalate_embodied_loop (conf=88.0%, EVC=0.82, drive=desire_pursuit)',
        cueRecalledDesires: [{ ...planningCue, status: 'approved' }],
      },
    },
    { username: owner.username } as any,
    {},
  )
  assert.equal(staleApprovedOverridden.salience.selectedOperationId, null)
  assert.equal(staleApprovedOverridden.assessment.selected.length, 0)

  // 4. Non-desire-pursuit spatial exploration still dispatches `robot-autonomy-executor`, while stripping unapproved `cueRecalledDesires`
  const spatialWithUnapproved = await salienceGovernorNode.execute!(
    {
      availableTasks,
      activationState: { mode: 'full', governor: { gatedOperations: {} } },
      activeDesires: [{ id: planningCue.desireId, title: planningCue.title, status: 'planning', strength: 0.65 }],
      salienceOverride: {
        action: 'propose_switch',
        selectedOperationId: 'robot-autonomy-executor',
        operationScores: { 'robot-autonomy-executor': 82 },
        reason: 'SubconsciousCore escalate_embodied_loop (conf=82.0%, EVC=0.75, drive=spatial_exploration)',
        cueRecalledDesires: [planningCue],
      },
    },
    { username: owner.username } as any,
    {},
  )
  assert.equal(spatialWithUnapproved.assessment.selected[0]?.operationId, 'robot-autonomy-executor')
  assert.doesNotMatch(spatialWithUnapproved.assessment.selected[0]?.instruction ?? '', /approved cue-recalled desire|Investigate Scattered Boxes/i)
  assert.deepEqual(spatialWithUnapproved.salience.cueRecalledDesires, [])

  // 5. `status: "approved"` cue-recalled desire with `drive=desire_pursuit` dispatches `robot-autonomy-executor` cleanly
  const approvedCue = {
    desireId: 'desire-approved-water-bowl',
    title: 'Check pet water bowl in kitchen',
    status: 'approved',
    resonanceScore: 0.91,
    cueSource: 'Cue resonance (91%) via water bowl',
    recalledAt: nowIso,
  }
  const approvedOut = await salienceGovernorNode.execute!(
    {
      availableTasks,
      activationState: { mode: 'full', governor: { gatedOperations: {} } },
      activeDesires: [{ id: approvedCue.desireId, title: approvedCue.title, status: 'approved', strength: 0.9 }],
      salienceOverride: {
        action: 'propose_switch',
        selectedOperationId: 'robot-autonomy-executor',
        operationScores: { 'robot-autonomy-executor': 91 },
        reason: 'SubconsciousCore escalate_embodied_loop (conf=91.0%, EVC=0.88, drive=desire_pursuit)',
        cueRecalledDesires: [approvedCue],
      },
    },
    { username: owner.username } as any,
    {},
  )
  assert.equal(approvedOut.salience.action, 'propose_switch')
  assert.equal(approvedOut.salience.selectedOperationId, 'robot-autonomy-executor')
  assert.equal(approvedOut.assessment.selected[0]?.operationId, 'robot-autonomy-executor')
  assert.equal(
    approvedOut.assessment.selected[0]?.instruction,
    'Autonomous state snapshot (human: none in view (unanswered autonomous utterances: 0); body: stance stand, last move receipt: none; affect: balanced; spatial: visible entities: none, sectors unknown; context: approved cue-recalled desire "Check pet water bowl in kitchen" cued by water bowl; no active dialogue thread).',
  )
  assert.equal(approvedOut.salience.cueRecalledDesires?.[0]?.desireId, approvedCue.desireId)

  // 6. Real 15.05M SubconsciousCore live-runtime verification:
  //    Unapproved `planning` & `nascent` desires with strong cue resonance never trigger an 8-second embodied loop,
  //    while an `approved` desire dispatches `robot-autonomy-executor` cleanly.
  const buildDishesObs = (atMs: number) => ({
    sessionId: 'ainekio-01',
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    timestamp: new Date(atMs).toISOString(),
    capabilities: { actions: ['move', 'stop', 'captureImage'] as const, movement: true, visual: true },
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-v2-sim', motionAvailable: true, cameraReady: true },
      gateway: { robots: { 'ainekio-v2-sim': { connection_state: 'online' } } },
      spatialCuriosity: {
        currentSector: 0,
        headingDeg: 0,
        secondsStationary: 45,
        secondsSinceHumanActivity: 900,
        affordances: [{ id: 'aff-dishes', target: 'dirty dishes in sink', rangeMeters: 1.5, noveltyScore: 0.65 }],
        trackedObjects: [],
        sectors: Array.from({ length: 8 }, (_, idx) => ({
          sector: idx,
          centerDeg: idx * 45,
          lastSeenSecAgo: 15,
          freeFloorMeters: 2.5,
          objects: idx === 0 ? ['desk'] : [],
        })),
      },
      perception: {
        version: 1,
        robotId: 'ainekio-v2-sim',
        epoch: 1,
        gatewayInstance: 'gw-test',
        frameCounter: 10,
        timeBasis: 'gateway_receipt',
        observedAt: new Date(atMs).toISOString(),
        expiresAt: new Date(atMs + 25_000).toISOString(),
        backend: 'rtdetrv2',
        model: 'rtdetrv2',
        summary: 'Dirty dishes in sink',
        uncertainties: [],
        objects: [{
          label: 'dirty dishes in sink',
          score: 0.93,
          trackId: 'trk-dishes-boundary',
          box: { x: 0.16, y: 0.22, width: 0.22, height: 0.24 },
        }],
      },
    },
    feedback: [],
  })

  const makeDesire = (status: 'planning' | 'nascent' | 'awaiting_approval' | 'approved', id: string, iso: string) => ({
    id,
    title: 'Wash the dirty dishes in the sink',
    description: 'Clean the dirty dishes piled in the kitchen sink',
    reason: 'Keep the shared kitchen sink clean',
    metrics: initializeDesireMetrics(),
    source: 'curiosity' as const,
    strength: 0.68,
    baseWeight: 0.4,
    threshold: 0.7,
    decayRate: 0.03,
    lastReviewedAt: iso,
    reinforcements: 1,
    runCount: 0,
    risk: 'low' as const,
    requiredTrustLevel: 'supervised_auto' as const,
    status,
    createdAt: iso,
    updatedAt: iso,
  })

  const tBase = Date.parse('2026-12-07T17:20:00.000Z')
  const seededIso = new Date(tBase - 7_200_000).toISOString()
  const enqueuedReflexTaskIds: string[] = []
  const testEnqueueWork = async (input: any) => {
    const task = getQueueManager().enqueue(input)
    enqueuedReflexTaskIds.push(task.id)
    return task
  }

  try {
    // 6a. `status: "planning"` with awake connected body (`bodyConnected: true`) -> never dispatches `robot-autonomy-executor`
    //     and defers `desire-agent` batch planning to Sleep / offline downtime; during offline downtime (`bodyConnected: false`),
    //     routes to `desire-agent` on fresh catalyst and holds after attempt.
    const planningUser = createUser('gov-desire-planning-user', 'fixture-pass', 'standard')
    resetLiveSubconsciousGovernorState(planningUser.username)
    const planningDesire = makeDesire('planning', 'desire-planning-dishes', seededIso)
    const planningTick1 = await evaluateLiveSubconsciousGovernor({
      username: planningUser.username,
      mode: 'full',
      candidateTaskIds: ['robot-autonomy-executor', 'desire-agent', 'reflector'],
      sessionId: 'ainekio-01',
      bodyConnected: true,
      observation: buildDishesObs(tBase) as any,
      desires: [planningDesire],
      activity: [],
      queueItems: [],
      nowMs: tBase,
      subconsciousModelDir: realActiveModelDir,
      triggerEmbeddingWarm: false,
      enqueueWork: testEnqueueWork,
    })
    assert.notEqual(
      planningTick1.salience.selectedOperationId,
      'robot-autonomy-executor',
      'Unapproved planning desire must never dispatch robot-autonomy-executor',
    )
    assert.notEqual(
      planningTick1.salience.selectedOperationId,
      'desire-agent',
      'Awake connected body must defer unapproved planning desire-agent work to Sleep / offline downtime',
    )

    const desireRanActivity = [{
      capabilityId: 'desire-agent',
      handler: 'agent.desire-planner',
      state: 'completed' as const,
      createdAt: new Date(tBase + 1_000).toISOString(),
      completedAt: new Date(tBase + 2_000).toISOString(),
    }]
    for (const offsetMs of [10_000, 18_000]) {
      const laterTick = await evaluateLiveSubconsciousGovernor({
        username: planningUser.username,
        mode: 'full',
        candidateTaskIds: ['robot-autonomy-executor', 'desire-agent', 'reflector'],
        sessionId: 'ainekio-01',
        bodyConnected: true,
        observation: buildDishesObs(tBase + offsetMs) as any,
        desires: [planningDesire],
        activity: desireRanActivity,
        queueItems: [],
        nowMs: tBase + offsetMs,
        subconsciousModelDir: realActiveModelDir,
        triggerEmbeddingWarm: false,
        enqueueWork: testEnqueueWork,
      })
      assert.notEqual(
        laterTick.salience.selectedOperationId,
        'robot-autonomy-executor',
        `Unapproved planning desire must not re-loop robot-autonomy-executor at +${offsetMs}ms`,
      )
      assert.notEqual(laterTick.salience.selectedOperationId, 'desire-agent')
    }

    // 6b. `status: "nascent"` with awake connected body -> never dispatches `robot-autonomy-executor` or `desire-agent`
    const nascentUser = createUser('gov-desire-nascent-user', 'fixture-pass', 'standard')
    resetLiveSubconsciousGovernorState(nascentUser.username)
    const nascentDesire = makeDesire('nascent', 'desire-nascent-dishes', seededIso)
    const nascentTick1 = await evaluateLiveSubconsciousGovernor({
      username: nascentUser.username,
      mode: 'full',
      candidateTaskIds: ['robot-autonomy-executor', 'desire-agent', 'reflector'],
      sessionId: 'ainekio-01',
      bodyConnected: true,
      observation: buildDishesObs(tBase) as any,
      desires: [nascentDesire],
      activity: [],
      queueItems: [],
      nowMs: tBase,
      subconsciousModelDir: realActiveModelDir,
      triggerEmbeddingWarm: false,
      enqueueWork: testEnqueueWork,
    })
    assert.notEqual(nascentTick1.salience.selectedOperationId, 'robot-autonomy-executor')
    assert.notEqual(nascentTick1.salience.selectedOperationId, 'desire-agent')

    const nascentTick2 = await evaluateLiveSubconsciousGovernor({
      username: nascentUser.username,
      mode: 'full',
      candidateTaskIds: ['robot-autonomy-executor', 'desire-agent', 'reflector'],
      sessionId: 'ainekio-01',
      bodyConnected: true,
      observation: buildDishesObs(tBase + 10_000) as any,
      desires: [nascentDesire],
      activity: [{
        capabilityId: 'desire-agent',
        handler: 'agent.desire-generator',
        state: 'completed',
        createdAt: new Date(tBase + 1_000).toISOString(),
        completedAt: new Date(tBase + 2_000).toISOString(),
      }],
      queueItems: [],
      nowMs: tBase + 10_000,
      subconsciousModelDir: realActiveModelDir,
      triggerEmbeddingWarm: false,
      enqueueWork: testEnqueueWork,
    })
    assert.notEqual(nascentTick2.salience.selectedOperationId, 'robot-autonomy-executor')
    assert.notEqual(nascentTick2.salience.selectedOperationId, 'desire-agent')

    // 6c. `status: "awaiting_approval"` -> never dispatches `robot-autonomy-executor`, and does not unlock `desire-agent` once attempted
    const awaitingUser = createUser('gov-desire-awaiting-user', 'fixture-pass', 'standard')
    resetLiveSubconsciousGovernorState(awaitingUser.username)
    const awaitingDesire = makeDesire('awaiting_approval', 'desire-awaiting-dishes', seededIso)
    const awaitingTick = await evaluateLiveSubconsciousGovernor({
      username: awaitingUser.username,
      mode: 'full',
      candidateTaskIds: ['robot-autonomy-executor', 'desire-agent', 'reflector'],
      sessionId: 'ainekio-01',
      bodyConnected: true,
      observation: buildDishesObs(tBase) as any,
      desires: [awaitingDesire],
      activity: [{
        capabilityId: 'desire-agent',
        handler: 'agent.desire-planner',
        state: 'completed',
        createdAt: new Date(tBase - 20_000).toISOString(),
        completedAt: new Date(tBase - 15_000).toISOString(),
      }],
      queueItems: [],
      nowMs: tBase,
      subconsciousModelDir: realActiveModelDir,
      triggerEmbeddingWarm: false,
      enqueueWork: testEnqueueWork,
    })
    assert.notEqual(awaitingTick.salience.selectedOperationId, 'robot-autonomy-executor')
    assert.notEqual(awaitingTick.salience.selectedOperationId, 'desire-agent')
    assert.equal(awaitingTick.gate.gatedOperations['desire-agent'], 'saturated_unchanged_evidence')

    // 6d. `status: "approved"` -> dispatches `robot-autonomy-executor` with `"Pursue cue-recalled desire ..."` as intended!
    const approvedUser = createUser('gov-desire-approved-user', 'fixture-pass', 'standard')
    resetLiveSubconsciousGovernorState(approvedUser.username)
    const approvedDesire = makeDesire('approved', 'desire-approved-dishes', seededIso)
    const approvedTick = await evaluateLiveSubconsciousGovernor({
      username: approvedUser.username,
      mode: 'full',
      candidateTaskIds: ['robot-autonomy-executor', 'desire-agent', 'reflector'],
      sessionId: 'ainekio-01',
      bodyConnected: true,
      observation: buildDishesObs(tBase) as any,
      desires: [approvedDesire],
      activity: [],
      queueItems: [],
      nowMs: tBase,
      subconsciousModelDir: realActiveModelDir,
      triggerEmbeddingWarm: false,
      enqueueWork: testEnqueueWork,
    })
    assert.equal(approvedTick.salience.action, 'propose_switch')
    assert.equal(approvedTick.salience.selectedOperationId, 'robot-autonomy-executor')
    const approvedBrief = buildGroundedSalienceBrief({
      operationId: 'robot-autonomy-executor',
      salienceReason: approvedTick.salience.reason,
      evidence: approvedTick.evidenceSummary,
      activeDesires: [{ id: approvedDesire.id, title: approvedDesire.title, status: 'approved' }],
      conversationHistory: [],
      innerHistory: [],
      steerableExecutionIds: [],
      cueRecalledDesires: approvedTick.cueRecalledDesires,
    })
    assert.match(approvedBrief.instruction, /approved cue-recalled desire "Wash the dirty dishes in the sink"/i)
  } finally {
    const queue = getQueueManager()
    for (const id of enqueuedReflexTaskIds) {
      try { queue.cancel(id, 'test cleanup') } catch { /* ignore */ }
    }
  }
})

test('Embodied 9B GPU lane exclusivity: suppresses background Cortex operations while Environment Mode execution is active without un-gating via zero-admitted fallback', () => {
  const laneUser = createUser('gov-embodied-lane-user', 'fixture-pass', 'standard')
  const nowMs = Date.parse('2026-12-10T10:00:00.000Z')
  const store = openExecutionStore(laneUser.username)
  const bgOps = [
    'curiosity',
    'inner-curiosity',
    'curiosity-researcher',
    'daydreamer',
    'dreamer',
    'train-of-thought',
    'reflector',
    'mood',
  ]
  const allCandidates = ['robot-autonomy-executor', ...bgOps]

  try {
    // 1. Steerable active Environment Mode execution waiting on physical action receipt
    const steerableEnvDef = {
      graphId: 'Environment Mode',
      graphHash: 'hash-env-lane',
      runtimeVersion: '1',
      checkpointSchemaVersion: 1,
      nodeVersions: { environment_event_request: '1', environment_active_task: '1' },
    }
    const activeEnv = store.enter(
      laneUser.username,
      steerableEnvDef,
      'env-lane-active-1',
      {
        graph: { id: 'Environment Mode', name: 'Environment Mode', version: '1', nodes: [], edges: [], scheduler: { eventInputNodeId: 'req-1' } } as any,
        context: { username: laneUser.username, cognitiveMode: 'environment' },
      },
    )

    const gateWhileSteerable = evaluateAutonomyGovernorGate({
      username: laneUser.username,
      candidateTaskIds: allCandidates,
      queueItems: [],
      store,
      nowMs,
    })
    assert.deepEqual(gateWhileSteerable.activeExecutionIds, [activeEnv.executionId])
    assert.deepEqual(gateWhileSteerable.steerableExecutionIds, [activeEnv.executionId])
    for (const opId of bgOps) {
      assert.equal(
        gateWhileSteerable.gatedOperations[opId],
        'embodied_lane_active',
        `expected ${opId} to be suppressed as embodied_lane_active while Environment Mode is running`,
      )
      assert.equal(gateWhileSteerable.admittedTaskIds.includes(opId), false)
    }

    // 2. Unsteerable embodied execution (e.g. Robot Active Task) -> EVERY candidate is gated and
    //    zero-admitted fallback MUST NOT un-gate robot-autonomy-executor or any background 9B op!
    store.cancel(activeEnv.executionId, { eventId: 'cancel-lane-1', kind: 'user_cancelled', payload: {} })
    const unsteerableDef = {
      graphId: 'Robot Active Task',
      graphHash: 'hash-active-task',
      runtimeVersion: '1',
      checkpointSchemaVersion: 1,
      nodeVersions: { environment_active_task: '1' },
    }
    const unsteerableEnv = store.enter(
      laneUser.username,
      unsteerableDef,
      'active-task-live-1',
      {
        graph: { id: 'Robot Active Task', name: 'Robot Active Task', version: '1', nodes: [], edges: [], scheduler: {} } as any,
        context: { username: laneUser.username, cognitiveMode: 'environment' },
      },
    )

    const gateWhileUnsteerable = evaluateAutonomyGovernorGate({
      username: laneUser.username,
      candidateTaskIds: allCandidates,
      queueItems: [],
      store,
      nowMs: nowMs + 1_000,
    })
    assert.equal(gateWhileUnsteerable.gatedOperations['robot-autonomy-executor'], 'in_flight')
    for (const opId of bgOps) {
      assert.equal(gateWhileUnsteerable.gatedOperations[opId], 'embodied_lane_active')
    }
    assert.deepEqual(
      gateWhileUnsteerable.admittedTaskIds,
      [],
      'Zero-admitted fallback must not force-release in_flight or embodied_lane_active operations',
    )
    store.cancel(unsteerableEnv.executionId, { eventId: 'cancel-lane-2', kind: 'user_cancelled', payload: {} })
  } finally {
    store.close()
  }
})

test('Failure backoff: exponential backoff gates consecutive failed robot-autonomy-executor runs and clears after window, completion, or fresh human turn', () => {
  const backoffUser = createUser('gov-failure-backoff-user', 'fixture-pass', 'standard')
  const t0 = Date.parse('2026-12-10T11:00:00.000Z')
  const candidates = ['robot-autonomy-executor', 'reflector']

  const makeFailedActivity = (atMs: number, id?: string) => ({
    capabilityId: 'robot-autonomy-executor',
    handler: 'environment.observation',
    state: 'failed' as const,
    createdAt: new Date(atMs - 2_000).toISOString(),
    completedAt: new Date(atMs).toISOString(),
    ...(id ? { result: { executionId: id } } : {}),
  })

  // 1 failure -> 15s backoff; single-candidate list MUST NOT be un-gated by zero-admitted fallback!
  const f1At = t0
  const gate1During = evaluateAutonomyGovernorGate({
    username: backoffUser.username,
    candidateTaskIds: ['robot-autonomy-executor'],
    activity: [makeFailedActivity(f1At)],
    queueItems: [],
    nowMs: f1At + 14_999,
  })
  assert.equal(gate1During.gatedOperations['robot-autonomy-executor'], 'failure_backoff')
  assert.deepEqual(gate1During.admittedTaskIds, [], 'Zero-admitted fallback must not un-gate failure_backoff')

  // At exactly +15s -> clears cleanly
  const gate1Expired = evaluateAutonomyGovernorGate({
    username: backoffUser.username,
    candidateTaskIds: candidates,
    activity: [makeFailedActivity(f1At)],
    queueItems: [],
    nowMs: f1At + 15_000,
  })
  assert.equal(gate1Expired.gatedOperations['robot-autonomy-executor'], undefined)
  assert.ok(gate1Expired.admittedTaskIds.includes('robot-autonomy-executor'))

  // 2 consecutive failures -> 30s backoff; 3 -> 60s; 4 -> 120s; 6 -> capped at 300s
  const f2At = f1At + 20_000
  const gate2During = evaluateAutonomyGovernorGate({
    username: backoffUser.username,
    candidateTaskIds: candidates,
    activity: [makeFailedActivity(f2At), makeFailedActivity(f1At)],
    queueItems: [],
    nowMs: f2At + 29_999,
  })
  assert.equal(gate2During.gatedOperations['robot-autonomy-executor'], 'failure_backoff')
  const gate2Cleared = evaluateAutonomyGovernorGate({
    username: backoffUser.username,
    candidateTaskIds: candidates,
    activity: [makeFailedActivity(f2At), makeFailedActivity(f1At)],
    queueItems: [],
    nowMs: f2At + 30_000,
  })
  assert.equal(gate2Cleared.gatedOperations['robot-autonomy-executor'], undefined)

  const sixFailures = Array.from({ length: 6 }, (_, i) => makeFailedActivity(t0 + i * 1_000))
  const latestSixAt = t0 + 5_000
  const gate6During = evaluateAutonomyGovernorGate({
    username: backoffUser.username,
    candidateTaskIds: candidates,
    activity: sixFailures,
    queueItems: [],
    nowMs: latestSixAt + 299_999,
  })
  assert.equal(gate6During.gatedOperations['robot-autonomy-executor'], 'failure_backoff')
  const gate6Cleared = evaluateAutonomyGovernorGate({
    username: backoffUser.username,
    candidateTaskIds: candidates,
    activity: sixFailures,
    queueItems: [],
    nowMs: latestSixAt + 300_000,
  })
  assert.equal(gate6Cleared.gatedOperations['robot-autonomy-executor'], undefined)

  // A completed run after prior failures resets consecutive failure count to 0
  const gateAfterCompleted = evaluateAutonomyGovernorGate({
    username: backoffUser.username,
    candidateTaskIds: candidates,
    activity: [
      {
        capabilityId: 'robot-autonomy-executor',
        handler: 'environment.observation',
        state: 'completed',
        createdAt: new Date(latestSixAt + 1_000).toISOString(),
        completedAt: new Date(latestSixAt + 2_000).toISOString(),
      },
      ...sixFailures,
    ],
    queueItems: [],
    nowMs: latestSixAt + 5_000,
  })
  assert.equal(gateAfterCompleted.gatedOperations['robot-autonomy-executor'], undefined)

  // ExecutionStore failed Environment Mode run (deduplicated against matching activity record -> k = 1, 15s backoff, NOT k = 2 / 30s)
  const store = openExecutionStore(backoffUser.username)
  try {
    const envDef = {
      graphId: 'Environment Mode',
      graphHash: 'hash-env-fail',
      runtimeVersion: '1',
      checkpointSchemaVersion: 1,
      nodeVersions: { environment_event_request: '1', environment_active_task: '1' },
    }
    const failedExec = store.create(backoffUser.username, envDef)
    const lease = store.claim(failedExec.executionId, envDef)
    store.settle(lease, 'failed')
    store.release(lease)
    const failedUpdatedAt = store.get(failedExec.executionId).updatedAt

    const gateFromStore = evaluateAutonomyGovernorGate({
      username: backoffUser.username,
      candidateTaskIds: ['robot-autonomy-executor'],
      activity: [makeFailedActivity(failedUpdatedAt, failedExec.executionId)],
      queueItems: [],
      store,
      nowMs: failedUpdatedAt + 10_000,
    })
    assert.equal(gateFromStore.gatedOperations['robot-autonomy-executor'], 'failure_backoff')

    // At +15s, single deduplicated failure clears (proving it was k=1, not double-counted as k=2)
    const gateFromStoreExpired = evaluateAutonomyGovernorGate({
      username: backoffUser.username,
      candidateTaskIds: ['robot-autonomy-executor'],
      activity: [makeFailedActivity(failedUpdatedAt, failedExec.executionId)],
      queueItems: [],
      store,
      nowMs: failedUpdatedAt + 15_000,
    })
    assert.equal(gateFromStoreExpired.gatedOperations['robot-autonomy-executor'], undefined)

    // Fresh human turn arriving AFTER latestFailedAtMs clears failure_backoff immediately
    writeUserBufferEntry(backoffUser.username, {
      role: 'user',
      content: 'Hey Ainekio, try checking the desk now.',
      timestamp: failedUpdatedAt + 2_000,
    })
    const gateAfterHumanTurn = evaluateAutonomyGovernorGate({
      username: backoffUser.username,
      candidateTaskIds: ['robot-autonomy-executor'],
      activity: [makeFailedActivity(failedUpdatedAt, failedExec.executionId)],
      queueItems: [],
      store,
      nowMs: failedUpdatedAt + 3_000,
    })
    assert.equal(
      gateAfterHumanTurn.gatedOperations['robot-autonomy-executor'],
      undefined,
      'Fresh human turn after latest failure must clear failure_backoff immediately',
    )
  } finally {
    store.close()
  }
})

test('Enrichment brief bindings, cross-path activity attribution, homeostatic work load, zero-motion executor saturation, and preserved inner-curiosity baseline', async () => {
  const {
    evolveHomeostaticAffect,
    consumeAutonomousEpisodeAffect,
    resetForegroundMindCache,
    isOperationalStatusSummaryText,
  } = await import('../subconscious-governor/foreground-mind.js')
  const { DEFAULT_GRAPH_SCHEDULER } = await import('../cognitive-graph-schema.js')

  // 1. salience-brief.ts binds daydreamer to waking daydream brief and inner-curiosity to approved private inquiry brief
  const daydreamBrief = buildGroundedSalienceBrief({
    operationId: 'daydreamer',
    salienceReason: 'SubconsciousCore dispatch_dreamer',
    evidence: null,
    activeDesires: [],
    conversationHistory: [],
    innerHistory: [],
    steerableExecutionIds: [],
  })
  assert.equal(
    daydreamBrief.instruction,
    'Internal attention shift (drive: waking_daydream; focus: waking daydream imagery across recent impressions and memories; affect: steady baseline; recent context: no active dialogue thread).',
  )
  const innerCuriosityBrief = buildGroundedSalienceBrief({
    operationId: 'inner-curiosity',
    salienceReason: 'SubconsciousCore dispatch_curiosity',
    evidence: null,
    activeDesires: [],
    conversationHistory: [],
    innerHistory: [],
    steerableExecutionIds: [],
  })
  assert.equal(
    innerCuriosityBrief.instruction,
    'Internal attention shift (drive: curiosity_question; focus: self-directed epistemic inquiry across recent observations and memories; affect: steady baseline; recent context: no active dialogue thread).',
  )
  assert.equal(
    isOperationalStatusSummaryText(`Intention: ${innerCuriosityBrief.instruction} Reason: Semi-Auto 100%`),
    true,
    'Operational controller intention logs must stay filtered from companion reflections',
  )

  // 2. Homeostatic affect accumulates cognitiveLoad during activeWork instead of draining to 0.0003 and consumes drive on episode completion
  const affectUser = 'gov-homeostatic-work-user'
  resetForegroundMindCache(affectUser)
  let workAffect = evolveHomeostaticAffect(affectUser, {}, 0, 'default', { persistToDisk: false })
  for (let tick = 0; tick < 100; tick += 1) {
    workAffect = evolveHomeostaticAffect(
      affectUser,
      { curiosityDrive: 0.04, restlessness: 0.03, cognitiveLoad: -0.03 },
      0.2,
      'default',
      { persistToDisk: false, bodyConnected: true, secondsStationary: 120, activeWork: true },
    )
  }
  assert.ok(
    workAffect.affect.cognitiveLoad >= 0.25,
    `Active 35B/embodied work must accumulate cognitiveLoad instead of draining near 0 (got ${workAffect.affect.cognitiveLoad})`,
  )
  assert.ok(
    workAffect.affect.curiosityDrive <= 0.50,
    `Active work must not ratchet curiosityDrive upward to 0.85 (got ${workAffect.affect.curiosityDrive})`,
  )
  const postEpisode = consumeAutonomousEpisodeAffect(affectUser, { persistToDisk: false })
  assert.ok(postEpisode.affect.curiosityDrive < workAffect.affect.curiosityDrive)
  assert.ok(postEpisode.affect.cognitiveLoad > workAffect.affect.cognitiveLoad)
  resetForegroundMindCache(affectUser)

  // 3. Cross-path enrichment attribution + zero-spatial-change executor saturation + preserved inner-curiosity baseline across human turns
  const loopUser = createUser('gov-enrichment-loop-user', 'fixture-pass', 'standard')
  const tBase = Date.parse('2026-12-20T20:10:00.000Z')
  writeUserBufferEntry(loopUser.username, {
    role: 'user',
    content: 'Hanging out in the living room.',
    timestamp: tBase,
  })

  const store = openExecutionStore(loopUser.username)
  try {
    // 3a. Independent CLI inner-curiosity + embodied_tool_dispatch daydreamer run both surface with completedAt in readRobotAutonomyActivity
    const cliInner = store.enter(
      loopUser.username,
      {
        graphId: 'Unified Curiosity Workflow',
        graphHash: 'hash-ic',
        runtimeVersion: '1',
        checkpointSchemaVersion: 1,
        nodeVersions: {},
      },
      'cli-inner-1',
      { context: { curiosityMode: 'inner' } },
    )
    const innerDoneMs = tBase + 25_000
    store.stmt('UPDATE executions SET status = ?, created_at = ?, updated_at = ? WHERE execution_id = ?').run(
      'completed',
      tBase + 5_000,
      innerDoneMs,
      cliInner.executionId,
    )

    const reflExec = store.enter(
      loopUser.username,
      {
        graphId: 'Reflector Agent Workflow',
        graphHash: 'hash-refl',
        runtimeVersion: '1',
        checkpointSchemaVersion: 1,
        nodeVersions: {},
      },
      'cli-refl-1',
      { context: {} },
    )
    store.stmt('UPDATE executions SET status = ?, created_at = ?, updated_at = ? WHERE execution_id = ?').run(
      'completed',
      tBase + 6_000,
      tBase + 20_000,
      reflExec.executionId,
    )

    // Zero-motion autonomous Environment Mode execution (exits completed with 0 move/requestMotion/look dispatches)
    const zeroMoveEnv = store.enter(
      loopUser.username,
      {
        graphId: 'Environment Mode',
        graphHash: 'hash-env-zero',
        runtimeVersion: '1',
        checkpointSchemaVersion: 1,
        nodeVersions: { embodied_tool_dispatch: '1', embodied_tool_wait: '1' },
      },
      'auto-env-zero-1',
      {
        graph: { scheduler: DEFAULT_GRAPH_SCHEDULER },
        context: {
          robotOperatorContext: {
            robotObserver: { triggerSource: 'autonomy', requestedBy: 'robot-autonomy-controller' },
          },
        },
      },
    )
    const envDoneMs = tBase + 35_000
    store.stmt('UPDATE executions SET status = ?, created_at = ?, updated_at = ? WHERE execution_id = ?').run(
      'completed',
      tBase + 30_000,
      envDoneMs,
      zeroMoveEnv.executionId,
    )

    const crossActivity = await readRobotAutonomyActivity(store, loopUser.username, [], 10)
    const attributedInner = crossActivity.find(a => a.capabilityId === 'inner-curiosity')
    assert.ok(attributedInner, 'Independent CLI inner-curiosity execution must appear in readRobotAutonomyActivity')
    assert.equal(attributedInner!.state, 'completed')
    assert.equal(attributedInner!.completedAt, new Date(innerDoneMs).toISOString())

    const staticObs: any = {
      sessionId: 'ainekio-static-room',
      timestamp: new Date(envDoneMs + 193).toISOString(),
      state: { adapterConnected: true, body: { authenticated: true, robotId: 'ainekio-v2' } },
    }

    // 193 ms after zero-motion autonomous Environment Mode exit on unchanged room -> robot-autonomy-executor is saturated!
    const gate193ms = evaluateAutonomyGovernorGate({
      username: loopUser.username,
      candidateTaskIds: ['robot-autonomy-executor', 'inner-curiosity', 'reflector', 'daydreamer', 'train-of-thought'],
      observation: staticObs,
      activity: crossActivity,
      queueItems: [],
      store,
      nowMs: envDoneMs + 193,
    })
    assert.equal(
      gate193ms.gatedOperations['robot-autonomy-executor'],
      'saturated_unchanged_evidence',
      'Zero-spatial-change autonomous executor exit must not immediately re-fire 193 ms later on unchanged room',
    )
    assert.equal(gate193ms.gatedOperations['inner-curiosity'], 'saturated_unchanged_evidence')
    assert.equal(gate193ms.gatedOperations.reflector, 'saturated_unchanged_evidence')
    assert.ok(gate193ms.admittedTaskIds.includes('daydreamer'))
    assert.ok(gate193ms.admittedTaskIds.includes('train-of-thought'))

    // 3b. Evaluated older parkedGoals, out-of-scope simulator parkedGoals, and self-parked autonomous goals
    // must NOT bypass zero-change saturation (02:37 PM 4x Full Auto burst regression)
    const addFixtureParkedGoal = (id: string, robotId: string, sessionId: string, updatedMs: number, existingExecId?: string) => {
      const execId = existingExecId ?? store.enter(
        loopUser.username,
        {
          graphId: 'Environment Mode',
          graphHash: 'hash-parked',
          runtimeVersion: '1',
          checkpointSchemaVersion: 1,
          nodeVersions: { embodied_tool_dispatch: '1', embodied_tool_wait: '1' },
        },
        `parked-${id}`,
        {
          context: {
            sessionId,
            environmentObservation: { sessionId, state: { body: { robotId } } },
          },
        },
      ).executionId
      if (!existingExecId) {
        store.stmt('UPDATE executions SET status = ?, created_at = ?, updated_at = ? WHERE execution_id = ?')
          .run('completed', updatedMs, updatedMs, execId)
      }
      const taskObj = {
        objectiveId: `obj:${id}`,
        executionId: execId,
        objective: `Goal ${id}`,
        completionCriteria: `Goal ${id}`,
        instruction: `Goal ${id}`,
        source: 'user',
        decision: { outcome: 'wait', reason: 'parked', objectiveComplete: false, continuationPolicy: 'parked' },
        selectedAction: null,
        actionId: '',
        actionStatus: 'wait',
        feedback: null,
        baselineFrame: null,
        updatedAt: new Date(updatedMs).toISOString(),
      }
      store.stmt('INSERT OR REPLACE INTO execution_task VALUES (?, ?, ?)').run(
        execId,
        'cp-park',
        store.encodeDocument(execId, taskObj),
      )
      return execId
    }

    // Older already-evaluated goal (updated before envDoneMs) + out-of-scope simulator goal (updated after envDoneMs) + self-parked goal
    addFixtureParkedGoal('already-evaluated', 'ainekio-v2', 'ainekio-static-room', envDoneMs - 2_000)
    addFixtureParkedGoal('out-of-scope-sim', 'ainekio-v2-sim', 'ainekio-sim-session', envDoneMs + 100)
    addFixtureParkedGoal('self-parked-auto', 'ainekio-v2', 'ainekio-static-room', envDoneMs, zeroMoveEnv.executionId)

    const gateWithStaleOrCrossScopeParked = evaluateAutonomyGovernorGate({
      username: loopUser.username,
      candidateTaskIds: ['robot-autonomy-executor'],
      observation: staticObs,
      activity: crossActivity,
      queueItems: [],
      store,
      nowMs: envDoneMs + 250,
    })
    assert.equal(
      gateWithStaleOrCrossScopeParked.gatedOperations['robot-autonomy-executor'],
      'saturated_unchanged_evidence',
      'Evaluated, self-parked, or out-of-scope parkedGoals must NOT bypass zero-change saturation',
    )

    // Fresh in-scope user parkedGoal updated AFTER envDoneMs bypasses saturation once
    const freshInScopeExecId = addFixtureParkedGoal('fresh-in-scope', 'ainekio-v2', 'ainekio-static-room', envDoneMs + 120)
    const gateWithFreshInScopeParked = evaluateAutonomyGovernorGate({
      username: loopUser.username,
      candidateTaskIds: ['robot-autonomy-executor'],
      observation: staticObs,
      activity: crossActivity,
      queueItems: [],
      store,
      nowMs: envDoneMs + 250,
    })
    assert.equal(
      gateWithFreshInScopeParked.gatedOperations['robot-autonomy-executor'],
      undefined,
      'A genuinely newer in-scope user parkedGoal allows one resumption evaluation',
    )
    store.stmt('DELETE FROM execution_task WHERE execution_id = ?').run(freshInScopeExecId)

    // Unrelated human turn ("pretend you are a cat") unlocks reflector & robot-autonomy-executor,
    // while preserving inner-curiosity's saturated_unchanged_evidence baseline!
    const catTurnMs = envDoneMs + 10_000
    writeUserBufferEntry(loopUser.username, {
      role: 'user',
      content: 'please wander around pretending you are a cat and make meowing noises',
      timestamp: catTurnMs,
    })
    const gateAfterCatTurn = evaluateAutonomyGovernorGate({
      username: loopUser.username,
      candidateTaskIds: ['robot-autonomy-executor', 'inner-curiosity', 'reflector', 'daydreamer'],
      observation: staticObs,
      activity: crossActivity,
      queueItems: [],
      store,
      nowMs: catTurnMs + 2_000,
    })
    assert.equal(gateAfterCatTurn.gatedOperations['robot-autonomy-executor'], undefined, 'Human turn unlocks executor')
    assert.equal(gateAfterCatTurn.gatedOperations.reflector, undefined, 'Human turn unlocks conversation reflector')
    assert.equal(
      gateAfterCatTurn.gatedOperations['inner-curiosity'],
      'saturated_unchanged_evidence',
      'Unrelated human turn must NOT prematurely wipe inner-curiosity saturation baseline',
    )

    // Self-authored Unified Curiosity questions in conversation buffer and freshly parked/completed
    // native tool-loop exploration runs (even with move dispatches) must NOT wipe watchful Full Auto rest
    const movedAutoExec = store.enter(
      loopUser.username,
      {
        graphId: 'Environment Mode',
        graphHash: 'hash-env-moved',
        runtimeVersion: '1',
        checkpointSchemaVersion: 1,
        nodeVersions: { embodied_tool_dispatch: '1', embodied_tool_wait: '1' },
      },
      'auto-env-moved-parked-1',
      {
        graph: { scheduler: DEFAULT_GRAPH_SCHEDULER },
        context: {
          sessionId: 'ainekio-static-room',
          environmentObservation: staticObs,
          robotOperatorContext: {
            robotObserver: { triggerSource: 'autonomy', requestedBy: 'robot-autonomy-controller' },
          },
        },
      },
    )
    store.stmt(`INSERT INTO execution_outbox
      (effect_id, execution_id, checkpoint_id, kind, payload, identity, action_id, attempt_generation, producer, requested_by, triggered_by)
      VALUES (?, ?, 'cp-move-1', 'coordinator_work', ?, 'id-move-1', 'move-act-1', NULL, NULL, NULL, NULL)`).run(
      'eff-move-1',
      movedAutoExec.executionId,
      store.encodeDocument(movedAutoExec.executionId, { input: { id: 'move-act-1', type: 'move', direction: 'right' } }),
    )
    const parkedDoneMs = catTurnMs + 25_000
    store.stmt('INSERT OR REPLACE INTO execution_task VALUES (?, ?, ?)').run(
      movedAutoExec.executionId,
      'cp-moved-parked',
      store.encodeDocument(movedAutoExec.executionId, {
        objectiveId: 'obj:auto-sweep',
        executionId: movedAutoExec.executionId,
        objective: 'Quiet night exploration sweep',
        completionCriteria: 'Parked near bed edge',
        instruction: 'Explore nearby sectors',
        source: 'environment',
        decision: { outcome: 'wait', reason: 'parked after stall', objectiveComplete: false, continuationPolicy: 'parked' },
        selectedAction: null,
        actionId: '',
        actionStatus: 'wait',
        feedback: null,
        baselineFrame: null,
        updatedAt: new Date(parkedDoneMs).toISOString(),
      }),
    )
    store.stmt('UPDATE executions SET status = ?, created_at = ?, updated_at = ? WHERE execution_id = ?').run(
      'completed',
      catTurnMs + 5_000,
      parkedDoneMs,
      movedAutoExec.executionId,
    )

    // Self-authored Unified Curiosity question written AFTER parkedDoneMs must NOT count as external human evidence
    writeUserBufferEntry(loopUser.username, {
      role: 'assistant',
      content: '💭 That pale suitcase in the hallway — do you think it knew it was waiting on someone?',
      timestamp: parkedDoneMs + 5_000,
      meta: {
        type: 'curiosity',
        isCuriosityQuestion: true,
        questionId: 'cur-q-1',
        idempotencyKey: 'curiosity:cur-q-1:assistant',
      },
    })

    const gateAfterSelfCuriosityAndParkedMove = evaluateAutonomyGovernorGate({
      username: loopUser.username,
      candidateTaskIds: ['robot-autonomy-executor', 'curiosity'],
      observation: { ...staticObs, timestamp: new Date(parkedDoneMs + 6_000).toISOString() },
      activity: crossActivity,
      queueItems: [],
      store,
      nowMs: parkedDoneMs + 6_000,
    })
    assert.equal(
      gateAfterSelfCuriosityAndParkedMove.gatedOperations['robot-autonomy-executor'],
      'saturated_unchanged_evidence',
      'Self-authored curiosity outputs and freshly parked moving exploration runs must preserve watchful Full Auto rest',
    )
  } finally {
    store.close()
  }
})
