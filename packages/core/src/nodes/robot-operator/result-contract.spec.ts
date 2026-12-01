import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import {
  EMBODIED_NATIVE_TOOLS,
  buildEmbodiedNativeTools,
  TOOL_LOOP_SYSTEM_HEADER,
} from '../../environment-interface/tool-loop.js'
import {
  SLIM_TRIAGE_JSON_SCHEMA,
  SLIM_TRIAGE_SYSTEM_HEADER,
  parseSlimTriageOutput,
} from '../llm/orchestrator-llm.node.js'

test('Environment Mode graph enforces unified 2-speed native tool-loop topology with unbounded iterations', () => {
  const graph = JSON.parse(fs.readFileSync(new URL('../../../../../etc/cognitive-graphs/environment-mode.json', import.meta.url), 'utf8'))
  assert.equal(graph.scheduler.maxLoopIterations, 0, 'Gate 3 forbidden: maxLoopIterations must stay 0 (unbounded)')
  const ttsThinkingOut = graph.nodes.find((node: any) => node.id === 'tts-thinking-out')
  assert.equal(graph.nodes.length, ttsThinkingOut ? 16 : 15)
  const types = new Set(graph.nodes.map((node: any) => node.data.nodeType))
  for (const expected of [
    'environment_event_request',
    'environment_bridge_input',
    'conversation_history',
    'orchestrator_llm',
    'memory_router',
    'environment_context_builder',
    'model_router',
    'embodied_tool_dispatch',
    'inner_dialogue_buffer',
    'inner_dialogue_saver',
    'tts',
    'embodied_tool_wait',
    'workflow_call',
    'robot_status_out',
  ]) {
    assert.ok(types.has(expected), `environment-mode.json must include ${expected}`)
  }
  const ttsNodes = graph.nodes.filter((node: any) => node.data.nodeType === 'tts')
  assert.equal(ttsNodes.length, ttsThinkingOut ? 2 : 1)
  assert.equal(graph.nodes.filter((node: any) => node.data.nodeType === 'robot_status_out').length, 1)
  assert.equal(graph.edges.filter((edge: any) => edge.data?.loop === true).length, 3)
  const reasoningModel = graph.nodes.find((node: any) => node.id === 'reasoning-model')
  assert.equal(reasoningModel?.data?.properties?.enableThinking, false, 'reasoning-model must keep enableThinking=false by default')
  assert.equal(
    graph.edges.some((edge: any) => edge.source === 'loop-context-init' && edge.sourceHandle === 'enableThinking' && edge.target === 'reasoning-model' && edge.targetHandle === 'enableThinking'),
    true,
  )
  assert.equal(
    graph.edges.some((edge: any) => edge.source === 'tool-wait' && edge.sourceHandle === 'enableThinking' && edge.target === 'reasoning-model' && edge.targetHandle === 'enableThinking' && edge.data?.loop === true),
    true,
  )
})

test('Active Operator graph uses compact single-LLM activation assessment and dispatches selected operations', () => {
  const graph = JSON.parse(fs.readFileSync(new URL('../../../../../etc/cognitive-graphs/robot-autonomy-controller-mode.json', import.meta.url), 'utf8'))
  const nodeTypes = graph.nodes.map((node: any) => node.data.nodeType)
  assert.equal(nodeTypes.filter((type: string) => type === 'model_router').length, 1, 'Active Operator must run one activation-assessment LLM')
  assert.equal(nodeTypes.includes('orchestrator_llm'), false, 'Active Operator must not reintroduce legacy 0.8B pre-router bloat')
  assert.equal(nodeTypes.includes('robot_autonomy_controller_parser'), true)
  assert.equal(nodeTypes.includes('active_operator_dispatch'), true)
  assert.equal(nodeTypes.includes('inner_dialogue_buffer'), true)
  assert.equal(nodeTypes.includes('tts'), true)
  const llmNode = graph.nodes.find((node: any) => node.id === 'llm')
  assert.equal(llmNode?.data?.properties?.enableThinking, false, 'Active Operator llm must keep enableThinking=false by default')
  assert.equal(
    graph.edges.some((edge: any) => edge.source === 'context' && edge.sourceHandle === 'fullMode' && edge.target === 'llm' && edge.targetHandle === 'enableThinking'),
    true,
  )
  assert.equal(fs.existsSync(new URL('../../../../../etc/cognitive-graphs/robot-goal-review-mode.json', import.meta.url)), false)
  assert.equal(fs.existsSync(new URL('../../../../../etc/cognitive-graphs/robot-status-mode.json', import.meta.url)), false)
})

test('Embodied native tool-loop contract exposes exact 6 tools and filters head_pan_tilt on V2 bodies', () => {
  assert.equal(TOOL_LOOP_SYSTEM_HEADER, 'Role: embodied_tool_loop_specialist')
  assert.deepEqual(
    EMBODIED_NATIVE_TOOLS.map(tool => tool.function.name),
    [
      'sense_environment',
      'move_body',
      'control_posture_or_expression',
      'speak_aloud',
      'delegate_operator',
      'complete_or_park_objective',
    ],
  )
  const v2Tools = buildEmbodiedNativeTools({ actions: ['move', 'requestMotion', 'captureImage', 'faceExpression', 'stop'] })
  const posture = v2Tools.find(tool => tool.function.name === 'control_posture_or_expression')!
  const kindEnum = (posture.function.parameters as any).properties.kind.enum as string[]
  assert.equal(kindEnum.includes('head_pan_tilt'), false, 'V2 bodies without look must omit head_pan_tilt')
  const complete = v2Tools.find(tool => tool.function.name === 'complete_or_park_objective')!
  assert.deepEqual(
    (complete.function.parameters as any).properties.status.enum,
    ['completed', 'parked', 'failed', 'await_user'],
  )
})

test('Slim 4-way triage contract validates routes and rejects memory fields when needsMemory is false', () => {
  assert.equal(SLIM_TRIAGE_SYSTEM_HEADER, 'Role: environment_intent_specialist')
  assert.deepEqual(SLIM_TRIAGE_JSON_SCHEMA.required, ['route', 'needsMemory', 'needsToolUse'])
  assert.deepEqual(SLIM_TRIAGE_JSON_SCHEMA.properties.route.enum, [
    'simple_chat',
    'one_shot_action',
    'embodied_reply',
    'multi_step_loop',
  ])
  const multi = parseSlimTriageOutput(JSON.stringify({ route: 'multi_step_loop', needsMemory: false, needsToolUse: false }))
  assert.equal(multi.route, 'multi_step_loop')
  const embodied = parseSlimTriageOutput(JSON.stringify({ route: 'embodied_reply', needsMemory: false, needsToolUse: false }))
  assert.equal(embodied.route, 'embodied_reply')
  assert.throws(
    () => parseSlimTriageOutput(JSON.stringify({ route: 'simple_chat', needsMemory: false, needsToolUse: false, memoryQuery: 'keys' })),
    /must omit memory fields/,
  )
})
