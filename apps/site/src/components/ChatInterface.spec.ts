import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { get } from 'svelte/store'
import { readJsonSafe } from '../lib/client/api-config.js'
import { projectBufferFeed, receiveLiveConversation, replaceBufferSlice } from '../lib/client/buffer-feed.js'
import { useMessages } from '../lib/client/composables/useMessages.js'
import { buildPersonaChatPayload, buildResponsePipelineRequestBody, responsePipelineCardTypeForReply, parseConversationStreamEvent } from '../lib/client/conversation-transport.js'

const chatUrl = new URL('./ChatInterface.svelte', import.meta.url)
const chat = readFileSync(chatUrl, 'utf8')
const chatHeader = readFileSync(new URL('./chat-interface/ChatHeaderControls.svelte', import.meta.url), 'utf8')
const chatComposer = readFileSync(new URL('./chat-interface/ChatComposerPanel.svelte', import.meta.url), 'utf8')
const script = ts.createSourceFile('ChatInterface.ts', chat.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1], ts.ScriptTarget.Latest, true)
const transpile = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

function bindRelativeHelperImports(ast: ts.SourceFile, baseUrl: URL, target: Record<string, unknown>) {
  const localRequire = createRequire(baseUrl)
  for (const node of ast.statements) {
    if (!ts.isImportDeclaration(node) || node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) continue
    const spec = (node.moduleSpecifier as ts.StringLiteral).text
    if (!spec.startsWith('./chat-interface/') || spec.endsWith('.svelte')) continue
    const mod = localRequire(spec)
    const bindings = node.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (!el.isTypeOnly) target[el.name.text] = mod[(el.propertyName ?? el.name).text]
      }
    }
  }
}
const names = [
  'isGuestOrAnonymousSession',
  'detachEventSource',
  'detachAllQueuedChatStreams',
  'probeSessionAfterBufferClose',
  'toggleView',
  'connectMultipleBufferStreams',
  'disconnectAllBufferStreams',
  'sendMessage',
  'submitMessage',
  'clearChat',
  'enqueueUserMessageTask',
  'openChatTaskStream',
  'showChatError',
  'pushComposedInput',
  'pushGeneratedResponse',
  'stopRequest',
  'handleValidate',
  'toggleAssistantSpeech',
  'speakMessageInBrowser',
  'cycleActiveOperatorMode',
]
const declarations = script.statements.filter(statement => ts.isVariableStatement(statement)
  && statement.declarationList.declarations.some(declaration => ['selectedViews', 'composeOptions', 'composeTarget', 'clearEpochs', 'queuedChatStreamTargets', 'bufferStreamDisconnected', 'bufferStreamError', 'bufferAuthProbeInFlight'].includes(declaration.name.getText(script))))
const handlers = script.statements.filter(statement => ts.isFunctionDeclaration(statement) && names.includes(statement.name!.text))
const terminalSelection = script.statements.find(statement => ts.isLabeledStatement(statement)
  && /^\$:\s*if \(terminalSelected/.test(statement.getText(script)))!
const routing = script.statements.filter(statement => ts.isLabeledStatement(statement)
  && /^\$:\s*(availableComposeOptions|showComposeSelector|if \(availableComposeOptions)/.test(statement.getText(script)))

function fixture(terminalSelected = false, overrides: Record<string, any> = {}) {
  const streams: Array<{
    url: string
    closed: boolean
    readyState: number
    close(): void
    onopen?: (() => void) | null
    onmessage?: ((message: { data: string }) => void) | null
    onerror?: ((error?: unknown) => void) | null
  }> = []
  const sent: string[] = []
  const errors: string[] = []
  let state: vm.Context
  const messagesApi = useMessages({ getMode: () => vm.runInContext("composeTarget ?? 'conversation'", state) })
  const messages = messagesApi.messages
  const helperGlobals: Record<string, unknown> = {}
  bindRelativeHelperImports(script, chatUrl, helperGlobals)
  state = vm.createContext({ ...helperGlobals, terminalSelected, bufferStream: null,
    availableComposeOptions: [], showComposeSelector: false, $isOwner: true,
    $canWriteMemory: true,
    $policyStore: { role: 'owner', mode: 'dual', canWriteMemory: true },
    $currentUserStore: { role: 'owner', username: 'owner' },
    document: { hidden: false }, input: '', sendInProgress: false,
    messages, messagesApi, replaceBufferSlice, receiveLiveConversation,
    liveConversationMessages: [], queuedChatStreams: new Map(), activeChatTaskId: null,
    isComponentMounted: true, loading: false, mode: 'conversation',
    $conversationSessionId: 'original-session', $selectedMessage: null, $currentMode: 'dual',
    URLSearchParams, EventSource: { CLOSED: 2 }, CustomEvent, readJsonSafe,
    buildPersonaChatPayload, buildResponsePipelineRequestBody, responsePipelineCardTypeForReply, parseConversationStreamEvent,
    activityApi: { signalActivity() {} }, ttsEnabled: false,
    speechOutput: 'browser', speechPreferenceLoading: false, speechPreferenceError: '',
    speechPrefSeq: 0, speechPrefRead: null, ignoringSelfVoiceUpdate: false,
    nextSpeechOutputState: () => 'off', speechOutputSettings: () => ({ speechDisabled: true }),
    applyAssistantSpeechPreference: () => {}, saveChatPrefs: () => {},
    activeOperatorLoading: false, autonomyMode: 'reactive',
    nextAutonomyMode: () => 'semi', setActiveOperatorMode: async () => {},
    ttsApi: {
      async ensureAudioUnlocked() { return true },
      stopActiveAudio() {},
      cancelInFlightTts() {},
      async speak() { return 'completed' },
      prefetchVoiceResources() {},
      cleanup() {},
    },
    localStorage: { setItem() {}, getItem() { return null } },
    thinkingTraceApi: { stop() {}, setActive() {}, setStatusLabel() {}, setTrace() {}, appendTrace() {} }, reasoningStages: [],
    apiEventSource: (url: string) => {
      const source = { url, closed: false, readyState: 1, close() { this.closed = true; this.readyState = 2 } }
      streams.push(source)
      return source
    },
    terminalChat: { send: async (message: string) => { sent.push(message) }, close: async () => {} },
    showTransientSystemMessage: (message: string) => errors.push(message),
    reportChatError: async () => {},
    interruptAssistantSpeech: () => { assert.fail('terminal input must not enter the persona/TTS admission path') },
    alert: (message: string) => errors.push(message),
    confirm: () => true,
    console: { log() {}, error() {}, warn() {} },
    ...overrides,
  })
  vm.runInContext(transpile([...declarations, ...handlers].map(statement => statement.getText(script)).join('\n')), state)
  const sync = () => vm.runInContext(transpile(routing.map(statement => statement.getText(script)).join('\n')), state)
  vm.runInContext(transpile(terminalSelection.getText(script)), state)
  sync()
  state.connectMultipleBufferStreams()
  const snapshot = () => JSON.parse(vm.runInContext('JSON.stringify({ views: [...selectedViews], target: composeTarget, selector: showComposeSelector, choices: availableComposeOptions.map(option => option.target) })', state))
  const toggle = (view: string) => { state.toggleView(view); sync() }
  return { state, streams, sent, errors, messages, messagesApi, sync, snapshot, toggle }
}

test('startup selects only Conversation; all four tabs combine without replacing one another', () => {
  const f = fixture()
  assert.deepEqual(f.snapshot(), { views: ['conversation'], target: 'conversation', selector: false, choices: ['conversation'] })
  f.state.connectMultipleBufferStreams()
  assert.equal(f.streams.at(-1)!.url, '/api/buffer-stream?mode=conversation')
  for (const view of ['inner', 'system', 'terminal']) f.toggle(view)
  assert.deepEqual(f.snapshot().views, ['conversation', 'inner', 'system', 'terminal'])
  assert.equal(f.snapshot().selector, true)
  assert.deepEqual(f.snapshot().choices, ['conversation', 'inner', 'terminal'])
  assert.equal(f.streams.at(-1)!.url, '/api/buffer-stream?mode=conversation,inner,system,terminal,robot')
  assert.ok(f.streams.slice(0, -1).every(source => source.closed), 'view changes replace the one buffer reader')
})

test('single-tab input follows that tab; mixed views preserve a valid chosen destination; System remains read-only', () => {
  const f = fixture()
  f.toggle('terminal')
  vm.runInContext("composeTarget = 'terminal'", f.state); f.sync()
  f.toggle('conversation')
  assert.deepEqual(f.snapshot(), { views: ['terminal'], target: 'terminal', selector: false, choices: ['terminal'] })
  f.toggle('inner')
  assert.equal(f.snapshot().target, 'terminal')
  assert.equal(f.snapshot().selector, true)
  f.toggle('terminal')
  assert.equal(f.snapshot().target, 'inner')
  assert.equal(f.snapshot().selector, false)
  f.toggle('system'); f.toggle('inner')
  assert.deepEqual(f.snapshot(), { views: ['system'], target: null, selector: false, choices: [] })
  f.toggle('system')
  assert.deepEqual(f.snapshot().views, ['system'], 'the original tab owner keeps at least one view selected')
  f.toggle('conversation')
  assert.equal(f.snapshot().target, 'conversation')
  assert.equal(f.snapshot().selector, true)
})

test('buffer snapshots replace only their source while preserving the other selected histories', () => {
  const records = [
    { mode: 'conversation', role: 'user', content: 'persisted conversation', timestamp: 3 },
    { mode: 'inner', role: 'thought', content: 'persisted thought', timestamp: 1 },
    { mode: 'system', role: 'system', content: 'persisted event', timestamp: 4 },
    { mode: 'robot', role: 'robot', content: 'persisted robot result', timestamp: 2 },
    { mode: 'terminal', role: 'assistant', content: 'persisted Big Brother reply', timestamp: 5, meta: { source: 'big-brother' } },
  ]
  const f = fixture()
  for (const view of ['inner', 'system', 'terminal']) f.toggle(view)
  for (const { mode, ...record } of records) f.streams.at(-1)!.onmessage!({ data: JSON.stringify({ type: 'update', mode, messages: [record] }) })
  const before = get(f.messages)
  assert.deepEqual(before.map(record => record.meta?.bufferSource), ['inner', 'robot', 'conversation', 'system', 'terminal'])
  const update = { type: 'update', mode: 'terminal', messages: [{ role: 'assistant', content: 'latest Big Brother reply', timestamp: 6 }] }
  for (let replay = 0; replay < 2; replay++) f.streams.at(-1)!.onmessage!({ data: JSON.stringify(update) })
  const after = get(f.messages)
  assert.deepEqual(after.filter(record => record.meta?.bufferSource !== 'terminal'),
    before.filter(record => record.meta?.bufferSource !== 'terminal'))
  assert.deepEqual(after.filter(record => record.meta?.bufferSource === 'terminal').map(record => record.content), ['latest Big Brother reply'])
})

test('terminal submits repeated unchanged messages while mixed with Conversation and keeps rejected drafts', async () => {
  const f = fixture(true)
  assert.deepEqual(f.snapshot().views, ['conversation', 'terminal'], 'sidebar Terminal includes its feed without replacing Conversation')
  assert.deepEqual(f.sent, [])
  vm.runInContext("composeTarget = 'terminal'", f.state); f.sync()
  for (const message of ['first request\ncomplete message', 'first request\ncomplete message', 'follow-up']) {
    f.state.input = message
    await f.state.sendMessage()
    assert.equal(f.state.input, '')
    assert.equal(f.state.sendInProgress, false)
  }
  assert.deepEqual(f.sent, ['first request\ncomplete message', 'first request\ncomplete message', 'follow-up'])
  f.state.terminalChat.send = async () => { throw new Error('provider unavailable') }
  f.state.input = 'retained draft'
  await f.state.sendMessage()
  assert.equal(f.state.input, 'retained draft')
  assert.deepEqual(f.errors, ['provider unavailable'])
})

test('single System view has no implicit Conversation write path', async () => {
  const f = fixture()
  f.toggle('system'); f.toggle('conversation')
  f.state.input = 'keep this draft'
  await f.state.sendMessage()
  assert.equal(f.state.input, 'keep this draft')
  assert.deepEqual(f.sent, [])
  assert.deepEqual(f.errors, ['The selected view is read-only.'])
})

test('the template binds the shared TerminalChat, tab selection, compose choices and read-only input', () => {
  assert.match(chat, /import TerminalChat from ['"]\.\/terminal\/TerminalChat\.svelte['"];/)
  assert.equal((chat.match(/<TerminalChat\b/g) || []).length, 1)
  assert.match(chat, /<ChatHeaderControls\b[\s\S]*?onToggleView=\{toggleView\}/)
  assert.match(chat, /<ChatComposerPanel\b[\s\S]*?\{composeTarget\}[\s\S]*?\{showComposeSelector\}[\s\S]*?\{availableComposeOptions\}/)
  assert.match(chatComposer, /\{#if showComposeSelector\}/)
  assert.match(chatComposer, /\{#each availableComposeOptions as option\}/)
  assert.match(chatComposer, /readOnly=\{!composeTarget\}/)
  for (const view of ['conversation', 'inner', 'system', 'terminal']) assert.ok(chatHeader.includes(`onToggleView('${view}')`))
})

test('terminal clear uses its buffer owner, preserves other histories and retains messages on failure', async () => {
  const originalFetch = globalThis.fetch
  const requests: string[] = []
  try {
    for (const status of [200, 500]) {
      globalThis.fetch = async (url, options) => {
        requests.push(`${options?.method} ${url}`)
        return new Response(JSON.stringify(status === 200 ? { success: true, cleared: true } : { error: 'Storage unavailable' }), { status })
      }
      const f = fixture(true)
      vm.runInContext("composeTarget = 'terminal'", f.state); f.sync()
      f.messages.set([
        { role: 'assistant', content: 'keep conversation', timestamp: 1, meta: { bufferSource: 'conversation' } },
        { role: 'assistant', content: 'clear terminal', timestamp: 2, meta: { bufferSource: 'terminal' } },
      ])
      await f.state.clearChat()
      assert.deepEqual(get(f.messages).map(message => message.content),
        status === 200 ? ['keep conversation'] : ['keep conversation', 'clear terminal'])
    }
    assert.deepEqual(requests, Array(2).fill('DELETE /api/conversation-buffer?mode=terminal'))
  } finally { globalThis.fetch = originalFetch }
})


function chatFixture() {
  const f = fixture()
  const admitted: any[] = []
  f.state.interruptAssistantSpeech = async () => {}
  f.state.apiFetch = async (url: string, options: any = {}) => {
    assert.equal(url, '/api/unified-queue', 'Send relies on authenticated admission without duplicate preflights')
    admitted.push(JSON.parse(options.body))
    return Response.json({ success: true, task: { id: `accepted-${admitted.length}` } })
  }
  return { ...f, admitted }
}

for (const route of ['conversation', 'inner', 'focused'] as const) {
  test(`${route} Send captures text, reply and session before awaits and preserves newer drafts and selections`, async () => {
    const f = chatFixture()
    f.state.mode = route === 'inner' ? 'inner' : 'conversation'
    const reply = { role: 'assistant' as const, content: 'Original selected content', timestamp: 1,
      meta: route === 'focused' ? { questionId: 'original-question', isCuriosityQuestion: true } : {} }
    const newerReply = { role: 'assistant' as const, content: 'Newer selected content', timestamp: 2 }
    f.messagesApi.selectMessage(reply); f.state.$selectedMessage = get(f.messagesApi.selectedMessage)
    f.state.input = '  Original submitted input  '
    let release!: () => void
    f.state.interruptAssistantSpeech = () => new Promise<void>(resolve => { release = resolve })
    const pending = f.state.sendMessage()
    assert.equal(f.admitted.length, 0)
    f.state.input = 'Newer draft'
    f.state.$conversationSessionId = 'newer-session'
    f.state.mode = route === 'inner' ? 'conversation' : 'inner'
    f.messagesApi.selectMessage(newerReply); f.state.$selectedMessage = get(f.messagesApi.selectedMessage)
    release(); await pending
    const admitted = f.admitted[0].input
    const request = route === 'focused' ? admitted.responsePipeline : admitted.personaChat
    assert.equal(request.message, 'Original submitted input')
    assert.equal(request.sessionId, 'original-session')
    if (route === 'focused') {
      assert.equal(admitted.kind, 'response-pipeline')
      assert.equal(request.cardData.questionId, 'original-question')
      assert.equal(request.cardData.content, 'Original selected content')
    } else {
      assert.equal(admitted.kind, 'persona-chat')
      assert.equal(request.mode, route)
      assert.equal(request.replyToContent, 'Original selected content')
      assert.equal('reasoningDepth' in request, false)
      assert.equal('llm' in request, false)
      assert.equal('yolo' in request, false)
    }
    assert.equal(f.state.input, 'Newer draft')
    assert.equal(get(f.messagesApi.selectedMessage), newerReply)
    assert.equal(f.state.sendInProgress, false, 'Admission guard is released while task execution continues')
    assert.equal(get(f.messages).at(-1)?.content, 'Original submitted input', 'Only acknowledged input is echoed')
    assert.equal(f.streams.filter(stream => stream.url.includes('/tasks/')).length, 1)
  })
}

test('failed admission retains the submitted draft and selection, surfaces the actual error and allows another Send', async () => {
  const f = chatFixture()
  const reply = { role: 'assistant' as const, content: 'Question', timestamp: 1 }
  f.messagesApi.selectMessage(reply); f.state.$selectedMessage = get(f.messagesApi.selectedMessage)
  f.state.input = 'Retained rejected input'
  f.state.apiFetch = async () => Response.json({ error: 'Admission rejected' }, { status: 401 })
  await f.state.sendMessage()
  assert.equal(f.state.input, 'Retained rejected input')
  assert.equal(get(f.messagesApi.selectedMessage), reply)
  assert.equal(f.state.sendInProgress, false)
  assert.equal(f.state.loading, false)
  assert.equal(get(f.messages).filter(message => message.role === 'user').length, 0)
  assert.match(get(f.messages).at(-1)!.content, /Admission rejected/)
  f.state.apiFetch = async () => Response.json({ success: true, task: { id: 'accepted-after-rejection' } })
  await f.state.sendMessage()
  assert.equal(f.state.input, '')
  assert.equal(f.state.queuedChatStreams.size, 1)
})

test('late admission after destroy does not reopen a task reader or cancel accepted work', async () => {
  const f = chatFixture()
  let accept!: (response: Response) => void
  f.state.apiFetch = () => new Promise<Response>(resolve => { accept = resolve })
  f.state.input = 'Accepted after close'
  const pending = f.state.sendMessage()
  while (!accept) await Promise.resolve()
  f.state.isComponentMounted = false
  accept(Response.json({ success: true, task: { id: 'late-task' } }))
  await pending
  assert.equal(f.streams.filter(stream => stream.url.includes('/tasks/')).length, 0)
  assert.equal(f.state.queuedChatStreams.size, 0)
})

test('Stop uses the accepted Work task identity and reports cancellation errors without claiming completion', async () => {
  const f = chatFixture(), requests: string[] = []
  f.state.input = 'Long-running work'; await f.state.sendMessage()
  f.state.apiFetch = async (url: string, options: RequestInit) => {
    requests.push(`${options.method} ${url}`)
    return Response.json({ error: 'Cancellation unavailable' }, { status: 500 })
  }
  await f.state.stopRequest()
  assert.deepEqual(requests, ['DELETE /api/unified-queue/tasks/accepted-1'])
  assert.equal(f.state.loading, true)
  assert.equal(f.state.queuedChatStreams.size, 1)
  assert.match(get(f.messages).at(-1)!.content, /Cancellation unavailable/)
})

test('acknowledged clear removes only the target projections; failed clear retains histories and session identity', async () => {
  for (const target of ['conversation', 'inner'] as const) {
    for (const success of [false, true]) {
      const f = fixture()
      vm.runInContext(`composeTarget = '${target}'`, f.state)
      f.messagesApi.conversationSessionId.set('retained-session')
      f.messages.set(['conversation', 'inner'].map(mode => ({ role: 'assistant', content: `${mode} saved`, timestamp: 1, meta: { bufferSource: mode } })))
      f.state.liveConversationMessages = ['conversation', 'inner'].flatMap(mode => [
        { role: 'assistant', content: `${mode} raw`, timestamp: 2, taskId: `${mode}-task`, responseEntry: { mode, id: `${mode}-id` }, meta: { bufferSource: mode } },
        { role: 'assistant', content: `${mode} custom`, timestamp: 3, taskId: `${mode}-custom`, meta: { bufferSource: mode } },
      ])
      f.messagesApi.clearServerBuffer = async () => success
      await f.state.clearChat()
      const projected = projectBufferFeed(get(f.messages), new Set<'conversation' | 'inner'>(['conversation', 'inner']), f.state.liveConversationMessages)
      assert.equal(projected.filter(message => message.meta?.bufferSource === target).length, success ? 0 : 3)
      assert.equal(projected.filter(message => message.meta?.bufferSource !== target).length, 3)
      if (!success) assert.equal(get(f.messagesApi.conversationSessionId), 'retained-session')
    }
  }
})

test('durable multi-step search retains live thinkingTraceApi status across graph_waiting and clears on terminal activity', async () => {
  const f = chatFixture()
  const labels: string[] = []
  let active = false
  let stopped = 0
  f.state.thinkingTraceApi = {
    setActive: (v: boolean) => { active = v },
    setStatusLabel: (label: string) => { labels.push(label) },
    setTrace: () => {},
    appendTrace: () => {},
    stop: () => { active = false; stopped += 1 },
  }
  const bufferReader = f.streams.find(s => s.url.startsWith('/api/buffer-stream'))!
  f.state.input = 'Can you help me find the yellow duck in the scene?'
  await f.state.sendMessage()
  const taskReader = f.streams.find(s => s.url.includes('/tasks/accepted-1/stream'))!

  // Turn 1 suspends at waitForEvent: persona-chat emits graph_waiting with executionId, then task stream completes
  taskReader.onmessage!({
    data: JSON.stringify({
      type: 'progress',
      data: { step: 'graph_waiting', message: 'Execution saved and waiting after 1200ms', executionId: 'exec-duck-1' },
    }),
  })
  taskReader.onmessage!({
    data: JSON.stringify({ type: 'queued_task_completed', data: { taskId: 'accepted-1' } }),
  })
  assert.equal(stopped, 0, 'Closing Turn 1 HTTP task stream must not stop thinkingTraceApi while durable search is active')

  // Unrelated session or autonomous execution must not overwrite status
  bufferReader.onmessage!({
    data: JSON.stringify({
      type: 'activity',
      activity: { executionId: 'exec-other-auto', origin: 'autonomy', active: true, message: 'Autonomous scan…' },
    }),
  })
  assert.equal(labels.includes('Autonomous scan…'), false)

  // Resumed durable steps update live status label and stop cleanly on completion
  bufferReader.onmessage!({
    data: JSON.stringify({
      type: 'activity',
      activity: {
        executionId: 'exec-duck-1',
        chatSessionId: 'original-session',
        origin: 'human',
        active: true,
        message: 'Turning right 90° to scan…',
      },
    }),
  })
  bufferReader.onmessage!({
    data: JSON.stringify({
      type: 'activity',
      activity: {
        executionId: 'exec-duck-1',
        chatSessionId: 'original-session',
        origin: 'human',
        active: true,
        message: 'Processing camera image (step 2)…',
      },
    }),
  })
  assert.equal(active, true)
  assert.deepEqual(labels.slice(-2), ['Turning right 90° to scan…', 'Processing camera image (step 2)…'])

  bufferReader.onmessage!({
    data: JSON.stringify({
      type: 'activity',
      activity: { executionId: 'exec-duck-1', origin: 'human', active: false, status: 'completed' },
    }),
  })
  assert.equal(active, false)
  assert.equal(stopped, 1, 'Terminal activity stops thinkingTraceApi once')
})

test('non-owners cannot select Terminal or include terminal in /api/buffer-stream, and guests skip /api/buffer-stream entirely', () => {
  // Standard (non-owner) user: terminal view toggle is ignored and terminal mode is excluded from stream URL.
  const standard = fixture(true, {
    $isOwner: false,
    $policyStore: { role: 'standard', mode: 'dual', canWriteMemory: true },
    $currentUserStore: { role: 'standard', username: 'alice' },
  })
  assert.deepEqual(standard.snapshot().views, ['conversation'], 'terminalSelected prop must not enable Terminal for non-owners')
  assert.equal(standard.streams.at(-1)!.url, '/api/buffer-stream?mode=conversation')
  standard.toggle('terminal')
  assert.deepEqual(standard.snapshot().views, ['conversation'], 'clicking Terminal toggle does nothing for non-owners')
  // Even if terminal were injected into selectedViews, connectMultipleBufferStreams excludes it.
  vm.runInContext("selectedViews = new Set(['conversation', 'terminal'])", standard.state)
  standard.state.connectMultipleBufferStreams()
  assert.equal(standard.streams.at(-1)!.url, '/api/buffer-stream?mode=conversation', 'non-owner buffer-stream never requests mode=terminal')

  // Guest user: never opens /api/buffer-stream on mount or view toggle.
  const guest = fixture(false, {
    $isOwner: false,
    $policyStore: { role: 'guest', mode: 'emulation', canWriteMemory: false },
    $currentUserStore: { role: 'guest', username: 'guest' },
  })
  assert.equal(guest.streams.length, 0, 'guest session must skip opening /api/buffer-stream')
  guest.toggle('inner')
  guest.state.connectMultipleBufferStreams()
  assert.equal(guest.streams.length, 0, 'guest view toggle/reconnect must never open /api/buffer-stream')
})

test('buffer stream enforces stale-stream guards and handles permanent EventSource.CLOSED with /api/auth/me probe', async () => {
  const browserWindow = new EventTarget()
  const authFailures: Array<{ path: string; status: number }> = []
  browserWindow.addEventListener('mh:api-auth-failure', event => {
    authFailures.push((event as CustomEvent).detail)
  })
  const probeUrls: string[] = []
  const f = fixture(false, {
    window: browserWindow,
    apiFetch: async (url: string) => {
      probeUrls.push(url)
      return new Response(JSON.stringify({ error: 'Session expired' }), { status: 401 })
    },
  })

  const first = f.streams[0]!
  // Replace buffer stream and verify stale handlers on the first source are nulled and ignored.
  f.state.connectMultipleBufferStreams()
  assert.equal(first.closed, true)
  assert.equal(first.onopen, null)
  assert.equal(first.onmessage, null)
  assert.equal(first.onerror, null)

  // Stale stream invocation (simulated if browser delivered a queued event after replacement) is ignored.
  const second = f.streams[1]!
  const staleOnMessage = second.onmessage!
  f.state.connectMultipleBufferStreams()
  const active = f.streams[2]!
  staleOnMessage({ data: JSON.stringify({ type: 'update', mode: 'conversation', messages: [{ role: 'user', content: 'stale injection', timestamp: 1 }] }) })
  assert.equal(get(f.messages).length, 0, 'stale stream messages must not mutate live buffer state')

  // Permanent EventSource.CLOSED detaches handlers, nulls bufferStream, sets error notice, and probes /api/auth/me once.
  active.readyState = 2
  active.onerror!({})
  assert.equal(active.onopen, null)
  assert.equal(active.onmessage, null)
  assert.equal(active.onerror, null)
  assert.equal(f.state.bufferStream, null)
  assert.equal(vm.runInContext('bufferStreamDisconnected', f.state), true)
  assert.match(vm.runInContext('bufferStreamError', f.state), /disconnected/i)

  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(probeUrls, ['/api/auth/me'])
  assert.deepEqual(structuredClone(authFailures), [{ path: '/api/buffer-stream', status: 401 }])
  assert.match(vm.runInContext('bufferStreamError', f.state), /Session expired/i)

  // Manual reconnect opens a fresh stream and clears disconnected state.
  f.state.connectMultipleBufferStreams()
  assert.equal(f.streams.length, 4)
  assert.equal(vm.runInContext('bufferStreamDisconnected', f.state), false)
  assert.equal(vm.runInContext('bufferStreamError', f.state), '')
})

test('clearChat waits for server acknowledgement, surfaces failures, clears selection, and prevents pre-clear task answers from injecting', async () => {
  // 1. Failed server clear preserves live progress, selection, and surfaces error notice.
  {
    const f = chatFixture()
    let stopCalls = 0
    f.state.thinkingTraceApi = {
      setActive() {}, setStatusLabel() {}, setTrace() {}, appendTrace() {},
      stop() { stopCalls += 1 },
    }
    const selected = { role: 'assistant' as const, content: 'Selected reply', timestamp: 1 }
    f.state.input = 'In-flight question'
    await f.state.sendMessage()
    f.messagesApi.selectMessage(selected)
    f.state.$selectedMessage = selected
    f.state.activeDurableExecutionId = 'exec-live-1'
    f.state.reasoningStages = [{ round: 1, stage: 'plan', content: 'Thinking', timestamp: 1 }]
    assert.equal(f.state.queuedChatStreams.size, 1)

    f.messagesApi.clearServerBuffer = async () => false
    await f.state.clearChat()

    assert.equal(stopCalls, 0, 'failed clearChat must not wipe live thinkingTraceApi progress')
    assert.equal(f.state.activeDurableExecutionId, 'exec-live-1')
    assert.equal(f.state.reasoningStages.length, 1)
    assert.equal(get(f.messagesApi.selectedMessage), selected, 'failed clearChat retains selection')
    assert.equal(f.state.queuedChatStreams.size, 1, 'failed clearChat retains in-flight stream')
    assert.ok(f.errors.some(err => /Failed to clear conversation/i.test(err)), 'failed clearChat surfaces notice')
  }

  // 2. Acknowledged clearChat bumps epoch, detaches in-flight stream, clears selection, and blocks late stale answers.
  {
    const f = chatFixture()
    const selected = { role: 'assistant' as const, content: 'Old reply', timestamp: 1 }
    f.messagesApi.selectMessage(selected)
    f.state.$selectedMessage = selected
    f.state.input = 'Pre-clear message'
    await f.state.sendMessage()
    const preClearTaskStream = f.streams.find(s => s.url.includes('/tasks/accepted-1/stream'))!
    const cachedOnMessage = preClearTaskStream.onmessage!

    f.messagesApi.clearServerBuffer = async () => true
    await f.state.clearChat()

    assert.equal(get(f.messagesApi.selectedMessage), null, 'acknowledged clearChat clears message selection')
    assert.equal(get(f.messagesApi.selectedMessageKey), null)
    assert.equal(preClearTaskStream.closed, true, 'pre-clear task stream is closed')
    assert.equal(preClearTaskStream.onmessage, null, 'pre-clear task stream handlers are detached')
    assert.equal(f.state.queuedChatStreams.size, 0)
    assert.equal(f.state.loading, false)

    // Even if a queued browser event invokes the cached pre-clear handler, the epoch guard blocks injection.
    cachedOnMessage({
      data: JSON.stringify({
        type: 'answer',
        data: { response: 'Stale pre-clear answer', responseEntry: { mode: 'conversation', id: 'stale-1' } },
      }),
    })
    assert.equal(f.state.liveConversationMessages.length, 0, 'stale pre-clear answer must not inject after clearChat')
  }

  // 3. In-flight sendMessage admission resolving after clearChat does not echo or open a task stream into the cleared view.
  {
    const f = chatFixture()
    let finishEnqueue!: (response: Response) => void
    f.state.apiFetch = () => new Promise<Response>(resolve => { finishEnqueue = resolve })
    f.state.input = 'Submitted before clear'
    const pendingSend = f.state.sendMessage()
    while (!finishEnqueue) await Promise.resolve()

    f.messagesApi.clearServerBuffer = async () => true
    await f.state.clearChat()

    finishEnqueue(Response.json({ success: true, task: { id: 'stale-admitted-task' } }))
    await pendingSend

    assert.equal(get(f.messages).length, 0, 'stale admitted message must not echo into freshly cleared chat')
    assert.equal(f.streams.filter(s => s.url.includes('stale-admitted-task')).length, 0, 'stale admitted task must not open stream into cleared view')
  }
})

test('ChatInterface onDestroy calls ttsApi.cleanup() and guards post-await speech toggles and speakMessage', async () => {
  // Verify onDestroy calls ttsApi.cleanup() directly by running the real onDestroy callback from ChatInterface.svelte.
  const onDestroyCall = script.statements.find(statement =>
    ts.isExpressionStatement(statement)
    && ts.isCallExpression(statement.expression)
    && statement.expression.expression.getText(script) === 'onDestroy')!
  let destroyCb!: () => void
  let ttsCleaned = 0
  let micCleaned = 0
  let activityCleared = 0
  const openStream = { closed: false, onopen: () => {}, onmessage: () => {}, onerror: () => {}, close() { this.closed = true } }
  const destroyHelpers: Record<string, unknown> = {}
  bindRelativeHelperImports(script, chatUrl, destroyHelpers)
  const ctx = vm.createContext({
    ...destroyHelpers,
    onDestroy: (cb: () => void) => { destroyCb = cb },
    isComponentMounted: true,
    speechPrefRead: { abort() {} },
    visibilityCleanup: () => {},
    queuedChatStreams: new Map([['t1', openStream]]),
    queuedChatStreamTargets: new Map([['t1', 'conversation']]),
    bufferStream: openStream,
    activityApi: { clearActivity() { activityCleared += 1 } },
    thinkingTraceApi: { stop() {} },
    releaseTriggerManager: () => {},
    transientStatusTimer: null,
    ttsApi: { cleanup() { ttsCleaned += 1 } },
    mic: { disableMediaSession() {}, cleanup() { micCleaned += 1 } },
    handleVoiceSettingsUpdate: () => {},
    window: { removeEventListener() {} },
  })
  const cleanupHelpers = script.statements.filter(statement =>
    ts.isFunctionDeclaration(statement)
    && ['detachEventSource', 'detachAllQueuedChatStreams', 'disconnectAllBufferStreams'].includes(statement.name!.text))
  vm.runInContext(transpile([...cleanupHelpers, onDestroyCall].map(s => s.getText(script)).join('\n')), ctx)
  destroyCb()
  assert.equal(ctx.isComponentMounted, false)
  assert.equal(ttsCleaned, 1, 'onDestroy must call ttsApi.cleanup()')
  assert.equal(micCleaned, 1)
  assert.equal(activityCleared, 1)
  assert.equal(openStream.closed, true)

  // Post-await toggleAssistantSpeech guard: unmounting while POST /api/voice-settings is in flight prevents prefetch/dispatch.
  let finishVoiceSave!: (res: Response) => void
  let prefetched = 0
  const f = fixture(false, {
    apiFetch: () => new Promise<Response>(resolve => { finishVoiceSave = resolve }),
    interruptAssistantSpeech: async () => {},
    ttsApi: { ensureAudioUnlocked: async () => true, prefetchVoiceResources() { prefetched += 1 }, cleanup() {} },
  })
  const toggling = f.state.toggleAssistantSpeech()
  f.state.isComponentMounted = false
  finishVoiceSave(Response.json({ success: true }))
  await toggling
  assert.equal(prefetched, 0, 'unmounted toggleAssistantSpeech must not prefetch voice resources')
  assert.match(
    chat,
    /async function speakMessageInBrowser\(content: string\): Promise<void> \{[\s\S]*?await ttsApi\.ensureAudioUnlocked\(\);[\s\S]*?if \(!isComponentMounted\) return;[\s\S]*?await interruptAssistantSpeech\('manual-stop'\);\s*if \(!isComponentMounted\) return;[\s\S]*?void ttsApi\.speak\(content\);/,
    'speakMessageInBrowser must guard ttsApi.speak(content) after awaits with isComponentMounted',
  )
  assert.match(
    chat,
    /<MessageList[\s\S]*?on:speakMessage=\{\(e\) => \{\s*void speakMessageInBrowser\(e\.detail\.content\);\s*\}\}/,
    'MessageList on:speakMessage must delegate to speakMessageInBrowser(e.detail.content)',
  )
})

test('voice direct send preserves unsent draft, terminal send tolerates missing terminalChat, and non-JSON errors use readJsonSafe', async () => {
  const f = chatFixture()
  f.state.input = 'Unsent typed draft'
  await f.state.submitMessage('Spoken voice transcript', true)
  assert.equal(f.state.input, 'Unsent typed draft', 'direct voice send must preserve unsent typed input')
  assert.equal(f.admitted[0].input.personaChat.message, 'Spoken voice transcript')

  // Missing terminalChat must not crash when sending to terminal target.
  const noTerminal = fixture(true, { terminalChat: undefined })
  vm.runInContext("composeTarget = 'terminal'", noTerminal.state); noTerminal.sync()
  noTerminal.state.input = 'hello codex'
  await noTerminal.state.sendMessage()
  assert.equal(noTerminal.state.input, 'hello codex', 'failed terminal send preserves draft')
  assert.ok(noTerminal.errors.some(msg => /not ready/i.test(msg)))

  // Non-JSON 502 HTML responses in stopRequest and handleValidate produce clean status errors without SyntaxError.
  f.state.apiFetch = async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })
  await f.state.stopRequest()
  assert.match(get(f.messages).at(-1)!.content, /Could not cancel task \(502\)/)
  await f.state.handleValidate('profile:memory/1.json', 'correct')
  assert.ok(f.errors.some(msg => /Failed to validate \(502\)/i.test(msg)))
})

test('submitMessage stops local audio without blocking on /api/tts-queue-interrupt, unlock, or duplicate activity pings', async () => {
  const interruptDecl = script.statements.find(statement =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === 'interruptAssistantSpeech')!
  assert.ok(interruptDecl, 'ChatInterface.svelte must declare interruptAssistantSpeech')

  const interruptedLocally: string[] = []
  let unlockCalls = 0
  let activitySignals = 0
  const requests: Array<{ url: string; body: any }> = []
  const f = fixture(false, {
    ttsApi: {
      interruptPlayback: (reason: string) => { interruptedLocally.push(reason) },
      // Deliberately never resolves to prove sendMessage does not block admission on WebAudio unlock.
      ensureAudioUnlocked: () => {
        unlockCalls += 1
        return new Promise<boolean>(() => {})
      },
      prefetchVoiceResources() {},
      cleanup() {},
    },
    activityApi: { signalActivity: () => { activitySignals += 1 } },
    apiFetch: async (url: string, options: any = {}) => {
      requests.push({ url, body: options.body ? JSON.parse(options.body) : undefined })
      if (url === '/api/unified-queue') {
        return Response.json({ success: true, task: { id: 'fast-accepted-1' } })
      }
      return Response.json({ success: true })
    },
  })
  vm.runInContext(transpile(interruptDecl.getText(script)), f.state)

  f.state.input = 'Hello, how are you?'
  await f.state.sendMessage()

  assert.deepEqual(interruptedLocally, ['interrupted'])
  assert.equal(unlockCalls, 1, 'submitMessage must trigger local WebAudio unlock without awaiting it')
  assert.equal(activitySignals, 0, 'submitMessage must not fire a duplicate activityApi.signalActivity()')
  assert.deepEqual(requests.map(r => r.url), ['/api/unified-queue'], 'submitMessage must only POST /api/unified-queue')
  assert.deepEqual(requests[0]!.body.input.personaChat, {
    message: 'Hello, how are you?',
    mode: 'conversation',
    sessionId: 'original-session',
  })

  // Non-user-input interruptions still notify /api/tts-queue-interrupt, and localOnly overrides work explicitly.
  requests.length = 0
  interruptedLocally.length = 0
  await f.state.interruptAssistantSpeech('barge-in')
  await f.state.interruptAssistantSpeech('manual-stop')
  await f.state.interruptAssistantSpeech('speech-disabled')
  await f.state.interruptAssistantSpeech('manual-stop', { localOnly: true })
  await f.state.interruptAssistantSpeech('user-input', { localOnly: false })

  assert.deepEqual(interruptedLocally, ['interrupted', 'interrupted', 'disabled', 'interrupted', 'interrupted'])
  assert.deepEqual(requests, [
    { url: '/api/tts-queue-interrupt', body: { reason: 'barge-in' } },
    { url: '/api/tts-queue-interrupt', body: { reason: 'manual-stop' } },
    { url: '/api/tts-queue-interrupt', body: { reason: 'speech-disabled' } },
    { url: '/api/tts-queue-interrupt', body: { reason: 'user-input' } },
  ])
})

test('speakMessageInBrowser replays in-tab across speechOutput modes, isolates robot speech, and guards locked/unmounted states', async () => {
  const interruptDecl = script.statements.find(statement =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === 'interruptAssistantSpeech')!
  assert.ok(interruptDecl, 'ChatInterface.svelte must declare interruptAssistantSpeech')

  function makeReplayHarness(initialOutput: 'browser' | 'body-control' | 'off') {
    const events: string[] = []
    const requests: Array<{ url: string; body: any }> = []
    let isExternalSpeaking = true
    let unlockedResult = true
    let unlockGate: (() => Promise<boolean>) | null = null
    let interruptFetchGate: (() => Promise<Response>) | null = null

    const f = fixture(false, {
      speechOutput: initialOutput,
      ttsEnabled: initialOutput !== 'off',
      ttsApi: {
        ensureAudioUnlocked: async () => {
          events.push('ensureAudioUnlocked')
          if (unlockGate) return unlockGate()
          return unlockedResult
        },
        stopActiveAudio: (reason?: string) => { events.push(`stopActiveAudio:${reason}`) },
        cancelInFlightTts: (reason?: string) => { events.push(`cancelInFlightTts:${reason}`) },
        interruptPlayback: (reason?: string) => {
          events.push(`interruptPlayback:${reason}`)
          isExternalSpeaking = false
        },
        speak: async (text: string) => {
          events.push(`speak:${text}`)
          return 'completed'
        },
        prefetchVoiceResources() {},
        cleanup() {},
      },
      apiFetch: async (url: string, options: any = {}) => {
        const body = options.body ? JSON.parse(options.body) : undefined
        events.push(`fetch:${url}`)
        requests.push({ url, body })
        if (interruptFetchGate && url === '/api/tts-queue-interrupt') {
          return interruptFetchGate()
        }
        return Response.json({ success: true })
      },
    })
    vm.runInContext(transpile(interruptDecl.getText(script)), f.state)

    return {
      f,
      events,
      requests,
      getExternalSpeaking: () => isExternalSpeaking,
      setUnlocked: (val: boolean) => { unlockedResult = val },
      setUnlockGate: (fn: (() => Promise<boolean>) | null) => { unlockGate = fn },
      setInterruptFetchGate: (fn: (() => Promise<Response>) | null) => { interruptFetchGate = fn },
    }
  }

  // (a) body-control and off modes: plays locally, stops local browser audio only, never touches queue interrupt or external speaking state.
  for (const mode of ['body-control', 'off'] as const) {
    const h = makeReplayHarness(mode)
    await h.f.state.speakMessageInBrowser(`Replay while ${mode}`)
    assert.deepEqual(h.events, [
      'ensureAudioUnlocked',
      'stopActiveAudio:interrupted',
      'cancelInFlightTts:interrupted',
      `speak:Replay while ${mode}`,
    ], `${mode} mode must stop local audio and play in-tab without interruptPlayback or queue interrupt`)
    assert.deepEqual(h.requests, [], `${mode} mode must not POST /api/tts-queue-interrupt`)
    assert.equal(h.getExternalSpeaking(), true, `${mode} mode must not clear isExternalSpeaking`)
    assert.deepEqual(h.f.errors, [])
  }

  // (b) browser mode: interrupts browser queue before calling ttsApi.speak(content).
  {
    const h = makeReplayHarness('browser')
    await h.f.state.speakMessageInBrowser('Replay in browser mode')
    assert.deepEqual(h.events, [
      'ensureAudioUnlocked',
      'interruptPlayback:interrupted',
      'fetch:/api/tts-queue-interrupt',
      'speak:Replay in browser mode',
    ])
    assert.deepEqual(h.requests, [
      { url: '/api/tts-queue-interrupt', body: { reason: 'manual-stop' } },
    ])
  }

  // (c) ensureAudioUnlocked() resolves false: shows transient prompt and never interrupts or speaks.
  {
    const h = makeReplayHarness('browser')
    h.setUnlocked(false)
    await h.f.state.speakMessageInBrowser('Blocked by autoplay')
    assert.deepEqual(h.events, ['ensureAudioUnlocked'])
    assert.deepEqual(h.requests, [])
    assert.deepEqual(h.f.errors, ['Browser audio could not start. Click Speak again.'])
  }

  // (d1) unmounted while ensureAudioUnlocked() is pending: aborts cleanly without speaking or erroring.
  {
    const h = makeReplayHarness('body-control')
    let finishUnlock!: (unlocked: boolean) => void
    h.setUnlockGate(() => new Promise<boolean>(resolve => { finishUnlock = resolve }))
    const pending = h.f.state.speakMessageInBrowser('Unmounted during unlock')
    h.f.state.isComponentMounted = false
    finishUnlock(true)
    await pending
    assert.deepEqual(h.events, ['ensureAudioUnlocked'])
    assert.deepEqual(h.requests, [])
    assert.deepEqual(h.f.errors, [])
  }

  // (d2) unmounted while interruptAssistantSpeech('manual-stop') is awaiting /api/tts-queue-interrupt in browser mode: aborts cleanly without speaking.
  {
    const h = makeReplayHarness('browser')
    let finishInterrupt!: (res: Response) => void
    h.setInterruptFetchGate(() => new Promise<Response>(resolve => { finishInterrupt = resolve }))
    const pending = h.f.state.speakMessageInBrowser('Unmounted during interrupt')
    while (!finishInterrupt) await Promise.resolve()
    h.f.state.isComponentMounted = false
    finishInterrupt(Response.json({ success: true }))
    await pending
    assert.deepEqual(h.events, [
      'ensureAudioUnlocked',
      'interruptPlayback:interrupted',
      'fetch:/api/tts-queue-interrupt',
    ])
    assert.equal(h.events.some(event => event.startsWith('speak:')), false)
  }
})
