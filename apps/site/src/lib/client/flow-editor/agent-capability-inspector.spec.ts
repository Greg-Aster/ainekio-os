import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import type { Connection, Edge } from '@xyflow/svelte'
import {
  CANONICAL_EMBODIED_TOOL_NAMES,
  DEFAULT_GRAPH_SCHEDULER,
} from '@metahuman/core/cognitive-graph-contract'
import {
  inspectAgentCapabilities,
  type InspectableGraph,
} from './agent-capability-inspector'
import {
  connectionProblem,
  connectionTypeWarning,
  validateAuthoringGraph,
} from './graph-authoring'
import {
  enrichGraphWithSchemas,
  serializeGraphForPersistence,
  type EditorNode,
  type SvelteFlowGraph,
} from './template-converter'

function modelRouterNode(id = 'agent-model'): EditorNode {
  return {
    id,
    type: 'llmNode',
    position: { x: 420, y: 240 },
    data: {
      nodeType: 'cognitive/model_router',
      title: 'Reasoning Model',
      properties: {
        role: 'persona',
        temperature: 0.5,
        maxTokens: 512,
        repeatPenalty: 1.05,
        cachePrompt: true,
        enableThinking: false,
      },
      schema: {
        id: 'model_router',
        name: 'Model Router',
        category: 'model',
        color: '#ef4444',
        bgColor: '#991b1b',
        description: 'Calls the reasoning model.',
        inputs: [
          { name: 'messages', type: 'array', description: 'Messages' },
          { name: 'tools', type: 'any', optional: true, description: 'Attached native tools' },
        ],
        outputs: [
          { name: 'response', type: 'string', description: 'Model response' },
        ],
        execution: { activation: 'required-inputs', requiredInputs: ['messages'] },
      },
    },
  }
}

function toolCapabilityNode(id: string, toolName: string, y: number): EditorNode {
  return {
    id,
    type: 'skillNode',
    position: { x: 60, y },
    data: {
      nodeType: 'cognitive/tool_capability',
      title: `Tool: ${toolName}`,
      properties: { toolName, descriptionOverride: '', customSchemaJson: '' },
      schema: {
        id: 'tool_capability',
        name: 'Tool Capability',
        category: 'skill',
        color: '#fb923c',
        bgColor: '#9a3412',
        description: 'Declarative tool capability.',
        inputs: [],
        outputs: [{ name: 'tool', type: 'object', description: 'Tool binding' }],
        execution: { activation: 'any-input', requiredInputs: [] },
      },
    },
  }
}

function buildScope4FanInGraph(toolNames: readonly string[]): SvelteFlowGraph {
  const historyNode: EditorNode = {
    id: 'history',
    type: 'contextNode',
    position: { x: 60, y: 40 },
    data: {
      nodeType: 'cognitive/conversation_history',
      title: 'Conversation History',
      properties: { mode: 'conversation', limit: 24, blockStride: 8, includeInnerDialogue: false },
      schema: {
        id: 'conversation_history',
        name: 'Conversation History',
        category: 'context',
        color: '#22d3ee',
        bgColor: '#155e75',
        description: 'History source',
        inputs: [],
        outputs: [{ name: 'messages', type: 'array', description: 'Messages' }],
        execution: { activation: 'any-input', requiredInputs: [] },
      },
    },
  }
  const bufferOut: EditorNode = {
    id: 'conv-buf',
    type: 'outputNode',
    position: { x: 820, y: 160 },
    data: {
      nodeType: 'cognitive/conversation_buffer',
      title: 'Conversation Buffer',
      properties: { mode: 'conversation' },
      schema: {
        id: 'conversation_buffer',
        name: 'Conversation Buffer',
        category: 'output',
        color: '#4ade80',
        bgColor: '#166534',
        description: 'Buffer sink',
        inputs: [{ name: 'response', type: 'string', description: 'Response' }],
        outputs: [],
        execution: { activation: 'any-input', requiredInputs: [] },
      },
    },
  }
  const ttsOut: EditorNode = {
    id: 'tts-out',
    type: 'outputNode',
    position: { x: 820, y: 320 },
    data: {
      nodeType: 'cognitive/tts',
      title: 'Conversation TTS',
      properties: { defaultMode: 'conversation' },
      schema: {
        id: 'tts',
        name: 'TTS Output',
        category: 'output',
        color: '#4ade80',
        bgColor: '#166534',
        description: 'Speech sink',
        inputs: [{ name: 'text', type: 'string', description: 'Text' }],
        outputs: [],
        execution: { activation: 'any-input', requiredInputs: [] },
      },
    },
  }
  const toolNodes = toolNames.map((name, i) => toolCapabilityNode(`tool-${i}`, name, 160 + i * 80))
  const edges: Edge[] = [
    { id: 'e-hist', source: 'history', sourceHandle: 'messages', target: 'agent-model', targetHandle: 'messages' },
    ...toolNodes.map((node, i) => ({
      id: `e-tool-${i}`,
      source: node.id,
      sourceHandle: 'tool',
      target: 'agent-model',
      targetHandle: 'tools',
    })),
    { id: 'e-buf', source: 'agent-model', sourceHandle: 'response', target: 'conv-buf', targetHandle: 'response' },
    { id: 'e-tts', source: 'agent-model', sourceHandle: 'response', target: 'tts-out', targetHandle: 'text' },
  ]
  return {
    version: '1.0',
    name: 'Scope 4 Capability Loop',
    description: 'Declarative embodied graph',
    scheduler: { ...DEFAULT_GRAPH_SCHEDULER, executionMode: 'capability-loop' },
    nodes: [historyNode, ...toolNodes, modelRouterNode(), bufferOut, ttsOut],
    edges,
  }
}

test('inspectAgentCapabilities inspects live etc/cognitive-graphs/environment-mode.json', () => {
  const envGraph = JSON.parse(
    fs.readFileSync(new URL('../../../../../../etc/cognitive-graphs/environment-mode.json', import.meta.url), 'utf8'),
  ) as InspectableGraph

  const result = inspectAgentCapabilities(envGraph)
  assert.ok(result)
  assert.equal(result.executionMode, 'superstep-graph')
  assert.equal(result.model.nodeId, 'reasoning-model')
  assert.equal(result.model.role, 'persona')
  assert.equal(result.model.temperature, 0.7)
  assert.equal(result.model.cachePrompt, true)
  assert.equal(result.model.enableThinking, false)
  assert.deepEqual(result.historyPolicy, {
    nodeId: 'conversation-history',
    mode: 'conversation',
    limit: 24,
    blockStride: 8,
    includeInnerDialogue: true,
  })
  const zones = new Map(result.contextSources.map(src => [src.nodeId, src.zone]))
  assert.equal(zones.get('conversation-history'), 'prefix')
  assert.equal(zones.get('loop-context-init'), 'prefix')
  assert.equal(zones.get('turn-input'), 'turn_envelope')
  assert.equal(zones.get('robot-state'), 'turn_envelope')
  assert.deepEqual(result.toolNames, [...CANONICAL_EMBODIED_TOOL_NAMES])
  assert.equal(result.matchesToolLoopContract, true)
  assert.deepEqual(result.outputs.conversationTts, { enabled: true, muted: false, nodeId: 'tts-out' })
  assert.deepEqual(result.outputs.thoughtTts, { enabled: false, muted: true, nodeId: 'tts-thinking-out' })
  assert.equal(result.outputs.conversationBuffer.enabled, true)
  assert.equal(result.outputs.episodicMemory.enabled, true)
  assert.equal(result.outputs.innerDialogue.enabled, true)
  assert.equal(result.outputs.imageOutput.enabled, true)
  assert.equal(result.outputs.robotStatus.enabled, true)
  assert.match(result.kvPrefixFingerprint, /^[a-f0-9]{16}$/)
})

test('Scope 4 multi-tool_capability fan-in onto model_router.tools validates cleanly and sorts canonically', () => {
  const reversedTools = [...CANONICAL_EMBODIED_TOOL_NAMES].reverse()
  const graph = buildScope4FanInGraph(reversedTools)

  // Every tool_capability -> model_router.tools connection is allowed with zero warnings.
  const toolEdges = graph.edges.filter(edge => edge.targetHandle === 'tools')
  assert.equal(toolEdges.length, 6)
  for (const edge of toolEdges) {
    assert.equal(connectionProblem(graph.nodes, graph.edges, edge as Connection, edge.id), null)
    assert.equal(connectionTypeWarning(graph.nodes, edge as Connection), null)
  }
  assert.deepEqual(validateAuthoringGraph(graph), [])

  const inspected = inspectAgentCapabilities(graph)!
  assert.equal(inspected.executionMode, 'capability-loop')
  assert.deepEqual(inspected.toolNames, [...CANONICAL_EMBODIED_TOOL_NAMES])
  assert.equal(inspected.matchesToolLoopContract, true)
  assert.equal(inspected.tools.every(tool => tool.source === 'tool_capability' && tool.canonical), true)
})

test('kvPrefixFingerprint is invariant under node dragging, node reordering, and edge reordering', () => {
  const base = buildScope4FanInGraph([...CANONICAL_EMBODIED_TOOL_NAMES])
  const baseResult = inspectAgentCapabilities(base)!

  const shuffled = structuredClone(base)
  shuffled.nodes.reverse()
  shuffled.edges.reverse()
  for (const node of shuffled.nodes) {
    node.position = { x: node.position.x + 317, y: node.position.y - 211 }
  }
  const shuffledResult = inspectAgentCapabilities(shuffled)!
  assert.equal(shuffledResult.kvPrefixFingerprint, baseResult.kvPrefixFingerprint)
  assert.deepEqual(shuffledResult.toolNames, baseResult.toolNames)
  assert.deepEqual(shuffledResult.contextSources, baseResult.contextSources)

  // Detaching one tool flips matchesToolLoopContract to false and changes kvPrefixFingerprint.
  const detached = structuredClone(base)
  detached.edges = detached.edges.filter(edge => edge.id !== 'e-tool-0')
  const detachedResult = inspectAgentCapabilities(detached)!
  assert.equal(detachedResult.toolNames.length, 5)
  assert.equal(detachedResult.matchesToolLoopContract, false)
  assert.notEqual(detachedResult.kvPrefixFingerprint, baseResult.kvPrefixFingerprint)

  // Muting TTS is detected cleanly without disrupting conversation buffer.
  const mutedTts = structuredClone(base)
  mutedTts.nodes.find(node => node.id === 'tts-out')!.data.muted = true
  const mutedResult = inspectAgentCapabilities(mutedTts)!
  assert.deepEqual(mutedResult.outputs.conversationTts, { enabled: false, muted: true, nodeId: 'tts-out' })
  assert.equal(mutedResult.outputs.conversationBuffer.enabled, true)
})

test('executionMode round-trips through template-converter and invalid values are rejected', () => {
  const graph = buildScope4FanInGraph(['sense_environment', 'custom_probe'])
  const serialized = serializeGraphForPersistence(enrichGraphWithSchemas(graph))
  assert.equal(serialized.scheduler.executionMode, 'capability-loop')

  const inspected = inspectAgentCapabilities(serialized)!
  assert.equal(inspected.executionMode, 'capability-loop')
  assert.deepEqual(inspected.toolNames, ['sense_environment', 'custom_probe'])
  assert.equal(inspected.matchesToolLoopContract, false)

  const omitted = structuredClone(graph)
  delete omitted.scheduler.executionMode
  assert.equal(inspectAgentCapabilities(omitted)?.executionMode, 'superstep-graph')

  const invalid = structuredClone(graph) as any
  invalid.scheduler.executionMode = 'unknown-runtime'
  assert.ok(validateAuthoringGraph(invalid).some(issue => issue.level === 'error' && /Execution mode/.test(issue.message)))
})
