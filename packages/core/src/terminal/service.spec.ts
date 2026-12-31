import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import * as pty from 'node-pty'

const repo = fileURLToPath(new URL('../../../../', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-terminal-service-'))
process.env.METAHUMAN_ROOT = root
fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
fs.copyFileSync(path.join(repo, 'agents_big_brother'), path.join(root, 'agents_big_brother'))
fs.mkdirSync(path.join(root, 'etc/cognitive-graphs'), { recursive: true })
fs.copyFileSync(path.join(repo, 'etc/cognitive-graphs/big-brother-tool-mode.json'), path.join(root, 'etc/cognitive-graphs/big-brother-tool-mode.json'))
const coordinatorAdmissions: any[] = []
const coordinator = http.createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  coordinatorAdmissions.push(JSON.parse(body))
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ task: { id: `bb-task-${coordinatorAdmissions.length}` } }))
})
await new Promise<void>(resolve => coordinator.listen(0, '127.0.0.1', resolve))
process.env.MH_WORK_COORDINATOR_URL = `http://127.0.0.1:${(coordinator.address() as import('node:net').AddressInfo).port}`
const tokenPath = path.join(root, 'logs/run/queue/service-token')
fs.mkdirSync(path.dirname(tokenPath), { recursive: true })
fs.writeFileSync(tokenPath, 'fixture-terminal-coordinator')
fs.writeFileSync(path.join(root, 'codex-calls.jsonl'), '')
fs.writeFileSync(path.join(root, 'etc', 'agents.json'), JSON.stringify({ agents: {} }))
const executable = path.join(root, 'provider.cjs')
fs.writeFileSync(executable, `#!/usr/bin/env node
let prompt = '';
if (process.argv.includes('app-server')) {
  const messages=[];
  require('readline').createInterface({input:process.stdin}).on('line', line=>{
    const message=JSON.parse(line);messages.push(message);
    const reply = result => console.log(JSON.stringify({id:message.id,result}));
    if(message.method==='initialize') reply({userAgent:'fixture'});
    if(message.method==='thread/start') reply({thread:{id:'fixture-native-thread'}});
    if(message.method==='thread/inject_items') reply({});
    if(message.method==='turn/start') {
      require('fs').appendFileSync(${JSON.stringify(path.join(root, 'codex-calls.jsonl'))}, JSON.stringify({args:process.argv.slice(2),messages})+'\\n');
      reply({turn:{id:'native-turn',status:'inProgress',items:[]}});
      const item={type:'agentMessage',id:'native-answer',phase:'final_answer',text:'{"reply":"native model result"}'};
      console.log(JSON.stringify({method:'item/agentMessage/delta',params:{threadId:'fixture-native-thread',turnId:'native-turn',itemId:item.id,delta:item.text}}));
      console.log(JSON.stringify({method:'item/completed',params:{threadId:'fixture-native-thread',turnId:'native-turn',item}}));
      console.log(JSON.stringify({method:'turn/completed',params:{threadId:'fixture-native-thread',turn:{id:'native-turn',status:'completed',items:[item]}}}));
    }
  });
} else {
process.stdin.setEncoding('utf8');
process.stdin.on('data', data => prompt += data);
process.stdin.on('end', () => {
  if (process.argv.includes('exec')) {
    require('fs').appendFileSync(${JSON.stringify(path.join(root, 'codex-calls.jsonl'))}, JSON.stringify({args:process.argv.slice(2),prompt})+'\\n');
    console.log(JSON.stringify({type:'thread.started',thread_id:'fixture-diagnostic-thread'}));
    if (prompt.includes('hold-diagnostic')) return setInterval(() => {}, 1000);
    return setTimeout(() => {
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'diagnostic fixture result'}}));
      process.exit(prompt.includes('fail-diagnostic') ? 1 : 0);
    }, 150);
  }
  console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'fixture response'}]}}));
  if (prompt.includes('wait')) setInterval(() => {}, 1000);
});
}
`, { mode: 0o700 })
const desktopBin = path.join(root, 'desktop-bin')
fs.mkdirSync(desktopBin)
fs.writeFileSync(path.join(desktopBin, 'x-terminal-emulator'), `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(path.join(root, 'desktop-calls.jsonl'))}, JSON.stringify(process.argv.slice(2))+'\\n');
fs.appendFileSync(${JSON.stringify(path.join(root, 'desktop-tokens.jsonl'))}, JSON.stringify({ id: process.argv[process.argv.length - 1], token: process.env.MH_TERMINAL_VIEWER_TOKEN || null })+'\\n');
if (fs.existsSync(${JSON.stringify(path.join(root, 'desktop-exit-zero.flag'))})) process.exit(0);
process.on('SIGUSR1', () => { process.stderr.write('fixture desktop failed\\n'); process.exit(23); });
setInterval(() => {}, 1000);
`, { mode: 0o700 })
fs.writeFileSync(path.join(root, 'etc', 'tool-executor.json'), JSON.stringify({ backends: {
  'claude-code': { enabled: true, command: executable, args: [], timeout: 15000 },
  codex: { enabled: true, command: executable, args: [], timeout: 15000 },
} }))
fs.writeFileSync(path.join(root, 'etc', 'services.json'), JSON.stringify({ services: { terminal: {
  id: 'terminal', enabled: true, type: 'manual', agentPath: 'services/terminal.ts', startOnSystemBoot: false, autoRestart: false,
} } }))
fs.mkdirSync(path.join(root, 'brain', 'services'), { recursive: true })
fs.writeFileSync(path.join(root, 'brain', 'services', 'terminal.ts'), "export { runTerminalService as default } from '@metahuman/core/terminal/service'\n")
fs.symlinkSync(path.join(repo, 'packages'), path.join(root, 'packages'), 'dir')
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'node_modules'), 'dir')
const client = await import('./client.js')
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { terminalDirectory, terminalServiceToken, terminalSocket, terminalReceipts } = await import('./paths.js')
const { defaultAgentCatalogEntry } = await import('../agents/agent-monitor-descriptors.js')
const script = path.join(root, 'run.mjs')
fs.writeFileSync(script, `import { eventBus } from ${JSON.stringify(new URL('../infrastructure/event-bus/client.ts', import.meta.url).href)}; eventBus.disconnect(); const { runTerminalService } = await import(${JSON.stringify(new URL('./service.ts', import.meta.url).href)}); await runTerminalService();`)
let service: ReturnType<typeof spawn> | undefined
let diagnostics = ''
const env: NodeJS.ProcessEnv = { ...process.env, SHELL: '/bin/bash', PATH: `${desktopBin}:${process.env.PATH}` }
delete env.NODE_TEST_CONTEXT
async function eventually(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 7000
  while (Date.now() < deadline) { if (await check()) return; await delay(25) }
  assert.fail(`Service evidence timed out: ${diagnostics}`)
}
async function launch() {
  service = spawn(process.execPath, ['--import', 'tsx', script], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] })
  service.stdout!.on('data', chunk => diagnostics += chunk)
  service.stderr!.on('data', chunk => diagnostics += chunk)
  service.on('error', error => { diagnostics += error.message })
  await eventually(async () => (await client.getTerminalState()).status === 'running')
}
async function waitForExit() { await eventually(() => service?.exitCode !== null || service?.signalCode !== null) }
function terminalAudit(event: string, sessionId: string) {
  const directory = path.join(root, 'logs', 'audit')
  return fs.readdirSync(directory).flatMap(file => fs.readFileSync(path.join(directory, file), 'utf8').trim().split('\n'))
    .map(line => JSON.parse(line)).filter(entry => entry.event === event && entry.details?.sessionId === sessionId)
}

test.after(async () => {
  try {
    await client.stopTerminalService()
  } finally {
    if (service?.exitCode === null && service.signalCode === null) { service.kill('SIGTERM'); await waitForExit() }
    await new Promise<void>(resolve => coordinator.close(() => resolve()))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('service is off on import and catalog registration is on-demand', async () => {
  assert.deepEqual(await client.getTerminalState(), { status: 'stopped', sessions: [] })
  const registration = defaultAgentCatalogEntry('terminal', 'service')
  assert.equal(registration.startOnSystemBoot, false)
  assert.equal(registration.autoRestart, false)
  await assert.rejects(client.terminalCall('/create', { kind: 'shell' }), /Terminal agent is stopped/)
  assert.equal(fs.existsSync(terminalSocket), false)
})

test('private service retains coding agent session across stream disconnects and preserves screen order', async () => {
  await launch()
  assert.equal(fs.statSync(terminalDirectory).mode & 0o777, 0o700)
  assert.equal(fs.statSync(terminalSocket).mode & 0o777, 0o600)
  assert.equal(fs.statSync(terminalServiceToken).mode & 0o777, 0o600)
  assert.deepEqual((await client.getTerminalState()).sessions, [])
  const run = await client.executeBigBrotherTool({ prompt: 'reconnected-screen', data: { check: 'reconnected-screen' }, reasoning: false, username: 'chat-fixture', toolTaskId: 'reconnect-task' })
  assert.equal(run.success, true)
  const session = (await client.getTerminalState()).sessions.find(s => s.username === 'chat-fixture')!
  const first = await client.terminalRequest(`/events?id=${session.id}`)
  first.destroy()
  await delay(100)
  const second = await client.terminalRequest(`/events?id=${session.id}`)
  second.setEncoding('utf8')
  let data = ''
  for await (const chunk of second) { data += chunk; if (data.includes('"type":"screen"')) break }
  second.destroy()
  assert.match(data, /"type":"screen"/)
  assert.equal((await client.getTerminalState()).sessions.length, 1)
  await client.terminalCall('/close', { id: session.id })
  assert.deepEqual((await client.getTerminalState()).sessions, [])
})

test('provider calls overlap with independent results and targeted cancellation', async () => {
  const work = client.executeInBigBrotherSession('claude-code', 'wait')
  await eventually(async () => (await client.getBigBrotherSessionState()).processRunning)
  const first = (await client.getBigBrotherSessionState()).id!
  const visibility = await client.terminalRequest('/events')
  visibility.destroy()
  const second = await client.executeInBigBrotherSession('codex', 'second')
  assert.equal(second.success, true, second.error)
  assert.equal(second.output, 'diagnostic fixture result')
  assert.equal((await client.getBigBrotherSessionState()).id, first)
  assert.equal((await client.getBigBrotherSessionState()).processRunning, true)
  const third = client.executeInBigBrotherSession('claude-code', 'wait-third')
  await eventually(async () => (await client.getTerminalState()).sessions.filter(s => s.phase === 'running').length === 2)
  await client.terminalCall('/close', { id: first })
  assert.equal((await client.getBigBrotherSessionState()).processRunning, true, 'closing one call does not cancel its sibling')
  await client.stopBigBrotherSession()
  const result = await work
  assert.equal(result.success, false)
  assert.match(result.error || '', /closed/)
  assert.equal((await third).success, false)
  assert.deepEqual((await client.getTerminalState()).sessions, [])
  assert.deepEqual(fs.readdirSync(terminalReceipts), [])
})

test('graph messages retain native roles through the private terminal service and return final JSON', async () => {
  const chunks: string[] = []
  const result = await client.executeInBigBrotherSession('codex', '', {
    modelRequest: { messages: [
      { role: 'system', content: 'Original graph instructions' },
      { role: 'user', content: 'Previous request' },
      { role: 'assistant', content: 'Previous reply' },
      { role: 'user', content: 'Current request' },
    ], contextWindow: 872000 }, enableThinking: false, onChunk: text => chunks.push(text),
  })
  assert.equal(result.success, true, result.error)
  assert.deepEqual(JSON.parse(result.output), { reply: 'native model result' })
  assert.ok(chunks.join('').includes('native model result'))
  const call = JSON.parse(fs.readFileSync(path.join(root, 'codex-calls.jsonl'), 'utf8').trim().split('\n').at(-1)!)
  assert.equal(call.args[0], 'app-server')
  assert.ok(call.args.includes('model_context_window=872000'))
  assert.equal(call.messages.find((message: any) => message.method === 'thread/start').params.baseInstructions, 'Original graph instructions')
  assert.deepEqual(call.messages.find((message: any) => message.method === 'thread/inject_items').params.items.map((item: any) => item.role), ['user', 'assistant', 'user'])
  assert.deepEqual(call.messages.at(-1).params.input, [])
  assert.equal(call.messages.at(-1).params.effort, 'none')
  assert.deepEqual(fs.readdirSync(terminalReceipts), [])
  await client.stopBigBrotherSession()
})

test('stream authentication is revoked after logout without terminating the Codex session', async () => {
  const { createSession, deleteSession } = await import('../auth/sessions.js')
  const { handleTerminalEvents } = await import('../api/handlers/terminal.js')
  const auth = createSession('terminal-test-owner', 'owner')
  await client.executeBigBrotherTool({ prompt: 'reconnected-screen', data: {}, reasoning: false, username: 'terminal-test-owner', toolTaskId: 'auth-revoke-1' })
  const terminal = (await client.getTerminalState()).sessions.find(s => s.username === 'terminal-test-owner')!
  const abort = new AbortController()
  const response = await handleTerminalEvents({ path: '/api/terminal/events', method: 'GET',
    user: { userId: auth.userId, username: 'terminal-test-owner', role: 'owner', isAuthenticated: true },
    sessionId: auth.id, query: { id: terminal.id }, signal: abort.signal })
  assert.equal(response.status, 200)
  const iterator = response.stream![Symbol.asyncIterator]()
  await iterator.next()
  deleteSession(auth.id)
  await client.terminalCall('/diagnostic-input', { id: terminal.id, message: 'revoked-session-check' })
  const next = await iterator.next()
  assert.match(next.value || '', /access expired/)
  assert.equal((await iterator.next()).done, true)
  assert.equal((await client.getTerminalState()).sessions.some(item => item.id === terminal.id), true)
  await client.terminalCall('/close', { id: terminal.id })
})

test('provider completes without a browser and cancellation/timeout keep the sole owner', async () => {
  const result = await client.executeInBigBrotherSession('claude-code', 'complete')
  assert.equal(result.success, true, result.error)
  assert.equal(result.output, 'fixture response')
  const timed = await client.executeInBigBrotherSession('claude-code', 'wait', { timeout: 100 })
  assert.equal(timed.success, false)
  assert.match(timed.error || '', /Timed out/)
  const abort = new AbortController()
  const work = client.executeInBigBrotherSession('claude-code', 'wait', { signal: abort.signal })
  const rejected = assert.rejects(work, /aborted/)
  await eventually(async () => (await client.getBigBrotherSessionState()).processRunning)
  abort.abort()
  await rejected
  await eventually(async () => !(await client.getBigBrotherSessionState()).processRunning)
  await client.stopBigBrotherSession()
})

test('SIGTERM stops children, restart starts empty, and explicit stop exits', async () => {
  void client.executeBigBrotherTool({ prompt: 'hold', data: 'hold-diagnostic', reasoning: false, username: 'chat-fixture', toolTaskId: 'hold-sigterm' }).catch(() => {})
  await eventually(async () => (await client.getTerminalState()).sessions.some(s => s.phase === 'running'))
  service!.kill('SIGTERM')
  await waitForExit()
  assert.deepEqual(fs.readdirSync(terminalReceipts), [])
  assert.equal((await client.getTerminalState()).status, 'stopped')
  await launch()
  assert.deepEqual((await client.getTerminalState()).sessions, [])
  await client.stopTerminalService()
  await waitForExit()
  assert.equal(fs.existsSync(terminalSocket), false)
  assert.equal(fs.existsSync(terminalServiceToken), false)
})

test('offline stop recovers the saved sessions after the agent is killed', async () => {
  await launch()
  void client.executeBigBrotherTool({ prompt: 'hold', data: 'hold-diagnostic', reasoning: false, username: 'chat-fixture', toolTaskId: 'hold-sigkill' }).catch(() => {})
  await eventually(async () => fs.readdirSync(terminalReceipts).length > 0)
  service!.kill('SIGKILL')
  await waitForExit()
  assert.ok(fs.readdirSync(terminalReceipts).length > 0)
  await client.stopTerminalService()
  assert.deepEqual(fs.readdirSync(terminalReceipts), [])
  assert.equal(fs.existsSync(terminalSocket), false)
  assert.equal(fs.existsSync(terminalServiceToken), false)
})

test('missing provider executable returns a failure and releases admission without an unhandled error', async () => {
  await launch()
  fs.renameSync(executable, `${executable}.saved`)
  try {
    const result = await client.executeInBigBrotherSession('claude-code', 'complete')
    assert.equal(result.success, false)
    assert.match(result.error || '', /ENOENT/)
    await client.stopBigBrotherSession()
  } finally { fs.renameSync(`${executable}.saved`, executable) }
  assert.equal((await client.executeInBigBrotherSession('claude-code', 'complete')).success, true)
  await client.stopTerminalService()
  await waitForExit()
})

test('Agent Monitor launcher starts the same service and stop removes its registry ownership', async () => {
  const state = await client.startTerminalService('test')
  assert.equal(state.status, 'running')
  await client.stopTerminalService()
  await eventually(() => !fs.existsSync(terminalSocket))
  const { isAgentRunning } = await import('../agents/agent-monitor-registry.js')
  assert.equal(isAgentRunning('terminal'), false)
})

test('Big Brother starts the canonical service on demand and works again after a service stop', async () => {
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await client.getTerminalState()).status, 'stopped');
    const result = await client.executeInBigBrotherSession('claude-code', 'complete');
    assert.equal(result.success, true, result.error);
    assert.equal(result.output, 'fixture response');
    assert.equal((await client.getTerminalState()).status, 'running');
    await client.stopTerminalService();
  }
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(client.executeInBigBrotherSession('claude-code', 'complete', { signal: abort.signal }), /aborted/);
  assert.equal((await client.getTerminalState()).status, 'stopped');
});

test('code review resolves current trust at the Terminal owner and leaves manual sessions independent', async t => {
  await launch()
  t.after(async () => { await client.stopTerminalService(); await waitForExit() })
  const persona = path.join(root, 'profiles', 'fixture', 'persona')
  fs.mkdirSync(persona, { recursive: true })
  const rules = path.join(persona, 'decision-rules.json')
  const previous = fs.existsSync(rules) ? fs.readFileSync(rules, 'utf8') : undefined
  const previousCalls = fs.readFileSync(path.join(root, 'codex-calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length
  try {
    for (const trustLevel of ['observe', 'adaptive_auto']) {
      fs.writeFileSync(rules, JSON.stringify({ trustLevel }))
      const result = await client.executeBigBrotherTool({ username: 'fixture', reasoning: true, prompt: 'Review fixture',
        data: { repairAuthorization: { canRepair: true } }, toolTaskId: `review-${trustLevel}`,
        codeReview: { executionId: `review-${trustLevel}`, issueIds: ['issue-fixture'] } })
      assert.equal((result.metadata.repairAuthorization as { canRepair: boolean }).canRepair, trustLevel === 'adaptive_auto')
    }
    const calls = fs.readFileSync(path.join(root, 'codex-calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).slice(previousCalls).map(line => JSON.parse(line))
    assert.equal(calls.length, 2)
    assert.equal(calls[0].args.includes('--dangerously-bypass-approvals-and-sandbox'), false)
    assert.equal(calls[0].args[calls[0].args.indexOf('--sandbox') + 1], 'read-only')
    assert.equal(calls[1].args.includes('--dangerously-bypass-approvals-and-sandbox'), true)
    assert.match(calls[0].prompt, /Diagnostic reference locations/)
    assert.match(calls[0].prompt, /"canRepair": false/)
  } finally {
    if (previous !== undefined) fs.writeFileSync(rules, previous)
    else fs.rmSync(rules, { force: true })
  }
})

test('tool work returns Codex output through a single desktop session, retains styled snapshots and supports operator follow-ups', async t => {
  await launch()
  t.after(async () => { await client.stopTerminalService(); await waitForExit() })
  for (const session of (await client.getTerminalState()).sessions) await client.terminalCall('/close', { id: session.id })
  const first = await client.executeBigBrotherTool({ prompt: 'fixture tool', data: { request: 'Inspect the fixture' },
    username: 'fixture', toolTaskId: 'tool-one', model: 'fixture-tool-model', reasoning: true })
  assert.equal(first.success, true)
  assert.equal(first.output, 'diagnostic fixture result')
  const state = await client.getTerminalState()
  const tool = state.sessions.find(s => s.mode === 'tool' && s.title === 'Big Brother Tools')!
  assert.ok(tool)
  assert.equal(tool.username, 'fixture')
  const calls = fs.readFileSync(path.join(root, 'codex-calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const execution = calls.slice().reverse().find(call => call.prompt.includes('tool-one'))
  assert.equal(execution.args.includes('resume'), false, 'Tool work cannot inherit an unrelated chat thread')
  assert.ok(execution.args.includes('--dangerously-bypass-approvals-and-sandbox'))
  assert.ok(execution.args.includes('model_reasoning_effort="high"'))
  assert.equal(execution.args[execution.args.indexOf('--model') + 1], 'fixture-tool-model')
  assert.equal(execution.prompt.includes('repairLog'), false)
  const toolEnvelope = JSON.parse(execution.prompt.slice(execution.prompt.indexOf('{\n')))
  assert.deepEqual(toolEnvelope.sessionContext, { sessionId: tool.id, username: 'fixture' })

  // Verify styled snapshot and operator follow-up on the tool session resume the exact thread.
  const screen = await client.terminalRequest(`/events?id=${tool.id}`)
  screen.setEncoding('utf8')
  let frames = ''
  try {
    for await (const chunk of screen) {
      frames += chunk
      if (frames.includes('"type":"screen"') && frames.endsWith('\n\n')) break
    }
  } finally { screen.destroy() }
  const snapshot = frames.split('\n\n').filter(frame => frame.startsWith('data: '))
    .map(frame => JSON.parse(frame.slice(6))).find(event => event.type === 'screen')
  assert.match(snapshot.data, /\x1b\[/, 'Connected viewers receive styled output')
  assert.match(snapshot.data, /diagnostic fixture result/)

  const followup = await client.terminalCall<{ submissionId: string }>('/diagnostic-input', { id: tool.id, message: 'operator followup' })
  await eventually(async () => {
    const current = (await client.getTerminalState()).sessions.find(s => s.id === tool.id)
    return current?.phase === 'completed' && current.diagnostic?.submissionId === followup.submissionId
  })
  const latestCall = JSON.parse(fs.readFileSync(path.join(root, 'codex-calls.jsonl'), 'utf8').trim().split('\n').at(-1)!)
  assert.ok(latestCall.args.includes('resume'))
  assert.equal(latestCall.args[latestCall.args.indexOf('resume') + 1], 'fixture-diagnostic-thread')
  assert.match(latestCall.prompt, /operator followup/)

  const failed = await client.executeBigBrotherTool({ prompt: 'fixture tool', data: 'fail-diagnostic', reasoning: false, toolTaskId: 'tool-two' })
  assert.equal(failed.success, false)
  assert.ok(failed.error)
  for (const session of (await client.getTerminalState()).sessions) await client.terminalCall('/close', { id: session.id })
})

test('closing the tool terminal settles its waiting caller and cancels owned work', async t => {
  await launch()
  t.after(async () => { await client.stopTerminalService(); await waitForExit() })
  const work = client.executeBigBrotherTool({ prompt: 'fixture tool', data: 'hold-diagnostic', reasoning: true, toolTaskId: 'tool-cancel' })
  await eventually(async () => (await client.getTerminalState()).sessions.some(s => s.title === 'Big Brother Tools' && s.phase === 'running'))
  const session = (await client.getTerminalState()).sessions.find(s => s.title === 'Big Brother Tools')!
  await client.terminalCall('/close', { id: session.id })
  const result = await work
  assert.equal(result.success, false)
  assert.match(result.error || '', /closed/)
})

test('native terminal viewer keeps tool work alive across ordinary model calls and closes its own work', async t => {
  await launch()
  const work = client.executeBigBrotherTool({ prompt: 'fixture tool', data: 'hold-diagnostic', reasoning: true, toolTaskId: 'native-viewer' })
  await eventually(async () => (await client.getTerminalState()).sessions.some(s => s.title === 'Big Brother Tools' && s.phase === 'running'))
  const session = (await client.getTerminalState()).sessions.find(s => s.title === 'Big Brother Tools')!
  const viewer = pty.spawn(path.join(repo, 'bin', 'mh'), ['terminal', 'view', session.id], {
    cwd: repo, env: env as Record<string, string>, cols: 100, rows: 30, name: 'xterm-256color',
  })
  let output = ''
  let viewerExit: number | undefined
  viewer.onData(chunk => { output += chunk })
  viewer.onExit(({ exitCode }) => { viewerExit = exitCode })
  t.after(async () => {
    if (viewerExit === undefined) viewer.kill('SIGTERM')
    await client.stopTerminalService()
    await work
    await waitForExit()
  })
  await eventually(() => output.includes('Big Brother · Codex') || viewerExit !== undefined)
  assert.equal(viewerExit, undefined, output)
  for (let iteration = 0; iteration < 3; iteration++) {
    const replies = await Promise.all([
      client.executeInBigBrotherSession('claude-code', 'complete'),
      client.executeInBigBrotherSession('claude-code', 'complete'),
    ])
    assert.ok(replies.every(reply => reply.success))
    await client.stopBigBrotherSession()
    assert.equal((await client.getTerminalState()).sessions.find(s => s.id === session.id)?.phase, 'running', output)
  }
  assert.equal(viewerExit, undefined, output)
  assert.equal((await client.getTerminalState()).sessions.find(s => s.id === session.id)?.phase, 'running', output)
  viewer.write('\x04')
  const result = await work
  assert.equal(result.success, false)
  assert.match(result.error || '', /diagnostic terminal closed/)
  await eventually(() => viewerExit !== undefined)
  await eventually(async () => !(await client.getTerminalState()).sessions.some(s => s.id === session.id))
  assert.deepEqual(fs.readdirSync(terminalReceipts), [])
  const closures = terminalAudit('big_brother_terminal_view_closed', session.id)
  assert.equal(closures.length, 1)
  assert.equal(closures[0].details.cause, 'input_closed')
  assert.equal(closures[0].details.viewerPid > 0, true)
})

test('desktop failure preserves its actual exit evidence after tool session removal', async t => {
  await launch()
  t.after(async () => { await client.stopTerminalService(); await waitForExit() })
  for (const signal of ['SIGUSR1', 'SIGTERM'] as const) {
    const taskId = 'desktop-exit-' + signal
    const work = client.executeBigBrotherTool({ prompt: 'fixture tool', data: 'hold-diagnostic', reasoning: true, toolTaskId: taskId })
    await eventually(async () => (await client.getTerminalState()).sessions.some(s => s.title === 'Big Brother Tools' && s.phase === 'running'))
    const session = (await client.getTerminalState()).sessions.find(s => s.title === 'Big Brother Tools')!
    await eventually(() => fs.readFileSync(path.join(root, 'codex-calls.jsonl'), 'utf8').includes(taskId))
    const desktopPid = fs.readdirSync(terminalReceipts).map(file => Number(path.basename(file, '.json')))
      .find(pid => fs.existsSync('/proc/' + pid + '/cmdline') && fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').includes(path.join(desktopBin, 'x-terminal-emulator')))
    assert.ok(desktopPid)
    process.kill(desktopPid, signal)
    const result = await work
    assert.equal(result.success, false)
    assert.match(result.error || '', /diagnostic terminal closed/)
    await eventually(async () => !(await client.getTerminalState()).sessions.some(s => s.id === session.id))
    const exits = terminalAudit('big_brother_desktop_exited', session.id)
    assert.equal(exits.length, 1)
    assert.equal(exits[0].details.taskId, taskId)
    assert.equal(exits[0].details.ownerClosing, false)
    assert.equal(exits[0].details.exitCode, signal === 'SIGUSR1' ? 23 : null)
    assert.equal(exits[0].details.signal, signal === 'SIGTERM' ? 'SIGTERM' : null)
    if (signal === 'SIGUSR1') assert.match(exits[0].details.stderr, /fixture desktop failed/)
    assert.deepEqual(fs.readdirSync(terminalReceipts), [])
  }
})

test('viewer reports signal, stream failure and stream end without changing its close request', async () => {
  fs.mkdirSync(path.dirname(terminalSocket), { recursive: true })
  for (const cause of ['signal', 'viewer_error', 'stream_ended'] as const) {
    const id = 'viewer-' + cause
    let stream: http.ServerResponse | undefined
    let closes = 0
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/events')) {
        stream = res
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write('data: ' + JSON.stringify({ type: 'state', state: {
          status: 'running', sessions: [{ id, phase: 'running', diagnostic: { pending: 0 } }],
        } }) + '\n\n')
      } else if (req.url === '/close') {
        closes++
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"success":true}')
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise<void>(resolve => server.listen(terminalSocket, resolve))
    const viewer = spawn(process.execPath, ['--import', 'tsx', path.join(repo, 'packages/cli/src/entry.ts'), 'terminal', 'view', id], {
      cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'],
    })
    let output = ''
    viewer.stdout.on('data', chunk => { output += chunk })
    viewer.stderr.on('data', chunk => { output += chunk })
    try {
      await eventually(() => output.includes('running · 0 queued') || viewer.exitCode !== null)
      assert.equal(viewer.exitCode, null, output)
      if (cause === 'signal') viewer.kill('SIGHUP')
      else if (cause === 'viewer_error') stream!.destroy()
      else stream!.end()
      await eventually(() => viewer.exitCode !== null)
      assert.equal(closes, 1, output)
      const entries = terminalAudit('big_brother_terminal_view_closed', id)
      assert.equal(entries.length, 1)
      assert.equal(entries[0].details.cause, cause)
      if (cause === 'signal') assert.equal(entries[0].details.signal, 'SIGHUP')
      if (cause === 'viewer_error') {
        assert.equal(entries[0].details.errorCode, 'ECONNRESET')
        assert.ok(entries[0].details.error)
      }
    } finally {
      if (viewer.exitCode === null && viewer.signalCode === null) viewer.kill('SIGTERM')
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
})

test('tool caller disconnection retains the abort cause and cleans up only its session', async t => {
  await launch()
  t.after(async () => { await client.stopTerminalService(); await waitForExit() })
  const abort = new AbortController()
  const work = client.executeBigBrotherTool({ prompt: 'fixture tool', data: 'hold-diagnostic', reasoning: true, toolTaskId: 'caller-disconnect' }, abort.signal)
  await eventually(async () => (await client.getTerminalState()).sessions.some(s => s.title === 'Big Brother Tools' && s.phase === 'running'))
  const session = (await client.getTerminalState()).sessions.find(s => s.title === 'Big Brother Tools')!
  abort.abort(new Error('fixture caller cancelled'))
  await assert.rejects(work, /aborted|cancelled/)
  await eventually(async () => !(await client.getTerminalState()).sessions.some(s => s.id === session.id))
  const cancellations = terminalAudit('big_brother_tool_request_cancelled', session.id)
  assert.equal(cancellations.length, 1)
  assert.equal(cancellations[0].details.taskId, 'caller-disconnect')
  assert.equal(cancellations[0].details.reason, 'Terminal request disconnected')
  assert.deepEqual(fs.readdirSync(terminalReceipts), [])
})

test('direct /api/terminal/message routes to the single Big Brother coding agent session, writes user message to conversation buffer, and removes legacy /message daemon route', async t => {
  await launch()
  t.after(async () => { await client.stopTerminalService(); await waitForExit() })
  const { handleTerminalMessage, handleTerminalState } = await import('../api/handlers/terminal.js')
  const { loadBufferForUser } = await import('../buffers/conversation-buffer.js')
  const username = 'chat-owner'
  const user = { userId: username, username, role: 'owner' as const, isAuthenticated: true }

  // Open the user's single Big Brother Tools session first via executeBigBrotherTool
  const initialTool = await client.executeBigBrotherTool({
    username,
    prompt: 'fixture tool',
    data: { request: 'initial delegated check' },
    reasoning: false,
    toolTaskId: 'initial-bb-session',
  })
  assert.equal(initialTool.success, true)
  const existingSession = (await client.getTerminalState()).sessions.find(s => s.username === username)!
  assert.ok(existingSession)
  assert.equal(existingSession.mode, 'tool')

  const desktopBefore = fs.readFileSync(path.join(root, 'desktop-calls.jsonl'), 'utf8').trim().split('\n').length
  const admissionsBefore = coordinatorAdmissions.length
  const sent = await handleTerminalMessage({
    path: '/api/terminal/message',
    method: 'POST',
    user,
    body: { message: 'direct terminal coding request\nwith multiline detail', sessionId: 'chat-sess-1' },
  })
  assert.equal(sent.status, 200)
  assert.equal((sent.data as any).sessionId, existingSession.id, 'Direct Terminal message must target the existing Big Brother session without opening a second window')
  assert.equal(fs.readFileSync(path.join(root, 'desktop-calls.jsonl'), 'utf8').trim().split('\n').length, desktopBefore)

  const termMessages = loadBufferForUser(username, 'terminal').messages
  assert.ok(
    termMessages.some(
      m => m.role === 'user'
        && m.content === 'direct terminal coding request\nwith multiline detail'
        && m.meta?.source === 'big-brother-tools'
        && m.meta?.directTerminal === true
        && m.meta?.channel === 'terminal',
    ),
    'Direct terminal user prompt must enter the terminal buffer',
  )
  const convMessages = loadBufferForUser(username, 'conversation').messages
  assert.equal(
    convMessages.some(m => m.content === 'direct terminal coding request\nwith multiline detail'),
    false,
    'Direct terminal user prompt must not pollute the main conversation buffer',
  )

  assert.equal(coordinatorAdmissions.length, admissionsBefore + 1)
  const queuedTask = coordinatorAdmissions.at(-1)
  assert.equal(queuedTask.type, 'big_brother_escalation')
  assert.equal(queuedTask.handler, 'environment.tools')
  assert.equal(queuedTask.input.request, 'direct terminal coding request\nwith multiline detail')

  assert.equal((await handleTerminalState({ path: '/api/terminal/state', method: 'GET', user })).data.toolSessionId, existingSession.id)
  assert.equal((await handleTerminalState({ path: '/api/terminal/state', method: 'GET', user: { ...user, username: 'another-owner' } })).data.toolSessionId, undefined)

  // Legacy /message, /create, /input, /resize, /diagnostic daemon operations are removed
  for (const operation of ['message', 'create', 'input', 'resize', 'diagnostic']) {
    await assert.rejects(client.terminalCall(`/${operation}`, { kind: 'shell' }), /Unknown terminal operation/)
  }

  await client.terminalCall('/close', { id: existingSession.id })
  assert.deepEqual(fs.readdirSync(terminalReceipts), [])
})

async function rawSocketRequest(
  reqPath: string,
  options: { method?: 'GET' | 'POST'; token?: string; body?: unknown } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const method = options.method ?? (options.body === undefined ? 'GET' : 'POST')
    const headers: http.OutgoingHttpHeaders = {
      'Content-Type': 'application/json',
      ...(options.token !== undefined ? { 'x-terminal-token': options.token } : {}),
    }
    const req = http.request({ socketPath: terminalSocket, path: reqPath, method, agent: false, headers }, res => {
      res.setEncoding('utf8')
      let data = ''
      res.on('data', chunk => { data += chunk })
      res.on('end', () => resolve({ status: res.statusCode || 0, body: data }))
    })
    req.once('error', reject)
    req.end(options.body === undefined ? undefined : JSON.stringify(options.body))
  })
}

test('Unix socket rejects missing or invalid tokens with 401 and restricts scoped viewer tokens with 403', async t => {
  await launch()
  t.after(async () => { await client.stopTerminalService(); await waitForExit() })

  const missingToken = await rawSocketRequest('/state')
  assert.equal(missingToken.status, 401)
  assert.match(missingToken.body, /Unauthorized/)

  const wrongTokenGet = await rawSocketRequest('/state', { token: '0'.repeat(64) })
  assert.equal(wrongTokenGet.status, 401)

  const wrongTokenPost = await rawSocketRequest('/tool', { token: 'bad-token', body: { prompt: 'x', reasoning: false, toolTaskId: 'unauth' } })
  assert.equal(wrongTokenPost.status, 401)

  // Spawn an interactive tool session and capture the per-session viewer token passed via env (never CLI argv).
  const work = client.executeBigBrotherTool({ prompt: 'fixture tool', data: 'hold-diagnostic', reasoning: false, toolTaskId: 'scoped-viewer-auth', username: 'fixture' })
  await eventually(async () => (await client.getTerminalState()).sessions.some(s => s.mode === 'tool' && s.phase === 'running'))
  const session = (await client.getTerminalState()).sessions.find(s => s.mode === 'tool')!
  const desktopTokensPath = path.join(root, 'desktop-tokens.jsonl')
  await eventually(() => fs.existsSync(desktopTokensPath) && fs.readFileSync(desktopTokensPath, 'utf8').includes(session.id))
  const tokenRecords = fs.readFileSync(desktopTokensPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const viewerEntry = tokenRecords.slice().reverse().find(entry => entry.id === session.id)
  assert.ok(viewerEntry?.token && typeof viewerEntry.token === 'string' && viewerEntry.token.length >= 64)
  const viewerToken: string = viewerEntry.token
  const desktopArgvText = fs.readFileSync(path.join(root, 'desktop-calls.jsonl'), 'utf8')
  assert.equal(desktopArgvText.includes(viewerToken), false, 'viewer token must never be passed on CLI argv')

  // Scoped viewer token must be rejected with 403 on all non-viewer routes and other session IDs.
  assert.equal((await rawSocketRequest('/state', { token: viewerToken })).status, 403)
  assert.equal((await rawSocketRequest('/events', { token: viewerToken })).status, 403)
  assert.equal((await rawSocketRequest('/events?id=other-session', { token: viewerToken })).status, 403)
  assert.equal((await rawSocketRequest('/tool', { token: viewerToken, body: { prompt: 'x', reasoning: false, toolTaskId: 't' } })).status, 403)
  assert.equal((await rawSocketRequest('/execute', { token: viewerToken, body: { provider: 'claude-code', prompt: 'x' } })).status, 403)
  assert.equal((await rawSocketRequest('/message', { token: viewerToken, body: { message: 'hi', username: 'fixture' } })).status, 403)
  assert.equal((await rawSocketRequest('/warmup', { token: viewerToken, body: { provider: 'gemini' } })).status, 403)
  assert.equal((await rawSocketRequest('/stop', { token: viewerToken, body: {} })).status, 403)
  assert.equal((await rawSocketRequest('/close', { token: viewerToken, body: { id: 'other-session' } })).status, 403)
  assert.equal((await rawSocketRequest('/diagnostic-input', { token: viewerToken, body: { id: 'other-session', message: 'hi' } })).status, 403)

  // Scoped viewer token IS allowed on GET /events?id=<S>, POST /diagnostic-input (id=<S>), and POST /close (id=<S>).
  const eventsRes = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const req = http.request({ socketPath: terminalSocket, path: `/events?id=${encodeURIComponent(session.id)}`, method: 'GET', agent: false,
      headers: { 'x-terminal-token': viewerToken } }, resolve)
    req.once('error', reject)
    req.end()
  })
  assert.equal(eventsRes.statusCode, 200)
  eventsRes.setEncoding('utf8')
  let firstChunk = ''
  for await (const chunk of eventsRes) {
    firstChunk += chunk
    if (firstChunk.includes('"type":"screen"')) break
  }
  eventsRes.destroy()
  assert.match(firstChunk, /"type":"state"/)

  const inputRes = await rawSocketRequest('/diagnostic-input', { token: viewerToken, body: { id: session.id, message: 'viewer input ok' } })
  assert.equal(inputRes.status, 200)

  const closeRes = await rawSocketRequest('/close', { token: viewerToken, body: { id: session.id } })
  assert.equal(closeRes.status, 200)
  assert.equal((await work).success, false)

  // Viewer token must be revoked once its session closes.
  assert.equal((await rawSocketRequest(`/events?id=${encodeURIComponent(session.id)}`, { token: viewerToken })).status, 401)
})

test('POST /tool requires toolTaskId, rejects chat and route field smuggling, and propagates access: read-only end-to-end', async t => {
  await launch()
  t.after(async () => { await client.stopTerminalService(); await waitForExit() })

  await assert.rejects(
    client.executeBigBrotherTool({ prompt: 'missing task id', data: {}, reasoning: false, username: 'fixture' }),
    (error: any) => error?.status === 400 && /toolTaskId/.test(error?.message || ''),
  )
  await assert.rejects(
    client.executeBigBrotherTool({ prompt: 'blank task id', data: {}, reasoning: false, username: 'fixture', toolTaskId: '   ' }),
    (error: any) => error?.status === 400 && /toolTaskId/.test(error?.message || ''),
  )
  await assert.rejects(
    client.executeBigBrotherTool({ prompt: 'bad access', data: {}, reasoning: false, username: 'fixture', toolTaskId: 'bad-acc', access: 'admin' as any }),
    (error: any) => error?.status === 400 && /access/i.test(error?.message || ''),
  )
  await assert.rejects(
    client.executeBigBrotherTool({ chat: true, prompt: 'chat smuggled', data: {}, reasoning: false, username: 'fixture', toolTaskId: 'smuggle-chat' } as any),
    (error: any) => error?.status === 400 && /Unexpected tool request field: chat/.test(error?.message || ''),
  )
  await assert.rejects(
    client.executeInBigBrotherSession('claude-code', 'smuggled', { diagnostic: { reasoning: true, access: 'repair' } } as any),
    (error: any) => error?.status === 400 && /Unexpected provider option/.test(error?.message || ''),
  )

  const previousCalls = fs.readFileSync(path.join(root, 'codex-calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length
  const result = await client.executeBigBrotherTool({
    prompt: 'Read-only research tool',
    data: { question: 'What is here?' },
    reasoning: false,
    username: 'fixture',
    toolTaskId: 'readonly-stripped-chat',
    access: 'read-only',
  })
  assert.equal(result.success, true)
  const sessions = (await client.getTerminalState()).sessions
  const created = sessions.find(s => s.mode === 'tool')!
  assert.ok(created)
  const call = JSON.parse(fs.readFileSync(path.join(root, 'codex-calls.jsonl'), 'utf8').trim().split('\n').slice(previousCalls).at(-1)!)
  assert.equal(call.args.includes('--dangerously-bypass-approvals-and-sandbox'), false)
  assert.equal(call.args[call.args.indexOf('--sandbox') + 1], 'read-only')
  await client.terminalCall('/close', { id: created.id })
})

test('12 consecutive completed Big Brother codeReview runs reap oldest completed tool sessions without hitting the 10-session 409 cap while preserving active sessions', async t => {
  await launch()
  t.after(async () => { await client.stopTerminalService(); await waitForExit() })

  const held = client.executeBigBrotherTool({
    prompt: 'hold active session',
    data: 'hold-diagnostic',
    reasoning: false,
    username: 'active-owner',
    toolTaskId: 'active-owner-held',
  })
  await eventually(async () => (await client.getTerminalState()).sessions.some(s => s.username === 'active-owner' && s.phase === 'running'))
  const activeSession = (await client.getTerminalState()).sessions.find(s => s.username === 'active-owner')!

  for (let index = 1; index <= 12; index++) {
    const result = await client.executeBigBrotherTool({
      prompt: 'fixture tool',
      data: { iteration: index },
      reasoning: false,
      username: 'chat-owner',
      toolTaskId: `consecutive-tool-${index}`,
      codeReview: { executionId: `review-${index}`, issueIds: [`issue-${index}`] },
    })
    assert.equal(result.success, true, `Tool run ${index} failed: ${result.error}`)
  }

  const state = await client.getTerminalState()
  assert.ok(state.sessions.length <= 10)
  assert.ok(state.sessions.some(s => s.id === activeSession.id && s.phase === 'running'), 'reaping completed tool sessions must preserve running sessions')
  for (const session of state.sessions) await client.terminalCall('/close', { id: session.id })
  assert.equal((await held).success, false)
  assert.deepEqual(fs.readdirSync(terminalReceipts), [])
})

test('/stop cleanly shuts down the daemon even when the caller aborts immediately after sending /stop', async () => {
  await launch()
  const work = client.executeBigBrotherTool({ prompt: 'fixture tool', data: 'hold-diagnostic', reasoning: false, toolTaskId: 'stop-abort-test' })
  await eventually(async () => (await client.getTerminalState()).sessions.some(s => s.mode === 'tool' && s.phase === 'running'))
  const serviceToken = fs.readFileSync(terminalServiceToken, 'utf8').trim()

  await new Promise<void>((resolve, reject) => {
    const req = http.request({
      socketPath: terminalSocket,
      path: '/stop',
      method: 'POST',
      agent: false,
      headers: { 'Content-Type': 'application/json', 'x-terminal-token': serviceToken },
    })
    req.on('error', () => {})
    req.end('{}', () => {
      // Abort the caller socket immediately while the daemon is still closing child processes.
      req.destroy()
      resolve()
    })
    req.once('close', () => resolve())
    setTimeout(() => reject(new Error('failed to flush /stop request')), 3000).unref()
  })

  await waitForExit()
  assert.equal(service?.exitCode, 0)
  assert.equal(fs.existsSync(terminalSocket), false)
  assert.equal(fs.existsSync(terminalServiceToken), false)
  assert.deepEqual(fs.readdirSync(terminalReceipts), [])
  await work.catch(() => {})
})

test('single-instance desktop wrapper exiting with code 0 keeps tool work alive', async t => {
  await launch()
  const flagPath = path.join(root, 'desktop-exit-zero.flag')
  fs.writeFileSync(flagPath, '1')
  t.after(async () => {
    fs.rmSync(flagPath, { force: true })
    await client.stopTerminalService()
    await waitForExit()
  })

  const result = await client.executeBigBrotherTool({
    prompt: 'fixture tool',
    data: { check: 'wrapper-exit-0' },
    reasoning: false,
    username: 'fixture',
    toolTaskId: 'single-instance-wrapper',
  })
  assert.equal(result.success, true, result.error)
  assert.equal(result.output, 'diagnostic fixture result')
})

test('H2: /tool accepts valid provider, rejects invalid provider with 400, and rejects non-owners before starting terminal daemon', async t => {
  // 1. Non-owner rejected BEFORE spawning terminal daemon (while stopped)
  assert.equal((await client.getTerminalState()).status, 'stopped')
  const { systemPaths } = await import('../storage/path-builder.js')
  const prevUsersDb = systemPaths.usersDb
  const usersDb = path.join(root, 'h2-users.json')
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [{ id: 'u-non-owner', username: 'non-owner-h2', role: 'standard' }],
  }))
  systemPaths.usersDb = usersDb
  t.after(() => { systemPaths.usersDb = prevUsersDb })

  await assert.rejects(
    client.executeBigBrotherTool({
      provider: 'codex',
      prompt: 'unauthorized tool call',
      data: {},
      reasoning: false,
      username: 'non-owner-h2',
      toolTaskId: 'h2-non-owner',
    }),
    /requires owner role/i,
  )
  assert.equal((await client.getTerminalState()).status, 'stopped', 'Non-owner must not cold-start terminal daemon')

  await assert.rejects(
    client.executeBigBrotherTool({
      provider: 'codex',
      prompt: 'guest tool call',
      data: {},
      reasoning: false,
      username: 'guest',
      toolTaskId: 'h2-guest',
    }),
    /requires owner role/i,
  )
  assert.equal((await client.getTerminalState()).status, 'stopped', 'Guest must not cold-start terminal daemon')

  // 2. When running, /tool accepts valid provider and rejects invalid provider with HTTP 400
  await launch()
  t.after(async () => {
    await client.stopTerminalService()
    await waitForExit()
  })

  const withProvider = await client.executeBigBrotherTool({
    provider: 'codex',
    prompt: 'fixture tool with explicit provider',
    data: { check: 'provider-forward' },
    reasoning: false,
    username: 'fixture',
    toolTaskId: 'h2-valid-provider',
  })
  assert.equal(withProvider.success, true, withProvider.error)
  assert.equal(withProvider.output, 'diagnostic fixture result')

  await assert.rejects(
    client.executeBigBrotherTool({
      provider: 'invalid-provider' as any,
      prompt: 'fixture tool with bad provider',
      data: {},
      reasoning: false,
      username: 'fixture',
      toolTaskId: 'h2-bad-provider',
    }),
    /Invalid provider request/i,
  )
})

test('live Trust Level updates dynamically bind CLI permissions across turns on the single open coding agent session', async t => {
  await launch()
  t.after(async () => {
    await client.stopTerminalService()
    await waitForExit()
  })
  const username = 'trust-coupled-owner'
  const persona = path.join(root, 'profiles', username, 'persona')
  fs.mkdirSync(persona, { recursive: true })
  const rules = path.join(persona, 'decision-rules.json')
  t.after(() => fs.rmSync(path.join(root, 'profiles', username), { recursive: true, force: true }))

  const { handleTerminalState } = await import('../api/handlers/terminal.js')
  const user = { userId: username, username, role: 'owner' as const, isAuthenticated: true }
  const before = fs.readFileSync(path.join(root, 'codex-calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length

  // Turn 1 at 'suggest' -> read-only sandbox
  fs.writeFileSync(rules, JSON.stringify({ trustLevel: 'suggest' }))
  const first = await client.executeBigBrotherTool({
    provider: 'codex',
    prompt: 'suggest turn',
    data: {},
    reasoning: false,
    username,
    toolTaskId: 'trust-turn-1',
  })
  assert.equal(first.success, true)
  const stateAfterSuggest = (await handleTerminalState({ path: '/api/terminal/state', method: 'GET', user })).data
  const sessionId = stateAfterSuggest.toolSessionId
  assert.ok(sessionId)
  const suggestSession = stateAfterSuggest.sessions.find((s: any) => s.id === sessionId)
  assert.equal(suggestSession.trust.trustLevel, 'suggest')
  assert.equal(suggestSession.trust.effectiveTier, 'read-only')

  // Turn 2 on SAME open session after elevating trust to 'bounded_auto' -> workspace-write sandbox
  fs.writeFileSync(rules, JSON.stringify({ trustLevel: 'bounded_auto' }))
  const second = await client.executeBigBrotherTool({
    provider: 'codex',
    prompt: 'bounded turn',
    data: {},
    reasoning: false,
    username,
    toolTaskId: 'trust-turn-2',
  })
  assert.equal(second.success, true)
  const stateAfterBounded = (await handleTerminalState({ path: '/api/terminal/state', method: 'GET', user })).data
  assert.equal(stateAfterBounded.toolSessionId, sessionId)
  const boundedSession = stateAfterBounded.sessions.find((s: any) => s.id === sessionId)
  assert.equal(boundedSession.trust.trustLevel, 'bounded_auto')
  assert.equal(boundedSession.trust.effectiveTier, 'workspace-bounded')

  // Turn 3 back at 'suggest' is clamped to read-only again on the same session
  fs.writeFileSync(rules, JSON.stringify({ trustLevel: 'suggest' }))
  const toolRes = await client.executeBigBrotherTool({
    provider: 'codex',
    prompt: 'autonomous robot delegation at suggest',
    data: {},
    reasoning: false,
    username,
    toolTaskId: 'robot-suggest-clamp',
  })
  assert.equal(toolRes.success, true)

  const calls = fs.readFileSync(path.join(root, 'codex-calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).slice(before).map(line => JSON.parse(line))
  assert.equal(calls.length, 3)
  assert.equal(calls[0].args[calls[0].args.indexOf('--sandbox') + 1], 'read-only')
  assert.equal(calls[0].args.includes('--dangerously-bypass-approvals-and-sandbox'), false)
  assert.equal(calls[1].args[calls[1].args.indexOf('--sandbox') + 1], 'workspace-write')
  assert.equal(calls[1].args.includes('--dangerously-bypass-approvals-and-sandbox'), false)
  assert.equal(calls[2].args[calls[2].args.indexOf('--sandbox') + 1], 'read-only')
  assert.equal(calls[2].args.includes('--dangerously-bypass-approvals-and-sandbox'), false)
})

test('sequential and overlapping Big Brother tool requests for the same user serialize onto one desktop window and resumed session, with targeted queue cancellation', async t => {
  await launch()
  t.after(async () => {
    await client.stopTerminalService()
    await waitForExit()
  })

  const username = 'single-window-owner'
  const desktopBefore = fs.existsSync(path.join(root, 'desktop-calls.jsonl'))
    ? fs.readFileSync(path.join(root, 'desktop-calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length
    : 0
  const callsBefore = fs.existsSync(path.join(root, 'codex-calls.jsonl'))
    ? fs.readFileSync(path.join(root, 'codex-calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length
    : 0

  const first = await client.executeBigBrotherTool({
    prompt: 'fixture tool',
    data: { request: 'find AGENTS.md' },
    reasoning: false,
    username,
    toolTaskId: 'seq-tool-1',
  })
  assert.equal(first.success, true)

  const afterFirst = (await client.getTerminalState()).sessions.filter(s => s.mode === 'tool' && s.username === username)
  assert.equal(afterFirst.length, 1)
  const reusedWindowId = afterFirst[0].id

  const second = await client.executeBigBrotherTool({
    prompt: 'fixture tool',
    data: { request: 'follow up in same window' },
    reasoning: false,
    username,
    toolTaskId: 'seq-tool-2',
  })
  assert.equal(second.success, true)

  const afterSecond = (await client.getTerminalState()).sessions.filter(s => s.mode === 'tool' && s.username === username)
  assert.equal(afterSecond.length, 1, 'Consecutive tool requests must reuse the single Big Brother window')
  assert.equal(afterSecond[0].id, reusedWindowId)

  // Overlapping requests for the same user must serialize onto that exact same window and FIFO queue instead of spawning a second window
  const overlapFirstPromise = client.executeBigBrotherTool({
    prompt: 'fixture tool',
    data: { request: 'overlapping turn A' },
    reasoning: false,
    username,
    toolTaskId: 'overlap-tool-a',
  })
  const overlapSecondPromise = client.executeBigBrotherTool({
    prompt: 'fixture tool',
    data: { request: 'overlapping turn B' },
    reasoning: false,
    username,
    toolTaskId: 'overlap-tool-b',
  })
  await eventually(async () => {
    const userToolSessions = (await client.getTerminalState()).sessions.filter(s => s.mode === 'tool' && s.username === username)
    return userToolSessions.length === 1 && userToolSessions[0].phase === 'running'
  })
  const duringOverlap = (await client.getTerminalState()).sessions.filter(s => s.mode === 'tool' && s.username === username)
  assert.equal(duringOverlap.length, 1, 'Overlapping tool requests for the same user must serialize onto one session')
  assert.equal(duringOverlap[0].id, reusedWindowId)

  const [overlapFirst, overlapSecond] = await Promise.all([overlapFirstPromise, overlapSecondPromise])
  assert.equal(overlapFirst.success, true)
  assert.equal(overlapSecond.success, true)

  const desktopAfterOverlap = fs.readFileSync(path.join(root, 'desktop-calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length
  assert.equal(desktopAfterOverlap, desktopBefore + 1, 'Only one desktop terminal window may spawn across sequential and overlapping tool turns')

  const recordedCalls = fs.readFileSync(path.join(root, 'codex-calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).slice(callsBefore).map(line => JSON.parse(line))
  assert.equal(recordedCalls.length, 4)
  assert.equal(recordedCalls[0].args.includes('resume'), false)
  for (const idx of [1, 2, 3]) {
    assert.equal(recordedCalls[idx].args.includes('resume'), true, `Tool turn ${idx + 1} resumes the single shared session thread`)
    assert.equal(recordedCalls[idx].args[recordedCalls[idx].args.indexOf('resume') + 1], 'fixture-diagnostic-thread')
  }
  assert.match(recordedCalls[2].prompt, /overlapping turn A/)
  assert.match(recordedCalls[3].prompt, /overlapping turn B/)

  // Cancelling a queued submission removes only that queued item without closing the actively running window
  const held = client.executeBigBrotherTool({
    prompt: 'fixture tool',
    data: 'hold-diagnostic',
    reasoning: false,
    username,
    toolTaskId: 'held-active',
  })
  await eventually(async () =>
    (await client.getTerminalState()).sessions.some(s => s.id === reusedWindowId && s.phase === 'running'),
  )
  const queuedAbort = new AbortController()
  const queued = client.executeBigBrotherTool({
    prompt: 'fixture tool',
    data: { request: 'queued behind held turn' },
    reasoning: false,
    username,
    toolTaskId: 'queued-cancelled',
  }, queuedAbort.signal)
  await eventually(async () => {
    const target = (await client.getTerminalState()).sessions.find(s => s.id === reusedWindowId)
    return target?.diagnostic?.pending === 1
  })
  queuedAbort.abort(new Error('cancel queued item'))
  await assert.rejects(queued)
  await eventually(async () => {
    const target = (await client.getTerminalState()).sessions.find(s => s.id === reusedWindowId)
    return target?.phase === 'running' && target.diagnostic?.pending === 0
  })
  const desktopAfterCancel = fs.readFileSync(path.join(root, 'desktop-calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).length
  assert.equal(desktopAfterCancel, desktopBefore + 1, 'Queued submission and targeted cancellation must never spawn a second window')

  await client.terminalCall('/close', { id: reusedWindowId })
  await held.catch(() => {})
})
