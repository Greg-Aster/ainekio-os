import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { ROOT } from '../../storage/path-builder.js'
import { buildDreamerMessages, DreamerDreamGeneratorNode } from './dreamer-dream-generator.node.js'
import { normalizeDreamContinuations } from './dreamer-dream-saver.node.js'
import {
  DreamerContinuationGeneratorNode,
  resolveContinuationLimit,
  resolveContinuationRoll,
} from './dreamer-continuation-generator.node.js'

test('dream generation explicitly consumes formatted persona context', () => {
  const messages = buildDreamerMessages(
    'Generate a surreal dream.',
    'Use these memories.',
    'Identity: A curious robot companion.',
  )
  assert.equal(messages.length, 2)
  assert.equal(typeof messages[0].content, 'string')
  if (typeof messages[0].content !== 'string') throw new Error('Dreamer system prompt must be text')
  assert.match(messages[0].content, /Identity: A curious robot companion/)
  assert.match(messages[0].content, /Generate a surreal dream/)
})

test('continuation limits honor both editable properties and canonical sleep config', () => {
  assert.equal(resolveContinuationLimit(4, 3), 2)
  assert.equal(resolveContinuationLimit(1, 3), 1)
  assert.equal(resolveContinuationLimit(4, 1), 0)
  assert.equal(resolveContinuationLimit(undefined, undefined), 4)
  assert.throws(() => resolveContinuationLimit('4', 3), /maxContinuations/)
})

test('continuation probability is stable for one coordinator execution', () => {
  const first = resolveContinuationRoll('dreamer:test-profile:task-1', 1)
  const replay = resolveContinuationRoll('dreamer:test-profile:task-1', 1)
  const next = resolveContinuationRoll('dreamer:test-profile:task-1', 2)
  assert.equal(first, replay)
  assert.notEqual(first, next)
  assert.equal(first >= 0 && first < 1, true)
  assert.equal(next >= 0 && next < 1, true)
  assert.equal(resolveContinuationRoll(undefined, 1, () => 0.25), 0.25)
})

test('Dreamer generators reject malformed editable numeric properties before model work', async () => {
  await assert.rejects(
    () => DreamerDreamGeneratorNode.execute!({ memories: [] }, {}, { temperature: Number.NaN }),
    /temperature must be between 0 and 2/,
  )
  await assert.rejects(
    () => DreamerContinuationGeneratorNode.execute!({ previousDream: '' }, {}, { continuationChance: Number.NaN }),
    /continuationChance must be between 0 and 1/,
  )
  await assert.rejects(
    () => DreamerContinuationGeneratorNode.execute!({ previousDream: '' }, {}, { maxTokens: 0 }),
    /maxTokens must be an integer between 1 and 32768/,
  )
})

test('continuation persistence input is normalized without losing reasoning order', () => {
  assert.deepEqual(normalizeDreamContinuations([
    { dream: ' First continuation ', thinking: ' First reasoning ', index: 1 },
    'Second continuation',
    { dream: '' },
  ]), [
    { dream: 'First continuation', thinking: 'First reasoning', index: 1 },
    { dream: 'Second continuation', index: 2 },
  ])
})

test('Dreamer graph has one persistence path and no persona-learning branch', () => {
  const graph = JSON.parse(fs.readFileSync(
    path.join(ROOT, 'etc', 'cognitive-graphs', 'dreamer-mode.json'),
    'utf8',
  ))
  const nodeTypeById = new Map<string, string>(
    graph.nodes.map((node: any) => [node.id, node.data.nodeType]),
  )
  const nodesOfType = (nodeType: string) => graph.nodes.filter((node: any) => node.data.nodeType === nodeType)
  const edgeTo = (targetType: string, targetHandle: string) => graph.edges.find(
    (edge: any) => nodeTypeById.get(edge.target) === targetType && edge.targetHandle === targetHandle,
  )
  const sourceType = (edge: any) => nodeTypeById.get(edge?.source)

  assert.equal(nodesOfType('dreamer_dream_saver').length, 1)
  assert.equal(nodesOfType('inner_dialogue_buffer').length, 1)
  assert.equal(nodesOfType('dreamer_learnings_extractor').length, 0)
  assert.equal(nodesOfType('dreamer_learnings_writer').length, 0)
  assert.equal(nodesOfType('audit_logger').length, 0)
  assert.equal(sourceType(edgeTo('dreamer_dream_generator', 'personaPrompt')), 'persona_formatter')
  assert.equal(sourceType(edgeTo('dreamer_dream_saver', 'continuationsData')), 'dreamer_continuation_generator')
  assert.equal(sourceType(edgeTo('inner_dialogue_buffer', 'entries')), 'dreamer_dream_saver')
  assert.equal(sourceType(edgeTo('tts', 'innerDialogue')), 'inner_dialogue_buffer')

  const continuationSource = fs.readFileSync(
    path.join(ROOT, 'packages/core/src/nodes/dreamer/dreamer-continuation-generator.node.ts'),
    'utf8',
  )
  assert.doesNotMatch(continuationSource, /captureEvent|submitInnerDream|submitInnerReasoning/)
})

test('DreamerDreamGeneratorNode forwards cognitiveMode, projects taskBrief cleanly, strips <think>, and blocks HTML refusals', async t => {
  const http = await import('node:http')
  const os = await import('node:os')
  const { registerProfileStorageConfigGetter } = await import('../../storage/path-builder.js')
  const { invalidateModelCache } = await import('../../models/model-resolver.js')

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dreamer-cogmode-'))
  const username = `dreamer-cogmode-${process.pid}`
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => (candidate === username ? { path: root, type: 'internal' } : undefined))

  const seenBodies: any[] = []
  let nextReply = '<think>Weaving workbench memories</think>\nLantern light ripples across brass gears floating gently above the workshop rug.'
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (body) seenBodies.push(JSON.parse(body))
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({
      model: 'qwen4-35b-a3b',
      choices: [{ message: { content: nextReply }, finish_reason: 'stop' }],
    }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => { server.closeAllConnections(); server.close() })
  const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`

  const etcDir = path.join(root, 'etc')
  fs.mkdirSync(etcDir, { recursive: true })
  fs.writeFileSync(path.join(etcDir, 'models.json'), JSON.stringify({
    version: '1.0.0',
    description: 'Agent-mode mapping fixture',
    globalSettings: { includePersonaSummary: false },
    defaults: { persona: 'wrong-default' },
    models: {
      'wrong-default': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        description: 'Unreachable default endpoint',
        roles: ['persona'],
        adapters: [],
        capabilities: ['text'],
        options: { endpoint: 'http://127.0.0.1:1' },
      },
      'agent-persona': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        description: 'Agent mode persona',
        roles: ['persona'],
        adapters: [],
        capabilities: ['text'],
        options: { endpoint },
      },
    },
    cognitiveModeMappings: {
      agent: { persona: 'agent-persona' },
    },
  }))
  invalidateModelCache()

  const memories = [
    { id: 'm1', content: 'Calibrated servo linkage' },
    { id: 'm2', content: 'Afternoon sun across the rug' },
    { id: 'm3', content: 'Greg humming by the desk' },
  ]
  const rawTaskBrief = JSON.stringify({
    instruction: 'Drift through a daydream.',
    reason: 'SubconsciousCore escalate_daydream (conf=0.77, EVC=0.69)',
    subconsciousSituation: {
      environmentContext: { environmentSummary: 'Quiet afternoon workshop' },
      affect: { curiosityDrive: 0.71, restlessness: 0.42 },
    },
  })

  const out = await DreamerDreamGeneratorNode.execute!(
    { memories, personaPrompt: 'Bootstrap persona should be suppressed in Stage 3', taskBrief: rawTaskBrief },
    { username, userId: username, cognitiveMode: 'agent', mode: 'daydream' },
    {},
  )
  assert.equal(out.daydream, 'Lantern light ripples across brass gears floating gently above the workshop rug.')
  assert.equal(out.thinking, 'Weaving workbench memories')
  assert.equal(seenBodies.length, 1)
  assert.doesNotMatch(seenBodies[0].messages[0].content, /Bootstrap persona should be suppressed/)
  assert.match(seenBodies[0].messages[1].content, /Quiet afternoon workshop/)
  assert.doesNotMatch(seenBodies[0].messages[1].content, /"instruction"|EVC=|conf=/)

  nextReply = '<div class="privacy-boundary">Automated prompt rejected.</div>'
  await assert.rejects(
    () => DreamerDreamGeneratorNode.execute!(
      { memories, taskBrief: rawTaskBrief },
      { username, userId: username, cognitiveMode: 'agent', mode: 'daydream' },
      {},
    ),
    /rejected by hygiene gate/,
  )
})
