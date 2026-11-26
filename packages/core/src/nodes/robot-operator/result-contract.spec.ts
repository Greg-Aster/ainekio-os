import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import { NodeInputValidationError } from '../types.js'
import { withVisualObservationSchema } from '../../visual-observation.js'
import {
  buildRobotGoalReviewJsonSchema,
  robotGoalReviewParserNode,
} from './goal-review-parser.node.js'
import {
  buildRobotAutonomyControllerJsonSchema,
  robotAutonomyControllerParserNode,
} from './autonomy-controller-parser.node.js'
import { ENVIRONMENT_COMPLETION_BASES, ENVIRONMENT_TASK_OUTCOMES } from '../../environment-interface/task-selection.js'

const ROBOT_GOAL_REVIEW_JSON_SCHEMA = buildRobotGoalReviewJsonSchema()

test('human and autonomy Task instructions advertise the actual completion-basis contract', () => {
  const graph = JSON.parse(fs.readFileSync(new URL('../../../../../etc/cognitive-graphs/environment-mode.json', import.meta.url), 'utf8'))
  const task = graph.nodes.find((node: any) => node.data.nodeType === 'environment_context_builder' && node.data.properties.purpose === 'task')
  for (const field of ['systemPrompt', 'autonomySystemPrompt']) {
    const outcomes = task.data.properties[field].match(/outcome describes objective progress and allows ([^.]+)\./)[1]
      .replace(/, or /g, ', ').split(', ')
    assert.deepEqual(outcomes, [...ENVIRONMENT_TASK_OUTCOMES])
    const listed = task.data.properties[field].match(/requiredCompletionBasis identifies evidence of completion and allows ([^.]+)\./)[1]
      .replace(/, or /g, ', ').split(', ')
    assert.deepEqual(listed, ENVIRONMENT_COMPLETION_BASES.filter(value => value !== 'none'))
  }
})

test('Goal Review does not expose conversation delivery as a goal completion basis', async () => {
  for (const branch of ROBOT_GOAL_REVIEW_JSON_SCHEMA.anyOf) {
    assert.deepEqual(branch.properties.requiredCompletionBasis.enum,
      ['action_result', 'visual_observation', 'environment_state', 'user_input'])
  }
  await assert.rejects(robotGoalReviewParserNode.execute({ response: JSON.stringify({
    outcome: 'complete', reason: 'Delivery alone.', objective: 'Find the cat.', completionCriteria: 'Identify the cat in visual evidence.', requiredCompletionBasis: 'response',
    observationSummary: 'An answer was delivered.', completionEvidence: 'A buffer entry exists.' }),
    execution: { task: { objective: 'Answer the question.' } } }, {}, {}), /completion basis is not supported/)
})

test('confirmation review reports only the existing objective and has no activity selection', async () => {
  for (const branch of ROBOT_GOAL_REVIEW_JSON_SCHEMA.anyOf) {
    assert.equal('taskId' in branch.properties, false)
    assert.equal('instruction' in branch.properties, false)
    assert.equal('response' in branch.properties, false)
    assert.equal(branch.additionalProperties, false)
    assert.deepEqual(branch.required.slice().sort(), Object.keys(branch.properties).sort())
    assert.equal(branch.properties.completionEvidence.minLength,
      branch.properties.outcome.enum.includes('complete') ? 1 : undefined)
  }
  for (const outcome of ['complete', 'wait', 'request_user', 'abandon']) {
    const output = { outcome, reason: 'Recorded assessment.',
      objective: 'Find the cat.', completionCriteria: 'Identify the cat in visual evidence.', requiredCompletionBasis: 'visual_observation', observationSummary: 'Recorded frame.',
      completionEvidence: outcome === 'complete' ? 'The requested target is visible in frame 7.' : '' }
    const result = await robotGoalReviewParserNode.execute({ response: JSON.stringify(output),
      execution: { task: { objective: 'Find the cat.' } } }, {}, {})
    assert.equal(result.taskDecision.objective, 'Find the cat.')
    assert.equal(result.taskDecision.objectiveComplete, outcome === 'complete')
    assert.equal('awaitContinuation' in result, false)
    assert.equal('invocation' in result, false)
    assert.equal('response' in result, false)
    assert.deepEqual(result.assessment, output)
    assert.equal('agentDecision' in result, false)
    assert.equal('executorDecision' in result, false)
    await assert.rejects(robotGoalReviewParserNode.execute({
      response: JSON.stringify({ ...output, taskId: 'boredom-reflection', instruction: 'Start another activity.' }),
      execution: { task: { objective: 'Find the cat.' } } }, {}, {}), /unexpected or missing fields/)
  }
  await assert.rejects(robotGoalReviewParserNode.execute({ response: JSON.stringify({
    outcome: 'complete', reason: 'Unsupported claim.', objective: 'Find the cat.', completionCriteria: 'Identify the cat in visual evidence.', requiredCompletionBasis: 'visual_observation',
    observationSummary: 'No frame.', completionEvidence: '' }),
    execution: { task: { objective: 'Find the cat.' } } }, {}, {}), /requires supplied completion evidence/)
})

test('Goal Review continue requires a non-empty nextStepInstruction for bounded step chaining', async () => {
  assert.equal(ROBOT_GOAL_REVIEW_JSON_SCHEMA.anyOf.some(branch => branch.properties.outcome.enum.includes('continue')), true)
  const continueBranch = ROBOT_GOAL_REVIEW_JSON_SCHEMA.anyOf.find(branch => branch.properties.outcome.enum.includes('continue'))!
  assert.equal(continueBranch.properties.nextStepInstruction.minLength, 1)
  await assert.rejects(robotGoalReviewParserNode.execute({
    response: JSON.stringify({ outcome: 'continue', reason: 'The objective remains unfinished.',
      objective: 'Find the cat.', completionCriteria: 'Identify the cat in visual evidence.', requiredCompletionBasis: 'visual_observation', observationSummary: 'A dated observation.', completionEvidence: '', nextStepInstruction: '' }),
    execution: { task: { objective: 'Original objective' } },
  }, {}, {}), /non-empty nextStepInstruction/)
  const valid = await robotGoalReviewParserNode.execute({
    response: JSON.stringify({ outcome: 'continue', reason: 'The objective remains unfinished.',
      objective: 'Find the cat.', completionCriteria: 'Identify the cat in visual evidence.', requiredCompletionBasis: 'visual_observation', observationSummary: 'A dated observation.', completionEvidence: '', nextStepInstruction: 'Turn toward the sofa and inspect the cushion.' }),
    execution: { task: { objective: 'Original objective' } },
  }, { operatorMode: 'full' } as any, {})
  assert.equal(valid.taskDecision.outcome, 'continue')
  assert.equal(valid.continuation?.robotOperatorContext?.plannerDecision?.instruction, 'Turn toward the sofa and inspect the cushion.')
})

test('Active Operator schema exposes the approved activation update contract', () => {
  const schema = buildRobotAutonomyControllerJsonSchema([{ id: 'daydreamer' }])
  assert.deepEqual(schema.required, ['updates'])
  const item = schema.properties.updates.items.anyOf[0]
  assert.deepEqual(item.properties.operationId, { const: 'daydreamer' })
  assert.deepEqual(item.required, ['operationId', 'delta', 'reason', 'instruction'])
  assert.equal('activation' in item.properties, false)
  assert.ok('delta' in item.properties)
  assert.deepEqual(item.properties.delta, { type: 'number', exclusiveMinimum: 0 })
  const retained = buildRobotAutonomyControllerJsonSchema([{ id: 'daydreamer' }], 'semi', {
    daydreamer: { operationId: 'daydreamer', activation: 35, reason: 'Previous evidence', instruction: 'Intention',
      assessedAt: '2026-11-03T22:00:00Z' },
  }).properties.updates.items.anyOf[0]
  assert.ok('delta' in retained.properties)
  assert.deepEqual(retained.properties.delta, { anyOf: [
    { type: 'number', exclusiveMinimum: 0 }, { type: 'number', exclusiveMaximum: 0 },
  ] })
  assert.equal('response' in schema.properties, false)
})


test('Full requires a positive activity while Semi requires an adjustment without forcing execution', () => {
  const schema = buildRobotAutonomyControllerJsonSchema([{ id: 'daydreamer' }], 'full')
  assert.deepEqual(schema.required, ['updates', 'assessmentReason', 'memoryRequest'])
  assert.deepEqual(schema.properties.assessmentReason, { type: 'string', minLength: 1 })
  assert.equal(schema.properties.updates.minItems, 1)
  assert.deepEqual(schema.properties.updates.contains, { type: 'object', required: ['activation'],
    properties: { activation: { type: 'number', exclusiveMinimum: 0 } } })
  const semi = buildRobotAutonomyControllerJsonSchema([], 'semi')
  assert.equal('assessmentReason' in semi.properties, false)
  assert.equal(semi.properties.updates.minItems, 1)
  assert.equal('contains' in semi.properties.updates, false)
})
