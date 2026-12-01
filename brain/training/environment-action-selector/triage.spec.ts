import assert from 'node:assert/strict'
import test from 'node:test'
import { loadPriorEvaluationEvidence, sha256 } from './corpus.js'
import { DEVELOPMENT_CASES, EVALUATION_CASES, REGRESSION_CASES } from './generate-training-data.js'
import {
  SLIM_TRIAGE_JSON_SCHEMA,
  SLIM_TRIAGE_ROUTES,
  SLIM_TRIAGE_SYSTEM_HEADER,
  buildTriageCanaryRecords,
  buildTriageRecords,
  mapIntentOutputToSlimTriage,
  parseSlimTriageOutput,
  scoreTriagePredictions,
  validateTriageRecords,
  type SlimTriageOutput,
  type TriagePrediction,
} from './triage-contract.js'

test('slim 4-way triage deterministic mapping routes search, vision, tool, 1-shot action, embodied reply, and simple chat accurately', () => {
  assert.deepEqual(SLIM_TRIAGE_ROUTES, ['simple_chat', 'one_shot_action', 'embodied_reply', 'multi_step_loop'])
  assert.deepEqual(
    mapIntentOutputToSlimTriage({
      needsResponse: true, needsAction: true, needsGoalReview: true, needsToolUse: false,
      taskPlanner: 'vision', taskContext: ['environment', 'vision'], conversationContext: ['persona.personality'],
    }),
    { route: 'multi_step_loop', needsMemory: false, needsToolUse: false },
  )
  assert.deepEqual(
    mapIntentOutputToSlimTriage({
      needsResponse: true, needsAction: false, needsGoalReview: false, needsToolUse: true,
      taskPlanner: 'specialist', taskContext: ['memory'], conversationContext: ['persona.personality'],
      memoryQuery: 'workshop requirements',
    }),
    { route: 'multi_step_loop', needsMemory: true, needsToolUse: true, memoryQuery: 'workshop requirements' },
  )
  // Explicit action + spoken response (needsResponse: true, not responseOptional) -> embodied_reply
  assert.deepEqual(
    mapIntentOutputToSlimTriage({
      needsResponse: true, needsAction: true, needsGoalReview: false, needsToolUse: false,
      taskPlanner: 'specialist', taskContext: ['environment'], conversationContext: ['persona.personality'],
    }),
    { route: 'embodied_reply', needsMemory: false, needsToolUse: false },
  )
  assert.deepEqual(
    mapIntentOutputToSlimTriage(
      {
        needsResponse: true, needsAction: true, needsGoalReview: false, needsToolUse: false,
        taskPlanner: 'specialist', taskContext: ['environment'], conversationContext: ['persona.personality'],
      },
      { responseOptional: false, suite: 'movement-speech' },
    ),
    { route: 'embodied_reply', needsMemory: false, needsToolUse: false },
  )
  // Pure physical action cases -> one_shot_action across needsResponse:false, responseOptional:true, and PURE_ACTION_INTENT_SUITES
  assert.deepEqual(
    mapIntentOutputToSlimTriage({
      needsResponse: false, needsAction: true, needsGoalReview: false, needsToolUse: false,
      taskPlanner: 'specialist', taskContext: ['environment'], conversationContext: [],
    }),
    { route: 'one_shot_action', needsMemory: false, needsToolUse: false },
  )
  assert.deepEqual(
    mapIntentOutputToSlimTriage(
      {
        needsResponse: true, needsAction: true, needsGoalReview: false, needsToolUse: false,
        taskPlanner: 'specialist', taskContext: ['environment'], conversationContext: ['persona.personality'],
      },
      { responseOptional: true, suite: 'movement-wave' },
    ),
    { route: 'one_shot_action', needsMemory: false, needsToolUse: false },
  )
  assert.deepEqual(
    mapIntentOutputToSlimTriage(
      {
        needsResponse: true, needsAction: true, needsGoalReview: false, needsToolUse: false,
        taskPlanner: 'specialist', taskContext: ['environment'], conversationContext: ['persona.personality'],
      },
      { suite: 'embodied-live-right-paw' },
    ),
    { route: 'one_shot_action', needsMemory: false, needsToolUse: false },
  )
  assert.deepEqual(
    mapIntentOutputToSlimTriage({
      needsResponse: true, needsAction: false, needsGoalReview: false, needsToolUse: false,
      taskPlanner: 'specialist', taskContext: [], conversationContext: ['persona.personality'],
    }),
    { route: 'simple_chat', needsMemory: false, needsToolUse: false },
  )
  assert.deepEqual(
    mapIntentOutputToSlimTriage({
      needsResponse: true, needsAction: false, needsGoalReview: false, needsToolUse: false,
      taskPlanner: 'specialist', taskContext: [], conversationContext: ['memory'],
      memoryQuery: 'dream', memoryTypes: ['dream'], memoryOrder: 'newest', memorySleepCycle: 'latest',
    }),
    {
      route: 'simple_chat', needsMemory: true, needsToolUse: false,
      memoryQuery: 'dream', memoryTypes: ['dream'], memoryOrder: 'newest', memorySleepCycle: 'latest',
    },
  )
})

test('parseSlimTriageOutput enforces required fields, strict schema, and omits memory fields when needsMemory is false', () => {
  assert.deepEqual(
    parseSlimTriageOutput('{"route":"multi_step_loop","needsMemory":false,"needsToolUse":false}'),
    { route: 'multi_step_loop', needsMemory: false, needsToolUse: false },
  )
  assert.deepEqual(
    parseSlimTriageOutput('{"route":"embodied_reply","needsMemory":false,"needsToolUse":false}'),
    { route: 'embodied_reply', needsMemory: false, needsToolUse: false },
  )
  assert.throws(
    () => parseSlimTriageOutput('{"route":"simple_chat","needsMemory":false,"needsToolUse":false,"memoryQuery":"cats"}'),
    /omit memory fields/,
  )
  assert.throws(
    () => parseSlimTriageOutput('{"route":"unknown","needsMemory":false,"needsToolUse":false}'),
    /requires route/,
  )
  assert.throws(
    () => parseSlimTriageOutput('{"route":"simple_chat","needsMemory":false,"needsToolUse":false,"extra":1}'),
    /unsupported field/,
  )
  assert.throws(
    () => parseSlimTriageOutput('{"route":"simple_chat","needsMemory":true,"needsToolUse":false,"memoryTimeRange":{"from":"yesterday"}}'),
    /Invalid memoryTimeRange/,
  )
  assert.deepEqual(SLIM_TRIAGE_JSON_SCHEMA.required, ['route', 'needsMemory', 'needsToolUse'])
  assert.equal(SLIM_TRIAGE_SYSTEM_HEADER, 'Role: environment_intent_specialist')
})

test('triage corpus builds cleanly with zero leakage and routes all visual search/keys cases to multi_step_loop', async () => {
  const { lock } = await loadPriorEvaluationEvidence()
  const [dev, evaluation, regression] = await Promise.all([
    buildTriageRecords(DEVELOPMENT_CASES, { promptDistill: true }),
    buildTriageRecords(EVALUATION_CASES, { promptDistill: true }),
    buildTriageRecords(REGRESSION_CASES, { promptDistill: true }),
  ])

  assert.deepEqual(validateTriageRecords(dev, DEVELOPMENT_CASES, lock.caseIds), [])
  assert.deepEqual(validateTriageRecords(evaluation, EVALUATION_CASES, lock.caseIds), [])
  assert.deepEqual(validateTriageRecords(regression, REGRESSION_CASES, lock.caseIds), [])
  assert.ok(dev.length > 1000)
  assert.ok(evaluation.length > 300)
  assert.ok(regression.length > 50)

  const devUsers = new Set(dev.map(r => r.user))
  for (const row of [...evaluation, ...regression]) {
    assert.ok(!devUsers.has(row.user), `Leakage into dev: ${row.user}`)
  }

  const findKeysEval = evaluation.find(r => r.user === 'Current user message: look around the room and find my keys')
  assert.ok(findKeysEval, 'look around the room and find my keys must exist in evaluation')
  assert.deepEqual(JSON.parse(findKeysEval.output), {
    route: 'multi_step_loop',
    needsMemory: false,
    needsToolUse: false,
  })

  const searchKeysEval = evaluation.find(r => r.user === 'Current user message: Search for my keys and check the result.')
  assert.ok(searchKeysEval)
  assert.deepEqual(JSON.parse(searchKeysEval.output), {
    route: 'multi_step_loop',
    needsMemory: false,
    needsToolUse: false,
  })

  const allRows = [...dev, ...evaluation, ...regression]
  const routeForPrompt = (prompt: string) => {
    const found = allRows.find(r => r.user === `Current user message: ${prompt}`)
    assert.ok(found, `Expected triage record for "${prompt}"`)
    return (JSON.parse(found.output) as SlimTriageOutput).route
  }
  assert.equal(routeForPrompt('Say hello while nodding.'), 'embodied_reply')
  assert.equal(routeForPrompt('please rais on hand and say the number pi to 5 digits'), 'embodied_reply')
  assert.equal(routeForPrompt('Please lift your right paw and say your name aloud.'), 'embodied_reply')
  assert.equal(routeForPrompt('First bow, say "Welcome back", and then stand.'), 'embodied_reply')
  assert.equal(routeForPrompt('Do a wave gesture, then say "Run for the hills!".'), 'embodied_reply')
  assert.equal(routeForPrompt('Say "Run for the hills!".'), 'simple_chat')
  assert.equal(routeForPrompt('Please take two steps forward.'), 'one_shot_action')
  assert.equal(routeForPrompt('Please wave.'), 'one_shot_action')
  assert.equal(routeForPrompt('can you raise your right paw?'), 'one_shot_action')

  // Every one of the 4 routes must be populated across development and evaluation/regression
  for (const route of SLIM_TRIAGE_ROUTES) {
    assert.ok(dev.some(r => (JSON.parse(r.output) as SlimTriageOutput).route === route), `dev missing route ${route}`)
    assert.ok(
      [...evaluation, ...regression].some(r => (JSON.parse(r.output) as SlimTriageOutput).route === route),
      `held-out splits missing route ${route}`,
    )
  }

  for (const row of allRows) {
    assert.equal(row.system, SLIM_TRIAGE_SYSTEM_HEADER)
    const out = JSON.parse(row.output) as SlimTriageOutput
    if (!out.needsMemory) {
      assert.ok(row.output.length <= 68, `Non-memory output must stay ultra-compact: ${row.output}`)
    }
    if (row.metadata.suite === 'embodied-visual-navigation') {
      assert.equal(out.route, 'multi_step_loop', row.metadata.recordId)
    }
  }
})

test('scoreTriagePredictions computes route, memory, tool, and scope accuracy cleanly', () => {
  const canaries = buildTriageCanaryRecords()
  const predictions: TriagePrediction[] = canaries.map(rec => ({
    fold: -1,
    recordId: rec.metadata.recordId,
    sourceCaseId: rec.metadata.sourceCaseId,
    suite: rec.metadata.suite,
    risk: rec.metadata.risk,
    specialist: 'triage',
    sourceSplit: 'evaluation',
    user: rec.user,
    expected: JSON.parse(rec.output),
    rawResponse: rec.output,
    meanBatchLatencyMs: 20,
    promptTokens: 30,
    completionTokens: 14,
    systemOwned: true,
  }))
  const perfect = scoreTriagePredictions(predictions, canaries)
  assert.equal(perfect.routeAccuracy.rate, 1)
  assert.equal(perfect.exactCoreMatch.rate, 1)
  assert.equal(perfect.failures.length, 0)

  const broken = predictions.map((p, idx) => idx === 0
    ? { ...p, rawResponse: '{"route":"one_shot_action","needsMemory":false,"needsToolUse":false}' }
    : p)
  const degraded = scoreTriagePredictions(broken, canaries)
  assert.equal(degraded.routeAccuracy.count, canaries.length - 1)
  assert.equal(degraded.failures.length, 1)
  assert.ok(sha256(perfect) !== sha256(degraded))
})
