import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { ModelRegistry } from '../../models/model-resolver.js'

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-reflection-workflow-'))
process.env.METAHUMAN_ROOT = tempRoot

const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../../system/audit.js')
setAuditEnabled(false)
const { getProfilePaths } = await import('../../storage/path-builder.js')
const { invalidateModelCache, migrateModelRegistry } = await import('../../models/model-resolver.js')
const { ReflectionPromptNode } = await import('./reflection-prompt.node.js')
const { ModelRouterNode } = await import('../llm/model-router.node.js')
const {
  extractReflectionMemoryText,
  selectReflectionMemories,
} = await import('../memory/reflection-memory-sampler.node.js')

after(() => {
  eventBus.disconnect()
  fs.rmSync(tempRoot, { recursive: true, force: true })
})

function writeProfileModels(username: string, registry: ModelRegistry): void {
  const etcDir = getProfilePaths(username).etc
  fs.mkdirSync(etcDir, { recursive: true })
  fs.writeFileSync(
    path.join(etcDir, 'models.json'),
    JSON.stringify(migrateModelRegistry(registry).registry, null, 2),
  )
  invalidateModelCache()
}

const graphPath = fileURLToPath(new URL('../../../../../etc/cognitive-graphs/reflector-mode.json', import.meta.url))
const agentPath = fileURLToPath(new URL('../../../../../brain/agents/reflector/core.ts', import.meta.url))

test('Reflector graph owns persona, memory, prompt, generation, and persistence', () => {
  const graph = JSON.parse(fs.readFileSync(graphPath, 'utf8'))
  const nodeTypes = graph.nodes.map((node: any) => node.data.nodeType)
  const node = (nodeType: string, predicate: (candidate: any) => boolean = () => true) => {
    const matches = graph.nodes.filter(
      (candidate: any) => candidate.data.nodeType === nodeType && predicate(candidate),
    )
    assert.equal(matches.length, 1, `expected exactly one matching ${nodeType} node`)
    return matches[0]
  }
  const edge = (targetId: string, targetHandle: string) => graph.edges.find(
    (candidate: any) => candidate.target === targetId && candidate.targetHandle === targetHandle,
  )

  for (const required of [
    'persona_loader',
    'reflection_memory_sampler',
    'reflection_prompt',
    'model_router',
    'thinking_stripper',
    'inner_dialogue_buffer',
    'inner_dialogue_saver',
    'tts',
    'agent_trigger',
  ]) {
    assert.ok(nodeTypes.includes(required), `missing ${required}`)
  }

  const personaLoader = node('persona_loader')
  const memorySampler = node('reflection_memory_sampler')
  const prompt = node('reflection_prompt')
  const model = node('model_router')
  const reflectionBuffer = node(
    'inner_dialogue_buffer',
    candidate => candidate.data.properties?.role === 'reflection',
  )
  const reflectionSaver = node(
    'inner_dialogue_saver',
    candidate => candidate.data.properties?.roles?.includes('reflection'),
  )
  const tts = node('tts')

  assert.equal(personaLoader.data.properties?.formatContext, true)
  assert.equal(graph.nodes.some((candidate: any) => candidate.data.nodeType === 'persona_formatter'), false)
  assert.equal(graph.nodes.some((candidate: any) => candidate.data.properties?.role === 'reasoning'), false)
  assert.equal(graph.nodes.some((candidate: any) => candidate.data.properties?.roles?.includes('reasoning')), false)
  assert.equal(graph.nodes.some((candidate: any) => candidate.data.nodeType === 'audit_logger'), false)
  assert.equal(edge(prompt.id, 'personaContext')?.source, personaLoader.id)
  assert.equal(edge(prompt.id, 'personaContext')?.sourceHandle, 'formatted')
  assert.equal(edge(prompt.id, 'activeFacet')?.source, personaLoader.id)
  assert.equal(edge(prompt.id, 'memories')?.source, memorySampler.id)
  assert.equal(edge(model.id, 'messages')?.source, prompt.id)
  assert.equal(edge(model.id, 'messages')?.sourceHandle, 'messages')
  assert.equal(memorySampler.data.properties.contentMode, 'configured')
  assert.equal(memorySampler.data.properties.maxCandidateFiles, 2000)
  assert.equal(memorySampler.data.properties.maxFileSizeBytes, 2097152)
  assert.equal(edge(reflectionSaver.id, 'entries')?.source, reflectionBuffer.id)
  assert.equal(edge(reflectionSaver.id, 'gate'), undefined)
  assert.equal(edge(reflectionBuffer.id, 'text')?.source, node('thinking_stripper').id)
  assert.equal(edge(tts.id, 'innerDialogue')?.source, reflectionSaver.id)

  const agentSource = fs.readFileSync(agentPath, 'utf8')
  assert.match(agentSource, /runGraph/)
  assert.doesNotMatch(agentSource, /getAssociativeMemoryChain|reflectionSystemPrompt|reflectionPrompt|executeTrainOfThought/)
  assert.doesNotMatch(agentSource, /graphResult\.nodes\.get\(['"]/)
  assert.doesNotMatch(agentSource, /singleUser|generateUserReflection|runCycle/)
})

test('reflection prompt applies persona while preserving separate historical evidence', async () => {
  const outputs = await ReflectionPromptNode.execute({
    personaContext: '## Identity\n- Name: Avery\n\n## Core Values\n- Accuracy: prefer verified claims',
    activeFacet: 'thinker',
    memories: [
      { id: 'one', timestamp: '2026-08-20T12:00:00.000Z', type: 'conversation', text: 'User planned a garden.' },
      { id: 'two', timestamp: '2026-08-21T12:00:00.000Z', type: 'observation', text: 'Rain delayed the outdoor work.' },
    ],
  }, {}, {})

  assert.equal(outputs.ready, true)
  assert.equal(outputs.personaApplied, true)
  assert.equal(outputs.memoryCount, 2)
  assert.match(outputs.systemPrompt, /Name: Avery/)
  assert.match(outputs.systemPrompt, /Active Persona Facet[\s\S]*thinker/)
  assert.match(outputs.systemPrompt, /Persona is not evidence that an event happened/)
  assert.match(outputs.systemPrompt, /Do not merge their actors, pronouns, scenes, or timelines/)
  assert.match(outputs.userPrompt, /\[Memory 1\][\s\S]*User planned a garden/)
  assert.match(outputs.userPrompt, /\[Memory 2\][\s\S]*Rain delayed the outdoor work/)
})

test('reflection prompt fails closed without persona or multiple memories', async () => {
  const noPersona = await ReflectionPromptNode.execute({
    personaContext: '',
    memories: [{ text: 'One memory' }, { text: 'Another memory' }],
  }, {}, {})
  assert.equal(noPersona.ready, false)
  assert.equal(noPersona.userPrompt, '')
  assert.match(noPersona.error, /persona/i)

  const oneMemory = await ReflectionPromptNode.execute({
    personaContext: '## Identity\n- Name: Avery',
    memories: [{ text: 'Only one memory' }],
  }, {}, {})
  assert.equal(oneMemory.ready, false)
  assert.equal(oneMemory.systemPrompt, '')
  assert.match(oneMemory.error, /At least 2 historical memories/)
})

test('reflection memory extraction excludes generated inner content and separates conversation roles', () => {
  assert.equal(extractReflectionMemoryText({ type: 'dream', content: 'Invented scene' }, 'all'), null)
  assert.equal(extractReflectionMemoryText({ type: 'reflection', content: 'Prior reflection' }, 'agent'), null)

  const conversation = {
    type: 'conversation',
    content: 'User: Please remember the red notebook.\n\nAssistant: I will remember it.',
  }
  assert.equal(extractReflectionMemoryText(conversation, 'user'), 'Please remember the red notebook.')
  assert.equal(extractReflectionMemoryText(conversation, 'agent'), 'I will remember it.')
  assert.equal(extractReflectionMemoryText({
    type: 'conversation',
    content: 'Please remember the blue notebook.',
    metadata: { role: 'user' },
  }, 'user'), 'Please remember the blue notebook.')
  assert.equal(extractReflectionMemoryText({
    type: 'conversation',
    content: 'I will remember the blue notebook.',
    metadata: { role: 'assistant' },
  }, 'agent'), 'I will remember the blue notebook.')
  assert.equal(extractReflectionMemoryText({
    type: 'conversation',
    content: 'Please remember the blue notebook.',
    metadata: { role: 'user' },
  }, 'agent'), null)
})

test('reflection memory sampling returns multiple distinct historical excerpts', () => {
  const timestamp = new Date().toISOString()
  const selected = selectReflectionMemories([
    { id: 'one', timestamp, type: 'conversation', text: 'Garden planning', file: '/one', keywords: ['garden'] },
    { id: 'two', timestamp, type: 'observation', text: 'Rain arrived', file: '/two', keywords: ['rain'] },
    { id: 'three', timestamp, type: 'conversation', text: 'Garden work resumed', file: '/three', keywords: ['garden'] },
  ], 3, 14, 1.5, () => 0)

  assert.equal(selected.length, 3)
  assert.equal(new Set(selected.map(memory => memory.id)).size, 3)
})

test('reflector model skips generation when reflection prompt fails closed without persona', async () => {
  const promptOutput = await ReflectionPromptNode.execute({
    personaContext: '',
    memories: [{ text: 'One memory' }, { text: 'Another memory' }],
  }, {}, {})
  assert.deepEqual(promptOutput.messages, [])
  const outputs = await ModelRouterNode.execute({ messages: promptOutput.messages }, { userId: 'avery' }, {})
  assert.equal(outputs.response, '')
  assert.equal(outputs.skipped, true)
})

test('reflection prompt stays ready in Stage 3/4 when graduated Persona LoRA disables prompt injection', async () => {
  const username = 'stage3-reflector-user'
  const adapterPath = path.join(
    getProfilePaths(username).out,
    'adapters',
    '2026-12-08',
    '2026-12-08T01-00-00-000Z',
    'adapter',
    'adapter.gguf',
  )
  const memories = [
    { id: 'm1', timestamp: '2026-12-08T10:00:00.000Z', type: 'conversation', text: 'Owner talked about testing the workshop lamp.' },
    { id: 'm2', timestamp: '2026-12-08T11:00:00.000Z', type: 'observation', text: 'The lamp flickered briefly on startup.' },
  ]

  writeProfileModels(username, {
    version: '1.0.0',
    description: 'Stage 3 graduated persona LoRA',
    globalSettings: { includePersonaSummary: false },
    defaults: { persona: 'llama-cpp-lora.persona-v1' },
    models: {
      'llama-cpp-lora.persona-v1': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        baseModel: 'unsloth/Qwen3.5-9B',
        adapters: [adapterPath],
        roles: ['persona', 'autonomy'],
        capabilities: ['text', 'image'],
        description: 'Graduated Persona LoRA',
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: adapterPath, scale: 1 }] },
        metadata: { trainingRunLabel: '2026-12-08T01-00-00-000Z' },
      },
    },
    cognitiveModeMappings: {
      environment: { persona: 'llama-cpp-lora.persona-v1' },
    },
  })

  const graduated = await ReflectionPromptNode.execute(
    { personaContext: '', activeFacet: 'default', memories },
    { username, cognitiveMode: 'agent' },
    {},
  )
  assert.equal(graduated.ready, true)
  assert.equal(graduated.personaApplied, true)
  assert.equal(graduated.memoryCount, 2)
  assert.equal(graduated.messages.length, 2)
  assert.doesNotMatch(graduated.systemPrompt, /## Active Persona Facet/)
  assert.doesNotMatch(graduated.systemPrompt, /\n{3,}/)
  assert.match(graduated.systemPrompt, /Persona controls voice, perspective, values/)
  assert.match(graduated.userPrompt, /\[Memory 1\][\s\S]*workshop lamp/)

  // Explicit inactive facet still fails closed even with a graduated Persona LoRA
  const inactiveFacet = await ReflectionPromptNode.execute(
    { personaContext: '', activeFacet: 'inactive', memories },
    { username, cognitiveMode: 'agent' },
    {},
  )
  assert.equal(inactiveFacet.ready, false)
  assert.equal(inactiveFacet.personaApplied, false)
  assert.match(inactiveFacet.error, /No active persona context/)

  // Prompt injection disabled without an active Persona LoRA still fails closed
  writeProfileModels(username, {
    version: '1.0.0',
    description: 'No persona LoRA active',
    globalSettings: { includePersonaSummary: false },
    defaults: { persona: 'llama-cpp.base' },
    models: {
      'llama-cpp.base': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        adapters: [],
        roles: ['persona'],
        capabilities: ['text'],
        description: 'Base model',
        options: {},
      },
    },
  })
  const noLora = await ReflectionPromptNode.execute(
    { personaContext: '', activeFacet: 'default', memories },
    { username, cognitiveMode: 'agent' },
    {},
  )
  assert.equal(noLora.ready, false)
  assert.equal(noLora.personaApplied, false)
  assert.match(noLora.error, /No active persona context/)
})
