import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { after, afterEach, test } from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-model-router-'))
process.env.METAHUMAN_ROOT = root

const { EMBODIED_NATIVE_TOOLS } = await import('../environment-interface/tool-loop.js')
const { setAuditEnabled } = await import('../system/audit.js')
setAuditEnabled(false)
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()

const { callLLM } = await import('./model-router.js')
const { clearLlamaCppCaches } = await import('../providers/llama-cpp.js')
const { invalidateModelCache } = await import('./model-resolver.js')
const { getProfilePaths } = await import('../storage/path-builder.js')
const { systemPaths } = await import('../storage/paths.js')

const seenCompletions: any[] = []
const loadedAdapters: Array<{ id: number; path: string; scale: number }> = []

const server = createServer((req, res) => {
  void (async () => {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('Content-Type', 'application/json')
    if (req.url?.startsWith('/lora-adapters')) {
      res.end(JSON.stringify(loadedAdapters))
      return
    }
    if (req.url === '/v1/chat/completions') {
      const parsed = JSON.parse(body)
      seenCompletions.push(parsed)
      res.end(JSON.stringify({
        model: parsed.model,
        choices: [{ message: { content: 'router-ok' }, finish_reason: 'stop' }],
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })().catch(error => {
    res.writeHead(500)
    res.end(String(error))
  })
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`

fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
fs.writeFileSync(path.join(root, 'etc', 'llm-backend.json'), JSON.stringify({
  activeBackend: 'llama-cpp',
  llamaCpp: { endpoint, model: 'qwen4-35b-a3b' },
}))

afterEach(() => {
  seenCompletions.length = 0
  loadedAdapters.length = 0
  clearLlamaCppCaches()
  invalidateModelCache()
})

after(async () => {
  clearLlamaCppCaches()
  eventBus.disconnect()
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(root, { recursive: true, force: true })
})

test('model-router preserves role-level options.idSlot (including 0) into llama-server id_slot and honors per-call overrides', async () => {
  const username = 'slot-owner'
  const etcDir = getProfilePaths(username).etc
  fs.mkdirSync(etcDir, { recursive: true })
  fs.writeFileSync(path.join(etcDir, 'models.json'), JSON.stringify({
    version: '1.0.0',
    description: 'Role idSlot fixture',
    defaults: {
      persona: 'slot-zero-persona',
      autonomy: 'slot-two-autonomy',
      lightweight: 'no-slot-lightweight',
    },
    models: {
      'slot-zero-persona': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        roles: ['persona'],
        adapters: [],
        capabilities: ['text'],
        options: { endpoint, idSlot: 0 },
      },
      'slot-two-autonomy': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        roles: ['autonomy'],
        adapters: [],
        capabilities: ['text'],
        options: { endpoint, idSlot: 2 },
      },
      'no-slot-lightweight': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        roles: ['lightweight'],
        adapters: [],
        capabilities: ['text'],
        options: { endpoint },
      },
    },
  }))

  await callLLM({ role: 'persona', userId: username, messages: [{ role: 'user', content: 'hello' }] })
  assert.equal(seenCompletions.at(-1).id_slot, 0, 'role-level idSlot: 0 must be preserved')

  await callLLM({
    role: 'autonomy',
    userId: username,
    messages: [{ role: 'user', content: 'autonomy tick' }],
    options: { idSlot: undefined, temperature: 0.4 },
  })
  assert.equal(seenCompletions.at(-1).id_slot, 2, 'explicit undefined call option must not erase role-level idSlot')

  await callLLM({
    role: 'autonomy',
    userId: username,
    messages: [{ role: 'user', content: 'override to slot 0' }],
    options: { idSlot: 0 },
  })
  assert.equal(seenCompletions.at(-1).id_slot, 0, 'call-level idSlot: 0 must override role-level idSlot: 2')

  await callLLM({ role: 'lightweight', userId: username, messages: [{ role: 'user', content: 'classify' }] })
  assert.equal(Object.hasOwn(seenCompletions.at(-1), 'id_slot'), false, 'unconfigured idSlot must remain omitted')
})

test('model-router scales tool-loop LoRA to 0 for non-embodied 2-tool subsets while keeping 6-tool embodied contract active', async () => {
  const username = 'tool-contract-router-owner'
  const toolLoopPath = path.join(root, 'out', 'environment-action-selector', 'tool-loop', 'adapter.F16.gguf')
  fs.mkdirSync(path.dirname(toolLoopPath), { recursive: true })
  fs.writeFileSync(toolLoopPath, 'TOOL_LOOP_FIXTURE')
  loadedAdapters.push({ id: 9, path: toolLoopPath, scale: 0 })

  const etcDir = getProfilePaths(username).etc
  fs.mkdirSync(etcDir, { recursive: true })
  fs.writeFileSync(path.join(etcDir, 'models.json'), JSON.stringify({
    version: '1.0.0',
    description: 'Toolset contract router fixture',
    defaults: { persona: 'tool-loop-specialist' },
    models: {
      'tool-loop-specialist': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        roles: ['persona'],
        adapters: [toolLoopPath],
        capabilities: ['text'],
        options: { endpoint, lora: [{ path: toolLoopPath, scale: 1 }] },
        metadata: { specialist: 'tool-loop', artifactPath: toolLoopPath },
      },
    },
  }))

  // Full 6 embodied tools => tool-loop specialist active at scale 1
  await callLLM({
    role: 'persona',
    userId: username,
    cognitiveMode: 'environment',
    messages: [{ role: 'user', content: 'Look around' }],
    options: { tools: [...EMBODIED_NATIVE_TOOLS] },
  })
  assert.deepEqual(seenCompletions.at(-1).lora, [{ id: 9, scale: 1 }])

  // 2-tool desktop subset => tool-loop specialist scaled to 0
  const desktopSubset = EMBODIED_NATIVE_TOOLS.filter(t =>
    t.function.name === 'delegate_operator' || t.function.name === 'complete_or_park_objective')
  assert.equal(desktopSubset.length, 2)
  await callLLM({
    role: 'persona',
    userId: username,
    cognitiveMode: 'environment',
    messages: [{ role: 'user', content: 'Search my notes' }],
    options: { tools: desktopSubset },
  })
  assert.deepEqual(seenCompletions.at(-1).lora, [{ id: 9, scale: 0 }])

  // 0 tools => tool-loop specialist scaled to 0
  await callLLM({
    role: 'persona',
    userId: username,
    cognitiveMode: 'environment',
    messages: [{ role: 'user', content: 'Just chat' }],
  })
  assert.deepEqual(seenCompletions.at(-1).lora, [{ id: 9, scale: 0 }])
})

test('model-router records actual wire-bound LoRA adapters and scales (including zero-scale suppression) in llm_call audit logs', async () => {
  const username = 'wire-lora-audit-owner'
  const personaPath = path.join(root, 'fixtures', 'persona-lora', 'persona-v1.F16.gguf')
  const toolLoopPath = path.join(root, 'out', 'environment-action-selector', 'tool-loop-audit', 'adapter.F16.gguf')
  fs.mkdirSync(path.dirname(personaPath), { recursive: true })
  fs.mkdirSync(path.dirname(toolLoopPath), { recursive: true })
  fs.writeFileSync(personaPath, 'PERSONA_FIXTURE')
  fs.writeFileSync(toolLoopPath, 'TOOL_LOOP_FIXTURE')

  loadedAdapters.push(
    { id: 3, path: personaPath, scale: 0 },
    { id: 9, path: toolLoopPath, scale: 0 },
  )

  const etcDir = getProfilePaths(username).etc
  fs.mkdirSync(etcDir, { recursive: true })
  fs.writeFileSync(path.join(etcDir, 'models.json'), JSON.stringify({
    version: '1.0.0',
    description: 'Wire LoRA audit fixture',
    globalSettings: { includePersonaSummary: false },
    defaults: {
      persona: 'persona-lora',
      autonomy: 'persona-lora',
      lightweight: 'base-unadapted',
    },
    models: {
      'base-unadapted': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        description: 'Base Qwen4-35B-A3B',
        roles: ['persona', 'autonomy', 'lightweight'],
        adapters: [],
        capabilities: ['text'],
        options: { endpoint },
      },
      'persona-lora': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        description: 'Persona LoRA',
        roles: ['persona', 'autonomy'],
        adapters: [personaPath],
        capabilities: ['text'],
        options: { endpoint, lora: [{ path: personaPath, scale: 1 }] },
        metadata: {
          source: 'personalization-training',
          personaLoraPath: personaPath,
        },
      },
      'tool-loop-coloaded': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        description: 'Co-loaded Persona + Tool-loop specialist',
        roles: ['persona', 'autonomy'],
        adapters: [personaPath, toolLoopPath],
        capabilities: ['text'],
        options: {
          endpoint,
          lora: [
            { path: personaPath, scale: 1 },
            { path: toolLoopPath, scale: 1 },
          ],
        },
        metadata: {
          specialist: 'tool-loop',
          artifactPath: toolLoopPath,
          personaLoraPath: personaPath,
        },
      },
    },
    cognitiveModeMappings: {
      environment: { persona: 'tool-loop-coloaded', autonomy: 'persona-lora' },
    },
  }))

  const auditDir = systemPaths.logs ? path.join(systemPaths.logs, 'audit') : path.join(root, 'logs', 'audit')
  fs.rmSync(auditDir, { recursive: true, force: true })
  setAuditEnabled(true)
  try {
    await callLLM({
      role: 'persona',
      userId: username,
      cognitiveMode: 'environment',
      messages: [{ role: 'user', content: 'Inspect the workbench' }],
      options: { tools: [...EMBODIED_NATIVE_TOOLS] },
    })
    await callLLM({
      role: 'persona',
      userId: username,
      cognitiveMode: 'environment',
      messages: [{ role: 'user', content: 'Reflect quietly without tools' }],
    })
    await callLLM({
      role: 'lightweight',
      userId: username,
      messages: [{ role: 'user', content: 'Classify greeting' }],
    })
  } finally {
    setAuditEnabled(false)
  }

  const auditFiles = fs.readdirSync(auditDir).filter(file => file.endsWith('.ndjson'))
  assert.ok(auditFiles.length > 0, 'expected audit ndjson file')
  const entries = auditFiles
    .flatMap(file => fs.readFileSync(path.join(auditDir, file), 'utf8').trim().split('\n'))
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .filter(entry => entry.event === 'llm_call')

  assert.equal(entries.length, 3)
  assert.deepEqual(entries[0].details.wireLora, [
    { id: 3, path: personaPath, scale: 1 },
    { id: 9, path: toolLoopPath, scale: 1 },
  ])
  assert.deepEqual(entries[1].details.wireLora, [
    { id: 3, path: personaPath, scale: 1 },
    { id: 9, path: toolLoopPath, scale: 0 },
  ])
  assert.deepEqual(entries[2].details.wireLora, [])
})
