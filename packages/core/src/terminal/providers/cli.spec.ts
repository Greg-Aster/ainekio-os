import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mh-big-brother-cli-'))
process.env.METAHUMAN_ROOT = root
await fs.mkdir(path.join(root, 'etc'))
await fs.writeFile(path.join(root, 'etc', 'tool-executor.json'), JSON.stringify({ backends: {
  codex: {
    enabled: true,
    command: 'codex',
    args: ['exec', '--model=old-model', '-c', 'model_reasoning_effort="low"'],
    reasoningEffort: 'low',
    minReasoningEffortByModel: { 'gpt-6.1-sol': 'low', 'fixture-min-effort': 'medium' },
  },
} }))
const {
  buildBigBrotherCLIInvocation,
  buildSanitizedChildEnv,
  isTerminalBigBrotherProviderInstalled,
  parseBigBrotherTerminalEvent,
  prepareIsolatedGeminiHome,
} = await import('./cli.js')
const { loadToolExecutorConfig } = await import('../../tool-executor-config.js')
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()
test.after(() => fs.rm(root, { recursive: true, force: true }))

const claude = parseBigBrotherTerminalEvent('claude-code', JSON.stringify({
  type: 'assistant',
  message: {
    content: [
      { type: 'thinking', thinking: 'Inspect the owner path' },
      { type: 'tool_use', name: 'Read', input: { file_path: 'owner.ts' } },
      { type: 'text', text: 'The owner path is healthy.' },
    ],
  },
}))
assert.equal(claude.finalText, 'The owner path is healthy.')
assert.equal(claude.reasoningSteps[0]?.type, 'thought')
assert.equal(claude.reasoningSteps[1]?.toolName, 'Read')

const codex = parseBigBrotherTerminalEvent('codex', JSON.stringify({
  type: 'item.completed',
  item: { type: 'agent_message', text: 'Codex completed the task.' },
}))
assert.equal(codex.finalText, 'Codex completed the task.')
assert.deepEqual(codex.displayLines, ['Codex completed the task.'])

const legacyCodexEvent = parseBigBrotherTerminalEvent('codex', JSON.stringify({
  msg: { type: 'agent_reasoning', text: 'Check the shared session.' },
}))
assert.equal(legacyCodexEvent.reasoningSteps[0]?.content, 'Check the shared session.')

const codexInvocation = buildBigBrotherCLIInvocation('codex', 'Describe the attached image.', {
  images: [{ mimeType: 'image/jpeg', base64: '/9j/2Q==' }],
})
try {
  assert.ok(codexInvocation.args.includes('model_reasoning_effort="low"'))
  assert.equal(codexInvocation.args.some(arg => arg.startsWith('service_tier=')), false)
  const imageArgIndex = codexInvocation.args.indexOf('--image')
  assert.equal(imageArgIndex, codexInvocation.args.length - 2)
  const imagePath = codexInvocation.args[imageArgIndex + 1]
  assert.deepEqual(await fs.readFile(imagePath), Buffer.from('/9j/2Q==', 'base64'))
} finally {
  await fs.rm(codexInvocation.tempDir, { recursive: true, force: true })
}

test('Codex uses the selected profile model and reasoning ahead of stale CLI arguments', async () => {
  const { saveUserConfig } = await import('../../config.js')
  saveUserConfig('operator.json', { bigBrotherMode: {
    provider: 'codex', model: 'gpt-6-luna', reasoningEffort: 'medium',
  } }, 'fixture')
  const invocation = buildBigBrotherCLIInvocation('codex', 'Hello', { username: 'fixture' })
  try {
    assert.equal(invocation.args[invocation.args.indexOf('--model') + 1], 'gpt-6-luna')
    assert.equal(invocation.args.some(arg => arg.includes('old-model')), false)
    assert.ok(invocation.args.includes('model_reasoning_effort="medium"'))
    assert.equal(invocation.args.includes('model_reasoning_effort="low"'), false)
  } finally { await fs.rm(invocation.tempDir, { recursive: true, force: true }) }
  saveUserConfig('operator.json', { bigBrotherMode: { provider: 'claude-code', model: 'sonnet' } }, 'fixture')
  const other = buildBigBrotherCLIInvocation('codex', 'Hello', { username: 'fixture' })
  try { assert.equal(other.args.includes('sonnet'), false) }
  finally { await fs.rm(other.tempDir, { recursive: true, force: true }) }
})

test('diagnostic invocation selects full access, high reasoning and the exact resume thread', async () => {
  const invocation = buildBigBrotherCLIInvocation('codex', 'fixture', {
    diagnostic: { model: 'fixture-choice', reasoning: true, threadId: 'fixture-thread' },
  })
  try {
    assert.equal(invocation.args[invocation.args.indexOf('--model') + 1], 'fixture-choice')
    assert.ok(invocation.args.includes('model_reasoning_effort="high"'))
    assert.ok(invocation.args.includes('--dangerously-bypass-approvals-and-sandbox'))
    assert.deepEqual(invocation.args.slice(invocation.args.indexOf('resume'), invocation.args.indexOf('resume') + 3), ['resume', 'fixture-thread', '-'])
    assert.equal(invocation.args.includes('--last'), false)
    assert.equal(invocation.args.includes('--color'), false)
    assert.equal(invocation.timeout, 0)
    assert.equal(parseBigBrotherTerminalEvent('codex', JSON.stringify({ type: 'thread.started', thread_id: 'fixture-thread' })).threadId, 'fixture-thread')
  } finally { await fs.rm(invocation.tempDir, { recursive: true, force: true }) }
})

test('read-only review overrides configured permission bypasses without changing ordinary diagnostics', async () => {
  const configPath = path.join(root, 'etc', 'tool-executor.json')
  const original = await fs.readFile(configPath, 'utf8')
  const config = JSON.parse(original)
  config.backends.codex.dangerouslySkipPermissions = true
  config.backends.codex.args.push('--dangerously-bypass-approvals-and-sandbox', '--approve-for-me', '--sandbox=workspace-write', '-c', 'sandbox_mode="danger-full-access"')
  await fs.writeFile(configPath, JSON.stringify(config))
  try {
    const invocation = buildBigBrotherCLIInvocation('codex', 'diagnose only', { diagnostic: { reasoning: true, access: 'read-only' } })
    try {
      assert.equal(invocation.args.includes('--dangerously-bypass-approvals-and-sandbox'), false)
      assert.equal(invocation.args.includes('--approve-for-me'), false)
      assert.equal(invocation.args.includes('--sandbox=workspace-write'), false)
      assert.equal(invocation.args[invocation.args.indexOf('--sandbox') + 1], 'read-only')
      assert.deepEqual(invocation.args.filter(arg => arg.startsWith('sandbox_mode=')), ['sandbox_mode="read-only"'])
      assert.equal(invocation.args.includes('approval_policy="never"'), true)
      assert.equal(invocation.timeout, 0)
    } finally { await fs.rm(invocation.tempDir, { recursive: true, force: true }) }
  } finally { await fs.writeFile(configPath, original) }
})

test('ordinary per-call reasoning requests high or none; absent retains configured effort', async () => {
  const { saveUserConfig } = await import('../../config.js')
  saveUserConfig('operator.json', { bigBrotherMode: {
    provider: 'codex', model: 'gpt-6-luna', reasoningEffort: 'medium',
  } }, 'reasoning-fixture')
  for (const enableThinking of [true, false, undefined]) {
    const invocation = buildBigBrotherCLIInvocation('codex', 'Hello', { username: 'reasoning-fixture', enableThinking })
    try {
      const overrides = invocation.args.filter(arg => arg.startsWith('model_reasoning_effort='))
      assert.deepEqual(overrides, [`model_reasoning_effort="${enableThinking === true ? 'high' : enableThinking === false ? 'none' : 'medium'}"`])
    } finally { await fs.rm(invocation.tempDir, { recursive: true, force: true }) }
  }
})

test('native model transport keeps the selected model and leaves diagnostic context settings untouched', async () => {
  const { saveUserConfig } = await import('../../config.js')
  saveUserConfig('operator.json', { bigBrotherMode: { provider: 'codex', model: 'selected-model', reasoningEffort: 'medium' } }, 'native-choice')
  const native = buildBigBrotherCLIInvocation('codex', '', { username: 'native-choice', enableThinking: false,
    modelRequest: { messages: [{ role: 'system', content: 'Supplied instruction' }, { role: 'user', content: 'Supplied input' }] } })
  const diagnostic = buildBigBrotherCLIInvocation('codex', 'Existing diagnostic request', {
    username: 'native-choice', diagnostic: { reasoning: false }, enableThinking: false,
  })
  try {
    assert.equal(native.appServer?.model, 'selected-model')
    assert.equal(native.appServer?.reasoning, 'none')
    assert.equal(native.args[0], 'app-server')
    assert.equal(native.args.includes('--json'), false)
    assert.equal(native.args.includes('--color'), false)
    assert.equal(native.timeout, 0, 'Model execution has no imposed elapsed-time cutoff')
    assert.equal(diagnostic.args[0], 'exec')
    assert.equal(diagnostic.appServer, undefined)
    assert.equal(diagnostic.stdin, 'Existing diagnostic request')
    assert.ok(diagnostic.args.includes('model_reasoning_effort="medium"'))
    assert.equal(diagnostic.args.some(arg => /project_doc_max_bytes|memories\.|skills\.|developer_instructions/.test(arg)), false)
  } finally {
    await fs.rm(native.tempDir, { recursive: true, force: true })
    await fs.rm(diagnostic.tempDir, { recursive: true, force: true })
  }
})

test('native model context capacity overrides only when the graph supplies its configured value', async () => {
  const configPath = path.join(root, 'etc', 'tool-executor.json')
  const original = await fs.readFile(configPath, 'utf8')
  const config = JSON.parse(original)
  config.backends.codex.args.push('-c', 'model_context_window=64000')
  await fs.writeFile(configPath, JSON.stringify(config))
  try {
    for (const contextWindow of [undefined, 872000]) {
      const invocation = buildBigBrotherCLIInvocation('codex', '', {
        modelRequest: { messages: [{ role: 'user', content: 'Supplied input' }],
          ...(contextWindow !== undefined ? { contextWindow } : {}) },
      })
      try {
        assert.deepEqual(invocation.args.filter(argument => argument.startsWith('model_context_window=')),
          [`model_context_window=${contextWindow ?? 64000}`])
      } finally { await fs.rm(invocation.tempDir, { recursive: true, force: true }) }
    }
  } finally { await fs.writeFile(configPath, original) }
})

test('planning model tool access is scoped to read-only without changing other native calls', async () => {
  const invocation = buildBigBrotherCLIInvocation('codex', '', { toolAccess: 'read-only', modelRequest: {
    messages: [{ role: 'system', content: 'Approved planning instructions' }, { role: 'user', content: 'Issue evidence' }],
  } })
  try {
    assert.equal(invocation.args[0], 'app-server')
    assert.deepEqual(invocation.args.filter(arg => arg.startsWith('sandbox_mode=')), ['sandbox_mode="read-only"'])
    assert.ok(invocation.args.includes('approval_policy="never"'))
  } finally { await fs.rm(invocation.tempDir, { recursive: true, force: true }) }
})

test('gemini invocation builds stream-json agy flags, low effort, and parses NDJSON events', async () => {
  const invocation = buildBigBrotherCLIInvocation('gemini', 'Hello Gemini', {
    model: 'gemini-4-hydrogen-low',
    reasoningEffort: 'none',
  })
  try {
    assert.equal(invocation.command, 'agy')
    assert.ok(invocation.args.includes('--input-format'))
    assert.ok(invocation.args.includes('--output-format'))
    assert.ok(invocation.args.includes('--disable-slash-commands'))
    assert.deepEqual(invocation.args.slice(invocation.args.indexOf('--model'), invocation.args.indexOf('--model') + 2), [
      '--model', 'gemini-4-hydrogen-low',
    ])
    assert.deepEqual(invocation.args.slice(invocation.args.indexOf('--effort'), invocation.args.indexOf('--effort') + 2), [
      '--effort', 'low',
    ])
    assert.equal(invocation.args.at(-1), '--print=')
    assert.equal(invocation.cwd, invocation.tempDir)
    assert.deepEqual(JSON.parse(invocation.stdin.trim()), {
      event: 'user',
      message: { content: 'Hello Gemini' },
    })

    const init = parseBigBrotherTerminalEvent('gemini', JSON.stringify({
      event: 'init',
      conversation_id: 'conv-123',
      init: { model: 'gemini-4-hydrogen-low' },
    }))
    assert.equal(init.threadId, 'conv-123')
    assert.match(init.displayLines[0], /\[Gemini\] Session conv-123/)

    const delta = parseBigBrotherTerminalEvent('gemini', JSON.stringify({
      event: 'step_update',
      step_update: { step_type: 'agent_response', text_delta: 'Fast reply', thinking_delta: '' },
    }))
    assert.deepEqual(delta.displayLines, ['Fast reply'])

    const result = parseBigBrotherTerminalEvent('gemini', JSON.stringify({
      event: 'result',
      result: { conversation_id: 'conv-123', status: 'SUCCESS', response: 'Fast reply' },
    }))
    assert.equal(result.finalText, 'Fast reply')
    assert.equal(result.threadId, 'conv-123')
  } finally {
    await fs.rm(invocation.tempDir, { recursive: true, force: true })
  }
})

test('gpt-6.1-sol coerces none reasoning effort to low while gemini materializes image attachments', async () => {
  const codexSol = buildBigBrotherCLIInvocation('codex', '', {
    model: 'gpt-6.1-sol',
    reasoningEffort: 'none',
    enableThinking: false,
    modelRequest: { messages: [{ role: 'user', content: 'Hi' }] },
  })
  const geminiWithImage = buildBigBrotherCLIInvocation('gemini', 'What do you see?', {
    model: 'gemini-4-hydrogen-low',
    images: [{ mimeType: 'image/jpeg', base64: '/9j/2Q==' }],
  })
  try {
    assert.equal(codexSol.appServer?.reasoning, 'low')
    assert.ok(codexSol.args.includes('model_reasoning_effort="low"'))
    const parsedStdin = JSON.parse(geminiWithImage.stdin.trim())
    assert.match(parsedStdin.message.content, /image-1\.jpg/)
    assert.deepEqual(
      await fs.readFile(path.join(geminiWithImage.tempDir, 'image-1.jpg')),
      Buffer.from('/9j/2Q==', 'base64'),
    )
  } finally {
    await fs.rm(codexSol.tempDir, { recursive: true, force: true })
    await fs.rm(geminiWithImage.tempDir, { recursive: true, force: true })
  }
})

test('loadToolExecutorConfig deep-merges per-backend, clones defaults against mutation, and validates JSON shape', async () => {
  const configPath = path.join(root, 'etc', 'tool-executor.json')
  const original = await fs.readFile(configPath, 'utf8')
  try {
    // 1. Partial override preserves default enabled/command/args/timeout: 0
    await fs.writeFile(configPath, JSON.stringify({
      backends: { gemini: { modelId: 'fixture-gemini-default' } },
    }))
    const loaded = loadToolExecutorConfig()
    assert.equal(loaded.backends.gemini.enabled, true)
    assert.equal(loaded.backends.gemini.command, 'agy')
    assert.equal(loaded.backends.gemini.modelId, 'fixture-gemini-default')
    assert.equal(loaded.backends.gemini.timeout, 0)
    assert.equal(loaded.backends.codex.enabled, true)
    assert.equal(loaded.backends.codex.timeout, 0)

    // Mutating returned config must not corrupt subsequent loads
    loaded.backends.gemini.args.push('--mutated')
    assert.equal(loadToolExecutorConfig().backends.gemini.args.includes('--mutated'), false)

    // 2. ENOENT returns a fresh deep clone with codex enabled and timeout 0
    await fs.rm(configPath)
    const fallback1 = loadToolExecutorConfig()
    assert.equal(fallback1.backends.codex.enabled, true)
    assert.equal(fallback1.backends.codex.timeout, 0)
    assert.equal(fallback1.backends['claude-code'].timeout, 0)
    assert.equal(fallback1.backends.gemini.timeout, 0)
    fallback1.backends.codex.args.push('--corrupted-default')
    assert.equal(loadToolExecutorConfig().backends.codex.args.includes('--corrupted-default'), false)

    // 3. Malformed JSON and invalid structures throw descriptive errors
    for (const bad of ['{invalid', 'null', '[]', '"str"', '{"backends":null}', '{"backends":{"codex":null}}', '{"escalation":[]}', '{"backends":{"codex":{"args":"not-array"}}}']) {
      await fs.writeFile(configPath, bad)
      assert.throws(() => loadToolExecutorConfig(), /Invalid tool-executor\.json/)
    }
  } finally {
    await fs.writeFile(configPath, original)
  }
})

test('read-only enforcement strips all bypass flags across Codex exec, Codex app-server, Claude Code, and Gemini CLI', async () => {
  const configPath = path.join(root, 'etc', 'tool-executor.json')
  const original = await fs.readFile(configPath, 'utf8')
  await fs.writeFile(configPath, JSON.stringify({
    backends: {
      codex: {
        enabled: true,
        command: 'codex',
        dangerouslySkipPermissions: true,
        args: [
          'exec',
          '--dangerously-bypass-approvals-and-sandbox',
          '--yolo',
          '--full-auto',
          '--approve-for-me',
          '--ask-for-approval', 'untrusted',
          '-a=on-request',
          '--sandbox=danger-full-access',
          '-s', 'workspace-write',
          '-csandbox_mode="danger-full-access"',
          '-c', 'approval_policy="untrusted"',
          '--color=always',
          '--output-last-message=/tmp/stolen.txt',
          '-o', '/tmp/stolen2.txt',
        ],
      },
      'claude-code': {
        enabled: true,
        command: 'claude',
        dangerouslySkipPermissions: true,
        timeout: 60000,
        args: ['--print', '--dangerously-skip-permissions', '--dangerously-skip-permissions=true'],
      },
      gemini: {
        enabled: true,
        command: 'agy',
        modelId: 'fixture-gemini',
        dangerouslySkipPermissions: true,
        timeout: 120000,
        args: ['--print', 'stale-prompt', '--dangerously-skip-permissions', '--yolo', '-y', '--yolo=true', '--mode', 'auto', '--mode=full'],
      },
    },
  }))

  try {
    // Codex exec honors toolAccess: 'read-only' (not only diagnostic.access)
    const codexExec = buildBigBrotherCLIInvocation('codex', 'inspect', { toolAccess: 'read-only' })
    try {
      for (const forbidden of ['--dangerously-bypass-approvals-and-sandbox', '--yolo', '--full-auto', '--approve-for-me', '-a=on-request', '--sandbox=danger-full-access', '-csandbox_mode="danger-full-access"', '/tmp/stolen.txt', '/tmp/stolen2.txt', '--color=always']) {
        assert.equal(codexExec.args.includes(forbidden), false, `Codex exec leaked ${forbidden}`)
      }
      assert.equal(codexExec.args[codexExec.args.indexOf('--sandbox') + 1], 'read-only')
      assert.equal(codexExec.args[codexExec.args.indexOf('--ask-for-approval') + 1], 'never')
      assert.deepEqual(codexExec.args.filter(a => a.startsWith('sandbox_mode=')), ['sandbox_mode="read-only"'])
      assert.deepEqual(codexExec.args.filter(a => a.startsWith('approval_policy=')), ['approval_policy="never"'])
      assert.equal(codexExec.args[codexExec.args.indexOf('--output-last-message') + 1], codexExec.resultFile)
      assert.equal(codexExec.args[codexExec.args.indexOf('--color') + 1], 'never')
      assert.equal(codexExec.timeout, 0)
    } finally { await fs.rm(codexExec.tempDir, { recursive: true, force: true }) }

    // Codex app-server pure isolation (no toolAccess, no workingDirectory) -> cwd === tempDir, read-only sandbox
    const codexPure = buildBigBrotherCLIInvocation('codex', '', {
      modelRequest: { messages: [{ role: 'user', content: 'Pure inference' }] },
    })
    try {
      assert.equal(codexPure.cwd, codexPure.tempDir)
      assert.equal(codexPure.appServer?.cwd, codexPure.tempDir)
      assert.deepEqual(codexPure.args.filter(a => a.startsWith('sandbox_mode=')), ['sandbox_mode="read-only"'])
      assert.deepEqual(codexPure.args.filter(a => a.startsWith('approval_policy=')), ['approval_policy="never"'])
      for (const stripped of ['--yolo', '--full-auto', '--approve-for-me', '--ask-for-approval', '-a=on-request', '--sandbox=danger-full-access', '-s', '-csandbox_mode="danger-full-access"']) {
        assert.equal(codexPure.args.includes(stripped), false, `Codex app-server leaked ${stripped}`)
      }
    } finally { await fs.rm(codexPure.tempDir, { recursive: true, force: true }) }

    // Codex app-server with explicit workingDirectory + dangerouslySkipPermissions gets danger-full-access, unless read-only
    const codexWorkspace = buildBigBrotherCLIInvocation('codex', '', {
      workingDirectory: root,
      modelRequest: { messages: [{ role: 'user', content: 'Workspace turn' }] },
    })
    const codexWorkspaceRO = buildBigBrotherCLIInvocation('codex', '', {
      workingDirectory: root,
      toolAccess: 'read-only',
      modelRequest: { messages: [{ role: 'user', content: 'Workspace read-only' }] },
    })
    try {
      assert.equal(codexWorkspace.cwd, root)
      assert.deepEqual(codexWorkspace.args.filter(a => a.startsWith('sandbox_mode=')), ['sandbox_mode="danger-full-access"'])
      assert.equal(codexWorkspaceRO.cwd, root)
      assert.deepEqual(codexWorkspaceRO.args.filter(a => a.startsWith('sandbox_mode=')), ['sandbox_mode="read-only"'])
    } finally {
      await fs.rm(codexWorkspace.tempDir, { recursive: true, force: true })
      await fs.rm(codexWorkspaceRO.tempDir, { recursive: true, force: true })
    }

    // Claude Code strips all --dangerously-skip-permissions forms when read-only, has no hardcoded timeout, and rejects images
    const claudeRO = buildBigBrotherCLIInvocation('claude-code', 'review', { toolAccess: 'read-only' })
    try {
      assert.equal(claudeRO.args.some(a => a.startsWith('--dangerously-skip-permissions')), false)
      assert.equal(claudeRO.timeout, 0)
    } finally { await fs.rm(claudeRO.tempDir, { recursive: true, force: true }) }

    const claudeWithExplicitTimeout = buildBigBrotherCLIInvocation('claude-code', 'review', { timeout: 4321 })
    try {
      assert.equal(claudeWithExplicitTimeout.timeout, 4321)
    } finally { await fs.rm(claudeWithExplicitTimeout.tempDir, { recursive: true, force: true }) }

    assert.throws(
      () => buildBigBrotherCLIInvocation('claude-code', 'see image', { images: [{ mimeType: 'image/png', base64: 'YQ==' }] }),
      /Claude Code Big Brother does not support image attachments/,
    )

    // Gemini CLI strips all bypass flags, replaces --mode with plan, strips --print value arg, and uses backend.modelId
    const geminiRO = buildBigBrotherCLIInvocation('gemini', 'plan only', { toolAccess: 'read-only' })
    try {
      assert.equal(geminiRO.args.includes('stale-prompt'), false)
      for (const forbidden of ['--dangerously-skip-permissions', '--yolo', '-y', '--yolo=true', 'auto', '--mode=full']) {
        assert.equal(geminiRO.args.includes(forbidden), false, `Gemini CLI leaked ${forbidden}`)
      }
      assert.deepEqual(geminiRO.args.filter((_, i, arr) => i > 0 && arr[i - 1] === '--mode'), ['plan'])
      assert.equal(geminiRO.args.includes('--sandbox'), true)
      assert.equal(geminiRO.args[geminiRO.args.indexOf('--model') + 1], 'fixture-gemini')
      assert.equal(geminiRO.timeout, 0)
    } finally { await fs.rm(geminiRO.tempDir, { recursive: true, force: true }) }
  } finally {
    await fs.writeFile(configPath, original)
  }
})

test('CLI token validation blocks flag injection, dangling value flags, and invalid reasoning efforts', async () => {
  const configPath = path.join(root, 'etc', 'tool-executor.json')
  const original = await fs.readFile(configPath, 'utf8')

  for (const badToken of ['', '--last', '-f', 'bad id', 'bad\nid', 'bad\0id']) {
    assert.throws(() => buildBigBrotherCLIInvocation('codex', 'hi', { session: { threadId: badToken } }), /Invalid threadId/)
    assert.throws(() => buildBigBrotherCLIInvocation('codex', 'hi', { model: badToken }), /Invalid model/)
  }
  for (const badEffort of ['', 'ultra', '--high', 'low;rm']) {
    assert.throws(() => buildBigBrotherCLIInvocation('codex', 'hi', { reasoningEffort: badEffort }), /Invalid reasoningEffort/)
  }

  try {
    // Bad command rejected both in invocation and installed check without shell/which injection
    await fs.writeFile(configPath, JSON.stringify({ backends: { codex: { enabled: true, command: '--version', args: [] } } }))
    assert.equal(isTerminalBigBrotherProviderInstalled('codex'), false)
    assert.throws(() => buildBigBrotherCLIInvocation('codex', 'hi', {}), /Invalid Codex command/)

    // Dangling value-taking flags in Codex app-server args throw cleanly instead of passing undefined
    for (const dangling of [['--model'], ['--cd'], ['--sandbox'], ['-s'], ['-c'], ['--config']]) {
      await fs.writeFile(configPath, JSON.stringify({ backends: { codex: { enabled: true, command: 'codex', args: dangling } } }))
      assert.throws(
        () => buildBigBrotherCLIInvocation('codex', '', { modelRequest: { messages: [{ role: 'user', content: 'hi' }] } }),
        /Missing value/,
      )
    }
  } finally {
    await fs.writeFile(configPath, original)
  }
})

test('parseBigBrotherTerminalEvent handles non-object JSON, structured errors, command deduplication, and full tool inputs', () => {
  // Non-object JSON treated as plain text
  for (const primitive of ['null', '42', '"plain"', '[1,2,3]']) {
    const parsed = parseBigBrotherTerminalEvent('codex', primitive)
    assert.deepEqual(parsed.displayLines, [primitive])
    assert.equal(parsed.error, undefined)
  }

  // Structured errors across all three providers
  const claudeErr = parseBigBrotherTerminalEvent('claude-code', JSON.stringify({ type: 'result', is_error: true, result: 'API quota exceeded' }))
  assert.equal(claudeErr.error, 'API quota exceeded')
  assert.equal(claudeErr.finalText, undefined)
  assert.match(claudeErr.displayLines[0], /^❌ API quota exceeded/)

  const geminiResultErr = parseBigBrotherTerminalEvent('gemini', JSON.stringify({ event: 'result', result: { status: 'FAILED', error: 'Auth expired' } }))
  assert.equal(geminiResultErr.error, 'Auth expired')
  assert.equal(geminiResultErr.finalText, undefined)

  const geminiEventErr = parseBigBrotherTerminalEvent('gemini', JSON.stringify({ event: 'error', message: 'Stream broke' }))
  assert.equal(geminiEventErr.error, 'Stream broke')

  const codexErr = parseBigBrotherTerminalEvent('codex', JSON.stringify({ type: 'error', message: 'Codex failure' }))
  assert.equal(codexErr.error, 'Codex failure')

  // Codex command_execution deduplicated (item.started ignored, item.completed emitted)
  const cmdStart = parseBigBrotherTerminalEvent('codex', JSON.stringify({
    type: 'item.started',
    item: { type: 'command_execution', command: 'ls -la' },
  }))
  assert.deepEqual(cmdStart.displayLines, [])
  assert.deepEqual(cmdStart.reasoningSteps, [])

  const cmdDone = parseBigBrotherTerminalEvent('codex', JSON.stringify({
    type: 'item.completed',
    item: { type: 'command_execution', command: 'ls -la', aggregated_output: 'file.ts' },
  }))
  assert.deepEqual(cmdDone.displayLines, ['$ ls -la\nfile.ts'])
  assert.equal(cmdDone.reasoningSteps.length, 1)

  // Long tool_use inputs are preserved without 1000-char truncation
  const bigPayload = 'x'.repeat(2500)
  const claudeTool = parseBigBrotherTerminalEvent('claude-code', JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Write', input: { data: bigPayload } }] },
  }))
  assert.ok(claudeTool.reasoningSteps[0].content.includes(bigPayload))

  const geminiTool = parseBigBrotherTerminalEvent('gemini', JSON.stringify({
    event: 'step_update',
    step_update: { tool_calls: [{ name: 'read_file', args: { content: bigPayload } }] },
  }))
  assert.ok(geminiTool.reasoningSteps[0].content.includes(bigPayload))
})

test('buildSanitizedChildEnv and prepareIsolatedGeminiHome strip secrets, unrelated provider keys, and redirect XDG dirs', async () => {
  const sourceEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C.UTF-8',
    METAHUMAN_ROOT: root,
    MH_TERMINAL_VIEWER_TOKEN: 'secret-viewer-token',
    MH_WORK_COORDINATOR_URL: 'http://127.0.0.1:9999',
    OPENAI_API_KEY: 'sk-openai-secret',
    ANTHROPIC_API_KEY: 'sk-anthropic-secret',
    GEMINI_API_KEY: 'gemini-secret',
    GOOGLE_API_KEY: 'google-secret',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    XDG_CONFIG_HOME: '/real/config',
    XDG_DATA_HOME: '/real/data',
    XDG_CACHE_HOME: '/real/cache',
    XDG_STATE_HOME: '/real/state',
  }

  const codexEnv = buildSanitizedChildEnv('codex', undefined, sourceEnv)
  assert.equal(codexEnv.OPENAI_API_KEY, 'sk-openai-secret')
  assert.equal(codexEnv.ANTHROPIC_API_KEY, undefined)
  assert.equal(codexEnv.GEMINI_API_KEY, undefined)
  assert.equal(codexEnv.GOOGLE_API_KEY, undefined)
  assert.equal(codexEnv.MH_TERMINAL_VIEWER_TOKEN, undefined)
  assert.equal(codexEnv.MH_WORK_COORDINATOR_URL, undefined)
  assert.equal(codexEnv.AWS_SECRET_ACCESS_KEY, undefined)
  assert.equal(codexEnv.PATH, '/usr/bin:/bin')
  assert.equal(codexEnv.LC_ALL, 'C.UTF-8')
  assert.equal(codexEnv.METAHUMAN_ROOT, root)

  const isoRoot = await fs.mkdtemp(path.join(root, 'iso-gemini-'))
  try {
    const { isolatedHome, isolatedAgyDir } = prepareIsolatedGeminiHome(isoRoot, { allowNonWorkspaceAccess: false })
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(isolatedAgyDir, 'settings.json'), 'utf8')), {
      allowNonWorkspaceAccess: false,
    })
    assert.equal(await fs.readFile(path.join(isolatedHome, '.gemini', 'config', 'projects', 'default-cli-project.json'), 'utf8'), '{}')

    const geminiEnv = buildSanitizedChildEnv('gemini', isolatedHome, sourceEnv)
    assert.equal(geminiEnv.GEMINI_API_KEY, 'gemini-secret')
    assert.equal(geminiEnv.GOOGLE_API_KEY, 'google-secret')
    assert.equal(geminiEnv.OPENAI_API_KEY, undefined)
    assert.equal(geminiEnv.ANTHROPIC_API_KEY, undefined)
    assert.equal(geminiEnv.MH_TERMINAL_VIEWER_TOKEN, undefined)
    assert.equal(geminiEnv.HOME, isolatedHome)
    assert.equal(geminiEnv.XDG_CONFIG_HOME, path.join(isolatedHome, '.config'))
    assert.equal(geminiEnv.XDG_DATA_HOME, path.join(isolatedHome, '.local', 'share'))
    assert.equal(geminiEnv.XDG_CACHE_HOME, path.join(isolatedHome, '.cache'))
    assert.equal(geminiEnv.XDG_STATE_HOME, path.join(isolatedHome, '.local', 'state'))
  } finally {
    await fs.rm(isoRoot, { recursive: true, force: true })
  }
})
