import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { validateSvelteFlowGraph, type SvelteFlowGraph } from '../../graph/cognitive-graph-schema.js'
import { findMissingExecutors } from '../../graph/graph-runtime.js'
import { getNode } from '../index.js'

const root = path.resolve(process.cwd())

function load(name: string): SvelteFlowGraph {
  return validateSvelteFlowGraph(JSON.parse(
    fs.readFileSync(path.join(root, 'etc', 'cognitive-graphs', name), 'utf8'),
  ))
}

function assertRegisteredHandles(graph: SvelteFlowGraph): void {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]))
  for (const edge of graph.edges) {
    const source = nodes.get(edge.source)
    const target = nodes.get(edge.target)
    assert.ok(source, `missing source node for ${edge.id}`)
    assert.ok(target, `missing target node for ${edge.id}`)
    const sourceDefinition = getNode(source!.data.nodeType)
    const targetDefinition = getNode(target!.data.nodeType)
    assert.ok(sourceDefinition, `missing source executor for ${source!.data.nodeType}`)
    assert.ok(targetDefinition, `missing target executor for ${target!.data.nodeType}`)
    assert.ok(
      sourceDefinition!.outputs.some(output => output.name === edge.sourceHandle),
      `${edge.id} uses missing source handle ${source!.data.nodeType}.${edge.sourceHandle}`,
    )
    assert.ok(
      targetDefinition!.inputs.some(input => input.name === edge.targetHandle),
      `${edge.id} uses missing target handle ${target!.data.nodeType}.${edge.targetHandle}`,
    )
  }
}

test('Train of Thought graph uses only registered executors and current handle contracts', () => {
  const graph = load('train-of-thought.json')
  assert.deepEqual(findMissingExecutors(graph), [])
  assertRegisteredHandles(graph)
  assert.equal(graph.nodes.some(node => node.data.nodeType.startsWith('scratchpad_')), false)
  assert.equal(graph.nodes.filter(node => node.data.nodeType === 'inner_dialogue_buffer').length, 1)
  assert.equal(graph.nodes.filter(node => node.data.nodeType === 'thought_aggregator').length, 1)
  const backEdge = graph.edges.find(edge => edge.source === 'route' && edge.target === 'generate')
  assert.equal(backEdge?.data?.loop, true)
  assert.deepEqual(backEdge?.data?.when, { output: 'branch', equals: 'false' })
})

test('Reflector and Unified Curiosity own explicit 20 percent seeded follow-on nodes', () => {
  for (const [name, sourceAgent] of [
    ['reflector-mode.json', 'reflector'],
    ['curiosity-mode.json', 'inner-curiosity'],
  ] as const) {
    const graph = load(name)
    assertRegisteredHandles(graph)
    const triggers = graph.nodes.filter(node => node.data.nodeType === 'agent_trigger')
    assert.equal(triggers.length, 1, `${name} must have exactly one follow-on trigger`)
    assert.equal(triggers[0].data.properties?.agentName, 'train-of-thought')
    assert.equal(triggers[0].data.properties?.sourceAgent, sourceAgent)
    assert.equal(triggers[0].data.properties?.probability, 0.2)
    const incoming = graph.edges.filter(edge => edge.target === triggers[0].id)
    assert.equal(incoming.length, 1)
    assert.equal(incoming[0].targetHandle, 'seed')
  }
})

test('Unified Curiosity graph owns outward, inner, and research cognition without separate adapter graphs', () => {
  const graph = load('curiosity-mode.json')
  assert.deepEqual(findMissingExecutors(graph), [])
  assertRegisteredHandles(graph)

  for (const nodeType of [
    'inner_curiosity_state',
    'curiosity_weighted_sampler',
    'persona_loader',
    'curiosity_question_saver',
    'inner_curiosity_question_generator',
    'inner_curiosity_answer_generator',
    'inner_curiosity_prepare',
    'inner_dialogue_buffer',
    'inner_dialogue_saver',
    'agent_trigger',
    'inner_curiosity_complete',
    'curiosity_research',
  ]) {
    assert.equal(
      graph.nodes.filter(node => node.data.nodeType === nodeType).length,
      1,
      `curiosity-mode.json must contain exactly one ${nodeType}`,
    )
  }

  // Outward curiosity questions and private inner-curiosity reflections must stay on separate TTS nodes
  // so inner curiosity stays muted by default without silencing outward curiosity questions.
  const ttsNodes = graph.nodes.filter(node => node.data.nodeType === 'tts')
  assert.equal(ttsNodes.length, 2, 'curiosity-mode.json must separate outward and muted inner TTS nodes')
  const outwardTts = ttsNodes.find(node => node.id === '9')
  const innerTts = ttsNodes.find(node => node.id === 'inner-tts-out')
  assert.ok(outwardTts, 'curiosity-mode.json must keep outward TTS node 9')
  assert.equal(outwardTts.data.properties?.defaultMode, 'conversation')
  assert.notEqual(outwardTts.data.properties?.muted, true)
  assert.ok(innerTts, 'curiosity-mode.json must include dedicated muted inner-tts-out node')
  assert.equal(innerTts.data.properties?.defaultMode, 'inner')
  assert.equal(innerTts.data.properties?.muted, true)
  assert.ok(
    graph.edges.some(edge => edge.source === 'memory' && edge.target === 'inner-tts-out' && edge.targetHandle === 'innerDialogue'),
    'private inner curiosity reflections must route exclusively to muted inner-tts-out',
  )
  assert.equal(
    graph.edges.some(edge => edge.target === '9' && edge.targetHandle === 'innerDialogue'),
    false,
    'unmuted outward TTS node 9 must never receive innerDialogue edges',
  )
  for (const retiredInGraph of [
    'persona_formatter',
    'curiosity_question_generator',
    'inner_curiosity_memory_search',
    'inner_curiosity_entry',
    'inner_curiosity_no_memories',
    'curiosity_research_input',
  ]) {
    assert.equal(
      graph.nodes.some(node => node.data.nodeType === retiredInGraph),
      false,
      `curiosity-mode.json must not retain redundant node ${retiredInGraph}`,
    )
  }

  assert.equal(fs.existsSync(path.join(root, 'etc', 'cognitive-graphs', 'inner-curiosity-follow-on.json')), false)
  assert.equal(fs.existsSync(path.join(root, 'etc', 'cognitive-graphs', 'inner-curiosity.json')), false)
  assert.equal(fs.existsSync(path.join(root, 'etc', 'cognitive-graphs', 'curiosity-researcher.json')), false)
  const agentSource = fs.readFileSync(path.join(root, 'brain', 'agents', 'inner-curiosity', 'core.ts'), 'utf8')
  assert.doesNotMatch(agentSource, /\bcallLLM(?:Text)?\b/)
})
