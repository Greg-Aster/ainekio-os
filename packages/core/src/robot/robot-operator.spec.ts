import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { AGENT_CATALOG_DEFINITIONS } from '../agents/agent-catalog-definitions.js'
import { ROOT } from '../storage/path-builder.js'
import {
  beginEnvironmentPerceptionCycle,
  nextRobotObserverCycle,
  isRobotAutonomyWorkItem,
  readRobotObserverCycle,
  robotObserverSourceAllowed,
  robotOperatorChildGraph,
  loadRobotOperatorConfig,
} from './robot-operator.js'
import { environmentSendActionNode } from '../nodes/environment/send-action.node.js'
import { environmentActionParserNode } from '../nodes/environment/action-parser.node.js'
import { robotOperatorInputNode } from '../nodes/robot-operator/input.node.js'
import { sanitizeEnvironmentBridgeObservation } from '../environment-interface/index.js'
import { buildAgentDescriptor } from '../agents/agent-monitor-descriptors.js'
import { getAgentCatalogSnapshot } from '../agents/agent-catalog.js'
import { buildRobotOperatorManualTaskInput } from '../queue/queue-system.js'
import { summarizeEnvironmentGraphEffect } from '../queue/execution-engine.js'

test('manual observer cycles remain available while autonomous cycles require semi or full', () => {
  assert.equal(robotObserverSourceAllowed('reactive', 'user'), true)
  assert.equal(robotObserverSourceAllowed('reactive', 'autonomy'), false)
  assert.equal(robotObserverSourceAllowed('semi', 'autonomy'), true)
  assert.equal(robotObserverSourceAllowed('full', 'autonomy'), true)
})

test('full autonomy admits the controller instead of rotating child workflows', () => {
  const serviceSource = fs.readFileSync(path.join(ROOT, 'brain/agents/active-operator/core.ts'), 'utf8')
  assert.match(serviceSource, /CONTROLLER[^\n]+robot-autonomy-controller/)
  assert.match(serviceSource, /activeRobotExecutions/)
  assert.doesNotMatch(serviceSource, /armSemiChild|randomizedChildIdleMs|RETRY_DELAY_MS/)
  assert.doesNotMatch(serviceSource, /nextRobotOperatorFullChild|fullCursor|FULL_CYCLE_POLL_MS|nextFullRobotOperatorChild|loadRobotStatus/)
})

test('robot autonomy activity follows the canonical correlated work chain', () => {
  const retiredStatus = {
    id: 'retired-status-1',
    handler: 'workflow.robot-status',
    state: 'queued',
    input: {},
  } as any
  const retiredGoalReview = {
    id: 'retired-goal-review-1',
    handler: 'workflow.robot-goal-review',
    state: 'queued',
    input: {},
  } as any
  const controller = {
    id: 'controller-1',
    handler: 'workflow.robot-autonomy-controller',
    state: 'leased',
    correlationId: 'cycle-2',
    input: {},
  } as any
  const selectedAgent = {
    id: 'reflection-1',
    handler: 'agent.reflector',
    state: 'queued',
    correlationId: 'cycle-2',
    input: { robotOperatorContext: { robotObserver: { cycleId: 'cycle-2' } } },
  } as any
  const observation = {
    id: 'observation-1',
    handler: 'environment.observation',
    state: 'leased',
    input: { observation: { metadata: { robotObserver: { cycleId: 'cycle-1' } } } },
  } as any
  const command = {
    id: 'command-1',
    handler: 'environment.command',
    state: 'waiting',
    input: { metadata: { robotObserver: { cycleId: 'cycle-1' } } },
  } as any
  const returnedResult = {
    id: 'result-1',
    handler: 'environment.observation',
    state: 'queued',
    input: { actionContext: { robotObserver: { cycleId: 'cycle-1' } } },
  } as any
  const unrelated = {
    id: 'chat-1',
    handler: 'chat.persona',
    state: 'queued',
    input: {},
  } as any
  assert.equal(isRobotAutonomyWorkItem(retiredStatus), false)
  assert.equal(isRobotAutonomyWorkItem(retiredGoalReview), false)
  assert.equal(isRobotAutonomyWorkItem(controller), true)
  assert.equal(isRobotAutonomyWorkItem(selectedAgent), true)
  assert.equal(isRobotAutonomyWorkItem(observation), true)
  assert.equal(isRobotAutonomyWorkItem(command), true)
  assert.equal(isRobotAutonomyWorkItem(returnedResult), true)
  assert.equal(isRobotAutonomyWorkItem(unrelated), false)

})

test('Environment graph receipts distinguish queued work from physical completion', () => {
  const graphState = {
    status: 'completed',
    startTime: 0,
    nodes: new Map([
      ['bridge-out', {
        nodeId: 'bridge-out',
        status: 'completed',
        definition: { type: 'environment_send_action' },
        outputs: {
          status: 'coordinated_for_adapter',
          reason: '',
          count: 1,
          rejectedCount: 0,
          commands: [{
            id: 'command-1',
            type: 'requestMotion',
            description: 'turn right',
            status: 'pending',
          }],
        },
      }],
      ['status-out', {
        nodeId: 'status-out',
        status: 'completed',
        definition: { type: 'robot_status_out' },
        outputs: { persisted: true },
      }],
    ]),
  } as any

  const effect = summarizeEnvironmentGraphEffect(graphState)
  assert.deepEqual((effect.actionQueue as any).commands, [{
    id: 'command-1',
    type: 'requestMotion',
    description: 'turn right',
    status: 'pending',
  }])
  assert.equal((effect.actionQueue as any).queuedCount, 1)
  assert.equal(effect.robotStatusPersisted, true)
  assert.equal('physicalActionCompleted' in effect, false)
})

test('active task summaries report successful and failed objectives from the execution owner', () => {
  for (const completed of [true, false]) {
    const taskDecision = { objective: 'Execute the requested program.', objectiveComplete: completed,
      outcome: completed ? 'complete' : 'failed', reason: completed ? 'All phases completed.' : 'The body reported failure.' }
    const graphState = { nodes: new Map([['active', { status: 'completed',
      definition: { type: 'environment_active_task' }, outputs: { finished: true, completed, taskDecision } }]]) } as any
    assert.deepEqual(summarizeEnvironmentGraphEffect(graphState).objectiveEvaluation, taskDecision)
  }
})

test('Robot Operator context is kept separate from the bridge observation', () => {
  const observation = sanitizeEnvironmentBridgeObservation({
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'robot-1',
    timestamp: '2026-08-23T12:00:00.000Z',
    capabilities: {
      actions: ['requestMotion', 'captureImage'],
      movement: true,
      visual: true,
    },
    state: { stale: true },
    visual: { id: 'old-frame', timestamp: '2026-08-23T12:00:00.000Z' },
    visuals: [{ id: 'old-frame-2', timestamp: '2026-08-23T12:00:00.000Z' }],
    feedback: [{
      id: 'old-feedback',
      timestamp: '2026-08-23T12:00:00.000Z',
      type: 'completed',
      message: 'old action completed',
    }],
    metadata: {
      sensorReading: 'bridge-owned',
      actionContext: { actionId: 'old-action', correlationId: 'old-cycle' },
      robotObserver: { cycleId: 'movement-1' },
      robotOperatorDecision: { instruction: 'move' },
      robotOperatorMemories: ['old memory'],
    },
  })
  assert.equal(observation.visual?.id, 'old-frame')
  assert.equal(observation.visuals?.[0]?.id, 'old-frame-2')
  assert.deepEqual(observation.state, { stale: true })
  assert.deepEqual(observation.capabilities.actions, [
    'requestMotion',
    'captureImage',
  ])
  assert.equal(observation.metadata?.sensorReading, 'bridge-owned')
  assert.equal(observation.metadata?.actionContext, undefined)
  assert.equal(observation.metadata?.robotObserver, undefined)
  assert.equal(observation.metadata?.robotOperatorDecision, undefined)
  assert.equal(observation.metadata?.robotOperatorMemories, undefined)
})

test('robot observer correlation advances without owning Robot Status task continuity', () => {
  const cycle = readRobotObserverCycle({
    metadata: {
      correlationId: 'cycle-1',
      robotObserver: {
        cycleId: 'cycle-1',
        step: 1,
        triggerSource: 'autonomy',
        graph: 'robot-autonomy-controller',
        requestedBy: 'robot-autonomy-controller',
      },
    },
  })
  assert.ok(cycle)
  assert.equal(nextRobotObserverCycle(cycle)?.step, 2)
  assert.equal(nextRobotObserverCycle({ ...cycle, step: 3 }).step, 4)
  assert.equal(readRobotObserverCycle({
    metadata: { robotObserver: { ...cycle, step: 4 } },
  })?.step, 4)
})

test('robot audio perception starts correlated Environment feedback on the same lifecycle path', () => {
  const cycle = beginEnvironmentPerceptionCycle(
    'utterance-1',
    'environment',
  )
  assert.deepEqual(cycle, {
    cycleId: 'utterance-1',
    step: 1,
    triggerSource: 'user',
    graph: 'environment',
    requestedBy: 'environment-perception',
  })
  assert.equal(nextRobotObserverCycle(cycle!)?.step, 2)
})

test('shared environment workflow retains autonomous intention routing while middleman boredom graphs remain retired', () => {
  const shared = JSON.parse(fs.readFileSync(
    path.join(ROOT, 'etc/cognitive-graphs', 'environment-mode.json'),
    'utf8',
  ))
  const turnInput = shared.nodes.find((node: any) => node.id === 'turn-input')
  assert.equal(turnInput?.data?.nodeType, 'environment_event_request')
  const loopInit = shared.nodes.find((node: any) => node.id === 'loop-context-init')
  assert.equal(loopInit?.data?.nodeType, 'environment_context_builder')
  assert.equal(loopInit?.data?.properties?.purpose, 'tool_loop')
  assert.ok(shared.nodes.some((node: any) => node.data.nodeType === 'embodied_tool_dispatch'))
  assert.ok(shared.nodes.some((node: any) => node.data.nodeType === 'embodied_tool_wait'))
  for (const retired of [
    'boredom-autonomy-mode.json',
    'boredom-observer-mode.json',
    'boredom-movement-mode.json',
    'boredom-reflection-mode.json',
    'robot-status-mode.json',
    'robot-goal-review-mode.json',
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, 'etc/cognitive-graphs', retired)), false)
  }
})

test('Robot Operator owns scheduling while Controller owns finite trigger work and retired workflows stay unregistered', () => {
  assert.equal(AGENT_CATALOG_DEFINITIONS['robot-autonomy-controller'].lifecycle, 'workflow')
  assert.equal(AGENT_CATALOG_DEFINITIONS['robot-autonomy-controller'].handler, 'workflow.robot-autonomy-controller')
  assert.equal(AGENT_CATALOG_DEFINITIONS['robot-autonomy-controller'].usesLLM, false)
  for (const retired of ['robot-status', 'robot-goal-review', 'boredom-observer', 'boredom-movement', 'boredom-reflection']) {
    assert.equal(retired in AGENT_CATALOG_DEFINITIONS, false)
  }
  assert.equal(AGENT_CATALOG_DEFINITIONS['robot-operator'].lifecycle, 'service')
  assert.equal(AGENT_CATALOG_DEFINITIONS['robot-operator'].servicePath, 'agents/active-operator/cli.ts')

  const agents = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc', 'agents.json'), 'utf8'))
  const services = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc', 'services.json'), 'utf8'))
  for (const retired of ['robot-status', 'robot-goal-review', 'boredom-observer', 'boredom-movement', 'boredom-reflection']) {
    assert.equal(retired in agents.agents, false)
  }
  assert.equal(services.services['robot-operator'].startOnSystemBoot, true)
  const catalog = getAgentCatalogSnapshot()
  for (const retired of ['robot-status', 'robot-goal-review']) {
    assert.equal(catalog.agents.some(agent => agent.id === retired), false)
  }
  for (const child of ['robot-autonomy-controller']) {
    const catalogItem = catalog.agents.find(agent => agent.id === child)
    assert.equal(catalogItem?.owner, 'robot-operator')
    assert.equal(catalogItem?.triggerRegistered, false)
    assert.equal(catalogItem?.canRun, true)

    const task = buildRobotOperatorManualTaskInput(
      child,
      agents.agents[child],
      'owner',
      ['--manual-check'],
    )
    assert.equal(task.handler, `workflow.${child}`)
    assert.equal(task.resource, 'system')
    assert.equal(task.source, 'user')
    assert.equal(task.username, 'owner')
    assert.equal(task.cognitiveMode, 'environment')
    assert.equal(task.input.agentId, child)
    assert.equal(task.input.triggeredBy, 'manual')
    assert.equal(typeof task.input.cycleId, 'string')
    assert.equal(task.correlationId, task.input.cycleId)
    assert.deepEqual(task.input.args, ['--manual-check'])
    assert.equal(task.metadata?.producer, 'robot-operator')
    assert.equal(task.metadata?.childAgent, child)

    const childVariables = buildAgentDescriptor(child, agents.agents[child], catalogItem).variables
    assert.equal(childVariables.find(variable => variable.key === 'runtimeOwner')?.value, 'Active Operator')
    assert.equal(childVariables.find(variable => variable.key === 'workflowHandler')?.value, `workflow.${child}`)
  }
  assert.throws(
    () => buildRobotOperatorManualTaskInput('organizer', agents.agents.organizer, 'owner'),
    /not owned by Robot Operator/,
  )
  const variables = buildAgentDescriptor(
    'robot-operator',
    services.services['robot-operator'],
  ).variables
  assert.equal(variables.some(variable => variable.key === 'maxCycleSteps'), false)
  assert.equal(variables.some(variable => variable.key === 'graph'), false)
  assert.equal(variables.some(variable => variable.key === 'robotStatusGraph'), false)
  assert.equal(variables.find(variable => variable.key === 'robotAutonomyControllerGraph')?.value, 'robot-autonomy-controller')
  assert.equal(variables.some(variable => variable.key === 'robotGoalReviewGraph'), false)
  assert.equal(variables.some(variable => variable.key === 'boredomObserverGraph'), false)
  assert.equal(variables.some(variable => variable.key === 'boredomMovementGraph'), false)
  assert.equal(variables.some(variable => variable.key === 'boredomReflectionGraph'), false)
  assert.equal(variables.some(variable => variable.key === 'autonomyGraph'), false)
  assert.equal(variables.find(variable => variable.key === 'environmentGraph')?.value, 'environment')
  const config = loadRobotOperatorConfig()
  assert.equal('maxCycleSteps' in config, false)
  assert.equal(Object.hasOwn(config, 'robotStatusGraph'), false)
  assert.equal(config.robotAutonomyControllerGraph, 'robot-autonomy-controller')
  assert.equal(Object.hasOwn(config, 'robotGoalReviewGraph'), false)
  assert.equal(Object.hasOwn(config, 'boredomObserverGraph'), false)
  assert.equal(Object.hasOwn(config, 'autonomyGraph'), false)
  assert.equal(config.environmentGraph, 'environment')
  assert.equal(robotOperatorChildGraph(config, 'robot-autonomy-controller'), 'robot-autonomy-controller')

  const engine = fs.readFileSync(path.join(ROOT, 'packages/core/src/queue/execution-engine.ts'), 'utf8')
  const domainHandlers = fs.readFileSync(path.join(ROOT, 'packages/core/src/coordinator/register-domain-handlers.ts'), 'utf8')
  const observerHandler = fs.readFileSync(path.join(ROOT, 'packages/core/src/active-operator/robot-autonomy-trigger-handler.ts'), 'utf8')
  const controller = fs.readFileSync(path.join(ROOT, 'brain/agents/active-operator/core.ts'), 'utf8')
  assert.equal(fs.existsSync(path.join(ROOT, 'packages/core/src/queue/boredom-movement-handler.ts')), false)
  assert.match(domainHandlers, /workflow\.robot-autonomy-controller/)
  assert.doesNotMatch(engine, /workflow\.robot-status|workflow\.robot-goal-review|workflow\.boredom-/)
  assert.doesNotMatch(domainHandlers, /workflow\.robot-status|workflow\.robot-goal-review|workflow\.boredom-/)
  assert.doesNotMatch(observerHandler, /hasActiveRobotAutonomyCycle|executeRobotStatusGraph|robot-status|robot-goal-review/)
  assert.doesNotMatch(observerHandler, /actions\.filter\(/)
  assert.match(observerHandler, /robotOperatorChildGraph\(config, agentId\)/)
  assert.doesNotMatch(observerHandler, /enqueueEnvironmentAction|type: 'captureImage'/)
  assert.match(observerHandler, /runGraph\(\{/)
  assert.doesNotMatch(observerHandler, /enqueueEnvironmentObservation|enqueueRobotOperatorEnvironment/)
  assert.doesNotMatch(observerHandler, /type: 'robotCommand'|chooseBoredomMovementCommand/)
  assert.match(controller, /isSleepRuntimeActive\(\)/)
  assert.doesNotMatch(controller, /(?:fs\.watch|watchDirectory)\(getQueueStateDir\(\)/)
  assert.match(controller, /eventBus\.subscribe/)
  assert.match(controller, /\$\{SERVICE_ID\}:assessment:/)
  assert.match(controller, /execution.stimulusAgent === CONTROLLER/)
  assert.doesNotMatch(controller, /cooldownMs|lastFullCycleCompletedAt|robotOperatorFullDueAt|FULL_IDLE_CONFIRMATIONS|cycle-settling/)
  assert.doesNotMatch(controller, /getQueueManager|addEventListener/)
  assert.doesNotMatch(controller, /operatorInstruction:/)
})

test('structured captureImage remains available and capability gated', async () => {
  const allowed = environmentSendActionNode.properties?.allowedActions as string[]
  assert.equal(allowed.includes('captureImage'), true)
  const envGraph = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc', 'cognitive-graphs', 'environment-mode.json'), 'utf8'))
  const activeTaskGraph = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc', 'cognitive-graphs', 'robot-active-task-mode.json'), 'utf8'))
  assert.equal(activeTaskGraph.nodes.filter((node: any) => node.data?.nodeType === 'environment_active_task_step').length, 1)
  assert.equal(activeTaskGraph.nodes.filter((node: any) => node.data?.nodeType === 'environment_active_task_wait').length, 1)
  assert.equal(envGraph.nodes.filter((node: any) => node.data?.nodeType === 'embodied_tool_dispatch').length, 1)
  assert.equal(envGraph.nodes.some((node: any) => node.data?.nodeType === 'boredom_movement'), false)

  const parsed = await environmentActionParserNode.execute({
    response: JSON.stringify({
      response: 'I need a fresh view before answering.',
      program: { steps: [{ kind: 'action', action: { type: 'captureImage' } }] },
      taskDecision: {
        outcome: 'act',
        reason: 'A current image is needed.',
        objective: 'Observe the current surroundings from a fresh image.',
        completionCriteria: 'A fresh image has been interpreted to describe the surroundings.',
        continuationPolicy: 'bounded',
        requiredCompletionBasis: 'visual_observation',
        actionPurpose: 'information_gain',
      },
    }),
    instruction: 'describe the current physical surroundings using your available senses',
    observation: {
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      sessionId: 'ainekio-01',
      timestamp: new Date().toISOString(),
      capabilities: { actions: ['captureImage'], visual: true },
    },
    sessionId: 'ainekio-01',
  }, {})
  assert.equal(parsed.program.steps.length, 1)
  assert.equal(parsed.program.steps[0]?.action.type, 'captureImage')

  const unavailable = await environmentActionParserNode.execute({
    response: JSON.stringify({
      response: 'I need current visual perception.',
      program: { steps: [{ kind: 'action', action: { type: 'captureImage' } }] },
      taskDecision: {
        outcome: 'act',
        reason: 'A current image is needed.',
        objective: 'Observe the current surroundings from a fresh image.',
        completionCriteria: 'A fresh image has been interpreted to describe the surroundings.',
        continuationPolicy: 'bounded',
        requiredCompletionBasis: 'visual_observation',
        actionPurpose: 'information_gain',
      },
    }),
    instruction: 'inspect the current physical environment',
    observation: {
      environmentId: 'ainekio', adapter: 'ainekio-gateway', sessionId: 'ainekio-01',
      timestamp: new Date().toISOString(), capabilities: { actions: [], visual: false },
    },
    sessionId: 'ainekio-01',
  }, {})
  assert.equal(unavailable.program, null)
  assert.equal(unavailable.response, '')
  assert.match(unavailable.error, /camera is not currently available/i)
})

test('Robot Operator Input supplies cycle correlation for optional conversation metadata', async () => {
  const result = await robotOperatorInputNode.execute({}, {
    robotOperatorContext: {
      robotObserver: {
      cycleId: 'episode-response',
      step: 3,
      triggerSource: 'autonomy',
      graph: 'environment',
      requestedBy: 'robot-autonomy-controller',
      },
    },
  }, {})
  assert.equal(result.responseMetadata.correlationId, 'episode-response')
  assert.equal(result.responseMetadata.dialogueSource, 'robot-autonomy-controller')
  assert.equal('episodeId' in result.responseMetadata, false)
  assert.equal('episodeStatus' in result.responseMetadata, false)
})

test('Active Operator dashboard exposes Robot Operator children without private payloads', () => {
  const dashboard = fs.readFileSync(path.join(ROOT, 'apps/site/src/components/ActiveOperatorDashboard.svelte'), 'utf8')
  const statusHandler = fs.readFileSync(path.join(ROOT, 'packages/core/src/api/handlers/active-operator.ts'), 'utf8')
  const reflectionCard = fs.readFileSync(path.join(ROOT, 'apps/site/src/components/chat/cards/ReflectionCard.svelte'), 'utf8')
  assert.match(dashboard, /robot-autonomy-controller/)
  assert.doesNotMatch(dashboard, /robot-status|robot-goal-review/)
  assert.match(reflectionCard, /robot-autonomy-controller/)
  assert.match(dashboard, /Active Operator/)
  assert.match(dashboard, /activationPoints/)
  assert.match(dashboard, /lastAssessment/)
  assert.match(dashboard, /Recent autonomy activity/)
  assert.match(statusHandler, /readRobotOperatorRuntimeState/)
  assert.doesNotMatch(statusHandler, /operatorInstruction|memoryContext|visuals|dataUrl/)
})
