import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import type { SvelteFlowGraph } from '../packages/core/src/graph/cognitive-graph-schema.js'
import { scheduleAcceptedOutput, scheduleLoopIteration } from '../packages/core/src/graph/graph-executor.js'
import { eventBus } from '../packages/core/src/infrastructure/event-bus/client.js'
import {
  getNode,
  getNodeExecutor,
  parseSlimTriageOutput,
  SLIM_TRIAGE_JSON_SCHEMA,
} from '../packages/core/src/nodes/index.js'

const ROOT = process.cwd()
const GRAPH_PATH = path.join(ROOT, 'etc', 'cognitive-graphs', 'dual-mode.json')

async function loadGraph(filePath = GRAPH_PATH): Promise<SvelteFlowGraph> {
  return JSON.parse(await readFile(filePath, 'utf8'))
}

function edgeExists(
  graph: SvelteFlowGraph,
  source: string,
  sourceHandle: string,
  target: string,
  targetHandle: string,
): boolean {
  return graph.edges.some(edge => edge.source === source
    && edge.sourceHandle === sourceHandle
    && edge.target === target
    && edge.targetHandle === targetHandle)
}

function validateContracts(graph: SvelteFlowGraph): void {
  const nodeById = new Map(graph.nodes.map(node => [node.id, node]))

  for (const node of graph.nodes) {
    const definition = getNode(node.data.nodeType)
    assert(definition, `Missing executor contract for node ${node.id} (${node.data.nodeType})`)

    for (const property of Object.keys(node.data.properties || {})) {
      assert(
        property in (definition.propertySchemas || {}),
        `Undeclared property ${definition.id}.${property}`,
      )
    }
  }

  for (const edge of graph.edges) {
    const source = nodeById.get(edge.source)
    const target = nodeById.get(edge.target)
    assert(source, `Missing source node for ${edge.id}`)
    assert(target, `Missing target node for ${edge.id}`)

    const sourceDefinition = getNode(source.data.nodeType)!
    const targetDefinition = getNode(target.data.nodeType)!
    assert(
      sourceDefinition.outputs.some(output => output.name === edge.sourceHandle),
      `Undeclared output ${sourceDefinition.id}.${edge.sourceHandle}`,
    )
    assert(
      targetDefinition.inputs.some(input => input.name === edge.targetHandle),
      `Undeclared input ${targetDefinition.id}.${edge.targetHandle}`,
    )
  }
}

function validateWorkflowShape(graph: SvelteFlowGraph): void {
  assert.equal(graph.cognitiveMode, 'dual')
  assert.equal(graph.nodes.length, 19)

  const userInput = graph.nodes.find(node => node.id === 'user-input')
  assert.equal(userInput?.data.nodeType, 'user_input')
  assert.equal(userInput?.data.properties?.saveToBuffer, true)
  assert.equal(userInput?.data.properties?.saveToLongTermMemory, true)

  const nodeTypes = new Set(graph.nodes.map(node => node.data.nodeType))
  const retiredOrCruft = [
    'operator_eligibility',
    'claude_full_task',
    'persona_llm',
    'reflector_llm',
    'quality_scorer',
    'feedback_router',
    'session_context',
    'system_settings',
    'cot_stripper',
    'graph_note',
    'output_viewer',
    'text_input',
    'chat_view',
  ]
  for (const nodeType of retiredOrCruft) {
    assert(!nodeTypes.has(nodeType), `Unified dual-mode.json must not contain ${nodeType}`)
  }

  // LLM-decided triage, conditional recall, conditional Big Brother admission, and Model Router
  assert(edgeExists(graph, 'user-input', 'message', 'semantic-triage', 'message'))
  assert(edgeExists(graph, 'semantic-triage', 'analysis', 'memory-router', 'orchestratorHints'))
  assert(edgeExists(graph, 'user-input', 'message', 'big-brother-tool', 'request'))
  assert(edgeExists(graph, 'semantic-triage', 'analysis', 'big-brother-tool', 'selectedContext'))
  assert(edgeExists(graph, 'persona-loader', 'formatted', 'context-builder', 'personaText'))
  assert(edgeExists(graph, 'context-builder', 'messages', 'chat-model', 'messages'))

  // Card-response branch shares canonical persistence and output tail
  assert(edgeExists(graph, 'card-input', 'message', 'conversation-buffer', 'userMessage'))
  assert(edgeExists(graph, 'card-context-writer', 'response', 'thinking-stripper', 'response'))
  assert(edgeExists(graph, 'card-context-writer', 'responseBufferId', 'conversation-buffer', 'responseBufferId'))

  // Shared outward delivery preserves raw presentation for UI and stripped persistence for memory/TTS
  assert(edgeExists(graph, 'chat-model', 'response', 'stream-writer', 'response'))
  assert(edgeExists(graph, 'chat-model', 'response', 'thinking-stripper', 'response'))
  assert(edgeExists(graph, 'thinking-stripper', 'stripped', 'conversation-buffer', 'response'))
  assert(edgeExists(graph, 'conversation-buffer', 'entries', 'memory-capture', 'entries'))
  assert(edgeExists(graph, 'conversation-buffer', 'response', 'memory-capture', 'passthrough'))
  assert(edgeExists(graph, 'memory-capture', 'passthrough', 'tts-out', 'conversation'))
  assert(edgeExists(graph, 'memory-capture', 'passthrough', 'body-control-text-out', 'text'))
  assert(!edgeExists(graph, 'conversation-buffer', 'response', 'tts-out', 'conversation'),
    'Speech must follow conversation memory persistence')
}

function validateRetiredNodesAndGraphs(): void {
  for (const retiredNode of [
    'operator_eligibility',
    'claude_full_task',
    'persona_llm',
    'reflector_llm',
    'desire_safety_reviewer',
    'audio_transcript_input',
    'audio_memory_saver',
    'curiosity_question_generator',
    'daydreamer_generator',
  ]) {
    assert.equal(getNode(retiredNode), undefined, `Retired node ${retiredNode} must be deleted from registry`)
    assert.equal(getNodeExecutor(retiredNode), null, `Retired executor ${retiredNode} must be removed`)
  }

  for (const retiredGraph of [
    'agent-mode.json',
    'emulation-mode.json',
    'response-pipeline.json',
    'robot-buffer-admission.json',
  ]) {
    assert.equal(
      existsSync(path.join(ROOT, 'etc', 'cognitive-graphs', retiredGraph)),
      false,
      `Retired graph ${retiredGraph} must be removed`,
    )
  }
}

async function validateSemanticRoutingAndModeGating(): Promise<void> {
  // Regression guard: words that previously triggered operator_eligibility substring regex
  // ("forget", "running", "listening", "creative", "showed") are strictly LLM-decided via slim_triage.
  const formerKeywordTraps = [
    'Please do not forget to bring water tomorrow.',
    'I went running by the lake this morning.',
    'Thanks for listening to my story.',
    'That was such a creative painting.',
    'She showed me photos of her garden.',
  ]
  assert.deepEqual(SLIM_TRIAGE_JSON_SCHEMA.required, ['route', 'needsMemory', 'needsToolUse'])
  for (const message of formerKeywordTraps) {
    const conversational = parseSlimTriageOutput(JSON.stringify({
      route: 'simple_chat',
      needsMemory: false,
      needsToolUse: false,
    }))
    assert.equal(conversational.needsToolUse, false, `LLM conversational route for "${message}" must not be forced into tool use`)
    const delegated = parseSlimTriageOutput(JSON.stringify({
      route: 'multi_step_loop',
      needsMemory: false,
      needsToolUse: true,
    }))
    assert.equal(delegated.needsToolUse, true, `LLM tool route for "${message}" must remain selectable`)
  }

  const userInput = getNodeExecutor('user_input')!
  const emulation = await userInput({}, {
    userMessage: 'List my files',
    cognitiveMode: 'emulation',
    useOperator: true,
  }, {})
  assert.equal(emulation.allowTools, false, 'Emulation mode must skip Big Brother tool admission')
  assert.equal(emulation.isChatTurn, true)
  assert.equal(emulation.isCardResponse, false)

  const agent = await userInput({}, {
    userMessage: 'List my files',
    cognitiveMode: 'agent',
    useOperator: true,
  }, {})
  assert.equal(agent.allowTools, true, 'Agent mode with owner authorization permits tool admission')
  assert.equal(agent.isChatTurn, true)

  const cardReply = await userInput({}, {
    userMessage: 'Here is my curiosity answer.',
    cardType: 'curiosity_response',
    cognitiveMode: 'dual',
    useOperator: true,
  }, { saveToBuffer: true, saveToLongTermMemory: true })
  assert.equal(cardReply.isCardResponse, true)
  assert.equal(cardReply.isChatTurn, false)
  assert.equal(cardReply.allowTools, false)
  assert.equal(cardReply.bufferSaved, false, 'Card replies persist their 2-entry exchange in the card branch')
}

function validateLoopScheduling(): void {
  const loopBody = ['8', '17', '33', '19', '20']
  const outputPath = ['35', '31', '23', '26', '21', '36', '22']
  const initialTail = [...outputPath, 'unrelated']

  const retryQueue = scheduleLoopIteration(initialTail, loopBody, outputPath, '34')
  assert.deepEqual(retryQueue, [...loopBody, '34', 'unrelated'])
  for (const outputNode of outputPath) {
    assert(!retryQueue.includes(outputNode), `Rejected output node ${outputNode} remained queued`)
  }

  const acceptedQueue = scheduleAcceptedOutput(
    ['31', '23', 'unrelated', '35'],
    outputPath,
  )
  assert.deepEqual(acceptedQueue, [...outputPath, 'unrelated'])
}

async function validateUnifiedConsciousnessContextBuilder(): Promise<void> {
  const contextBuilder = getNodeExecutor('context_builder')!
  const out = await contextBuilder(
    {
      query: 'How are you feeling right now?',
      conversationHistory: [
        {
          role: 'system',
          content: '[Inner thought - reflection]: <think>internal</think>I noticed the afternoon sun warming the studio rug.',
          meta: { isInnerDialogue: true, originalRole: 'reflection' },
        },
        { role: 'user', content: 'Morning Ainekio!' },
        { role: 'assistant', content: 'Morning! Good to see you.' },
      ],
    },
    { cognitiveMode: 'dual' },
    {},
  )

  assert.equal(out.messages.length, 4, 'system + 2 pure dialogue prefix messages + 1 active user message')
  assert.equal(out.messages[0].role, 'system')
  assert.deepEqual(
    out.messages.slice(1, 3),
    [
      { role: 'user', content: 'Morning Ainekio!' },
      { role: 'assistant', content: 'Morning! Good to see you.' },
    ],
    'Prefix dialogue history must remain pure user/assistant turns for KV cache reuse',
  )
  assert.equal(out.messages[3].role, 'user')
  assert.match(out.messages[3].content, /Recent inner thoughts:\n- \(reflection\) I noticed the afternoon sun warming the studio rug\./)
  assert.doesNotMatch(out.messages[3].content, /<think>/)
  assert.match(out.messages[3].content, /How are you feeling right now\?$/)
}

async function main(): Promise<void> {
  const graph = await loadGraph()
  validateContracts(graph)
  validateWorkflowShape(graph)
  validateRetiredNodesAndGraphs()
  await validateSemanticRoutingAndModeGating()
  await validateUnifiedConsciousnessContextBuilder()
  validateLoopScheduling()
  console.log('Dual-mode graph contract validation passed')
}

main()
  .then(() => {
    eventBus.disconnect()
    process.exit(0)
  })
  .catch(error => {
    eventBus.disconnect()
    console.error(error)
    process.exit(1)
  })
