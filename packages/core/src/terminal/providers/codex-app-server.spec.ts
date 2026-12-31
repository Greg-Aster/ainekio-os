import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { EscalationOptions } from '../../models/escalation-backend.js'
import type { ParsedBigBrotherEvent } from './cli.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-codex-model-'))
process.env.METAHUMAN_ROOT = root
fs.mkdirSync(path.join(root, 'etc'))
const receipts = path.join(root, 'receipts')
fs.mkdirSync(receipts)
const log = path.join(root, 'calls.jsonl')
fs.writeFileSync(log, '')
const executable = path.join(root, 'codex.cjs')
fs.writeFileSync(executable, `#!/usr/bin/env node
const fs=require('fs'), readline=require('readline'), spawn=require('child_process').spawn;
const record = value => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({pid:process.pid,...value})+'\\n');
record({
  args: process.argv.slice(2),
  cwd: process.cwd(),
  envCheck: {
    hasViewerToken: Boolean(process.env.MH_TERMINAL_VIEWER_TOKEN),
    hasAnthropicKey: Boolean(process.env.ANTHROPIC_API_KEY),
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    hasOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
  },
});
const send = value => console.log(JSON.stringify(value));
const threadId='thread-'+process.pid, turnId='turn-'+process.pid;
let injected=[];
readline.createInterface({input:process.stdin}).on('line', line => {
  const msg=JSON.parse(line); record({message:msg});
  if(msg.method==='initialize') send({id:msg.id,result:{userAgent:'fixture'}});
  if(msg.method==='thread/start') {
    if(msg.params.baseInstructions==='rpc-failure') return send({id:msg.id,error:{code:-32000,message:'fixture RPC failure'}});
    send({id:msg.id,result:{thread:{id:threadId}}});
  }
  if(msg.method==='thread/inject_items') {
    injected.push(...msg.params.items);
    // Emit both a prior-turn item and a pre-turn item with NO turnId to verify pre-turn gating.
    send({method:'item/completed',params:{threadId,turnId:'prior-turn',item:{type:'agentMessage',id:'prior-answer',text:'Historical reply'}}});
    send({method:'item/completed',params:{threadId,item:{type:'agentMessage',id:'pre-turn-no-id',text:'Stale pre-turn pollution'}}});
    send({id:msg.id,result:{}});
  }
  if(msg.method==='turn/start') {
    const current=msg.params.input.map(x=>x.text||'').join('');
    if(current.length>1048576) return send({id:msg.id,error:{code:-32602,message:'Input exceeds the maximum length of 1048576 characters.'}});
    const command=current||(injected.at(-1)?.content||[]).map(x=>x.text||'').join('');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    record({child:child.pid,command});
    if(command==='exit') return process.exit(3);
    if(command==='malformed') return console.log('invalid protocol');
    if(command==='non-object-json') return console.log('null');
    if(command==='early-notifications') {
      const earlyItem={type:'agentMessage',id:'early-answer',phase:'final_answer',text:'ordered-reply'};
      send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'early-answer',delta:'ordered-'}});
      send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'early-answer',delta:'reply'}});
      send({method:'item/completed',params:{threadId,turnId,item:earlyItem}});
      send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',items:[earlyItem],error:null}}});
      send({id:msg.id,result:{turn:{id:turnId,status:'inProgress',items:[]}}});
      return;
    }
    if(command==='empty') {
      send({id:msg.id,result:{turn:{id:turnId,status:'inProgress',items:[]}}});
      send({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',id:'only-commentary',phase:'commentary',text:'Thinking...'}}});
      send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed',items:[],error:null}}});
      return;
    }
    send({id:msg.id,result:{turn:{id:turnId,status:'inProgress',items:[]}}});
    if(command==='wait') return;
    const item={type:'agentMessage',id:'answer',phase:'final_answer',text:'{"selected":"sense"}'};
    send({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',id:'commentary',phase:'commentary',text:'Working'}}});
    send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'answer',delta:'{"selected":'}});
    setTimeout(()=>{
      send({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'answer',delta:'"sense"}'}});
      send({method:'item/completed',params:{threadId,turnId,item}});
      send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:command==='fail'?'failed':'completed',items:[item],error:command==='fail'?{message:'fixture turn failure'}:null}}});
    },30);
  }
});
`, { mode: 0o700 })
fs.writeFileSync(path.join(root, 'etc', 'tool-executor.json'), JSON.stringify({ backends: { codex: {
  enabled: true, command: executable, args: ['exec', '--color', 'always', '--json', '-c', 'service_tier="fast"'],
  dangerouslySkipPermissions: true, reasoningEffort: 'medium',
} } }))
const { runProvider } = await import('./session.js')
const { terminalJobs } = await import('../paths.js')
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()
test.after(() => fs.rmSync(root, { recursive: true, force: true }))
const records = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
const alive = (pid: number) => fs.existsSync(`/proc/${pid}/stat`) && !fs.readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ')
async function eventually(check: () => boolean) {
  for (let index = 0; index < 200; index++) { if (check()) return; await delay(10) }
  assert.fail('Expected provider evidence was not delivered')
}
async function invoke(options: EscalationOptions, signal = new AbortController().signal) {
  const events: ParsedBigBrotherEvent[] = []
  let cleanup: (() => Promise<void>) | undefined
  const result = await runProvider('codex', '', options, receipts, signal, async () => {},
    event => events.push(event), release => { cleanup = release })
  await cleanup?.()
  return { result, events }
}
function request(text: string): EscalationOptions {
  return { modelRequest: { messages: [{ role: 'system', content: 'Graph instructions' }, { role: 'user', content: text }] }, enableThinking: false }
}
function assertReleased() {
  assert.deepEqual(fs.readdirSync(receipts), [])
  assert.deepEqual(fs.readdirSync(terminalJobs), [])
  for (const entry of records()) if (entry.child) assert.equal(alive(entry.child), false, 'Provider descendants must be released')
}

test('native Codex preserves role ordering, all image parts, supplied instructions, and final output across repeated calls', async () => {
  const image = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,YQ==', detail: 'high' as const } }
  const options: EscalationOptions = { modelRequest: { messages: [
    { role: 'system', content: 'Graph instructions' },
    { role: 'user', content: [{ type: 'text', text: 'Earlier image' }, image] },
    { role: 'assistant', content: 'Recorded answer' },
    { role: 'system', content: 'Later system evidence' },
    { role: 'user', content: [{ type: 'text', text: 'current' }, image, { type: 'text', text: 'frame evidence' }] },
  ], responseInstructions: 'Return only the final JSON value, without Markdown fences or surrounding commentary.\nThe final response must conform to this JSON Schema:\n{"type":"object","properties":{"selected":{"type":"string"}}}' }, enableThinking: false }
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = records().length
    const { result, events } = await invoke(options)
    assert.equal(result.success, true, result.error)
    assert.deepEqual(JSON.parse(result.output), { selected: 'sense' })
    assert.equal(events.filter(event => event.finalText).length, 1)
    assert.equal(events.at(-1)?.finalText, result.output)
    assert.ok(events.some(event => event.displayLines.includes('{"selected":')))
    const call = records().slice(before)
    const args = call[0].args as string[]
    assert.deepEqual(args.slice(0, 3), ['app-server', '--listen', 'stdio://'])
    assert.ok(String(call[0].cwd).startsWith(terminalJobs), 'Pure modelRequest must isolate process cwd in tempDir')
    for (const value of ['service_tier="fast"', 'approval_policy="never"', 'sandbox_mode="read-only"', 'developer_instructions=""',
      'project_doc_max_bytes=0', 'memories.use_memories=false', 'memories.generate_memories=false', 'skills.include_instructions=false', 'model_reasoning_effort="none"']) assert.ok(args.includes(value), value)
    assert.equal(args.includes('sandbox_mode="danger-full-access"'), false)
    const messages = call.filter(entry => entry.message).map(entry => entry.message)
    assert.deepEqual(messages.map(msg => msg.method), ['initialize', 'initialized', 'thread/start', 'thread/inject_items', 'turn/start'])
    assert.equal(messages[2].params.baseInstructions, `Graph instructions\n\n${options.modelRequest!.responseInstructions}`)
    assert.equal(messages[2].params.developerInstructions, '')
    assert.deepEqual(messages[3].params.items.map((item: { role: string }) => item.role), ['user', 'assistant', 'system', 'user'])
    assert.deepEqual(messages[3].params.items[0].content, [
      { type: 'input_text', text: 'Earlier image' }, { type: 'input_image', image_url: image.image_url.url, detail: 'high' },
    ])
    assert.deepEqual(messages[3].params.items[3].content, [
      { type: 'input_text', text: 'current' }, { type: 'input_image', image_url: image.image_url.url, detail: 'high' }, { type: 'input_text', text: 'frame evidence' },
    ])
    assert.deepEqual(messages[4].params.input, [])
    assert.equal(messages[4].params.effort, 'none')
    assertReleased()
  }
})

test('native Codex preserves a complete oversized final user message without interactive-input rejection', async () => {
  const content = 'Recorded evidence with original provenance.\n'.repeat(30_000)
  assert.ok(content.length > 1_048_576)
  const before = records().length
  const { result } = await invoke(request(content))
  assert.equal(result.success, true, result.error)
  const messages = records().slice(before).filter(entry => entry.message).map(entry => entry.message)
  assert.deepEqual(messages.find(message => message.method === 'thread/inject_items').params.items,
    [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: content }] }])
  assert.deepEqual(messages.find(message => message.method === 'turn/start').params.input, [])
  assertReleased()
})

test('native Codex retains a final assistant message without synthesizing user input', async () => {
  const before = records().length
  const { result } = await invoke({ modelRequest: { messages: [
    { role: 'system', content: 'Graph instructions' }, { role: 'user', content: 'Original request' },
    { role: 'assistant', content: 'Existing assistant response' },
  ] }, enableThinking: false })
  assert.equal(result.success, true, result.error)
  const messages = records().slice(before).filter(entry => entry.message).map(entry => entry.message)
  assert.deepEqual(messages.find(message => message.method === 'thread/inject_items').params.items.map((item: any) => item.role), ['user', 'assistant'])
  assert.deepEqual(messages.find(message => message.method === 'turn/start').params.input, [])
  assertReleased()
})

test('native Codex cancellation releases the selected process and descendants without cancelling concurrent work', async () => {
  const abort = new AbortController()
  const first = invoke(request('wait'), abort.signal)
  await eventually(() => records().some(entry => entry.command === 'wait'))
  const second = await invoke({ ...request('current'), enableThinking: true })
  assert.equal(second.result.success, true, second.result.error)
  const waiting = records().find(entry => entry.command === 'wait')
  assert.equal(alive(waiting.child), true)
  abort.abort(new Error('Selected request cancelled'))
  const cancelled = await first
  assert.equal(cancelled.result.success, false)
  assert.equal(cancelled.result.error, 'Selected request cancelled')
  const turns = records().filter(entry => entry.message?.method === 'turn/start')
  assert.equal(turns.at(-1).message.params.effort, 'high')
  assertReleased()
})

test('RPC failures, model failures, invalid output and premature exit preserve failures and release children', async () => {
  for (const [text, expected] of [['fail', /fixture turn failure/], ['malformed', /Unexpected token/], ['exit', /exited before completing/]] as const) {
    const { result } = await invoke(request(text))
    assert.equal(result.success, false)
    assert.match(result.error || '', expected)
    assertReleased()
  }
  const { result } = await invoke({ modelRequest: { messages: [{ role: 'system', content: 'rpc-failure' }, { role: 'user', content: 'current' }] } })
  assert.equal(result.success, false)
  assert.match(result.error || '', /fixture RPC failure/)
  assertReleased()
  assert.equal((await invoke(request('current'))).result.success, true, 'A failed request leaves no stranded provider state')
  assertReleased()
})

test('native Codex isolates pure and read-only turns while permitting workspace full access only when authorized, and sanitizes child env', async () => {
  const prevViewer = process.env.MH_TERMINAL_VIEWER_TOKEN
  const prevAnthropic = process.env.ANTHROPIC_API_KEY
  const prevGemini = process.env.GEMINI_API_KEY
  const prevOpenAi = process.env.OPENAI_API_KEY
  process.env.MH_TERMINAL_VIEWER_TOKEN = 'secret-token'
  process.env.ANTHROPIC_API_KEY = 'sk-ant-secret'
  process.env.GEMINI_API_KEY = 'gem-secret'
  process.env.OPENAI_API_KEY = 'sk-openai-ok'
  try {
    // 1. Pure turn -> read-only sandbox + isolated cwd inside terminalJobs + sanitized env
    const beforePure = records().length
    const pure = await invoke(request('current'))
    assert.equal(pure.result.success, true, pure.result.error)
    const pureRec = records().slice(beforePure)[0]
    assert.ok(pureRec.args.includes('sandbox_mode="read-only"'))
    assert.ok(String(pureRec.cwd).startsWith(terminalJobs))
    assert.deepEqual(pureRec.envCheck, {
      hasViewerToken: false,
      hasAnthropicKey: false,
      hasGeminiKey: false,
      hasOpenAiKey: true,
    })

    // 2. Workspace read-only -> read-only sandbox with supplied workingDirectory
    const beforeRO = records().length
    const ro = await invoke({ ...request('current'), workingDirectory: root, toolAccess: 'read-only' })
    assert.equal(ro.result.success, true, ro.result.error)
    const roRec = records().slice(beforeRO)[0]
    assert.ok(roRec.args.includes('sandbox_mode="read-only"'))
    assert.equal(roRec.cwd, root)

    // 3. Explicit non-pure workspace turn with dangerouslySkipPermissions -> danger-full-access
    const beforeFull = records().length
    const full = await invoke({ ...request('current'), workingDirectory: root })
    assert.equal(full.result.success, true, full.result.error)
    const fullRec = records().slice(beforeFull)[0]
    assert.ok(fullRec.args.includes('sandbox_mode="danger-full-access"'))
    assert.equal(fullRec.cwd, root)
  } finally {
    if (prevViewer === undefined) delete process.env.MH_TERMINAL_VIEWER_TOKEN; else process.env.MH_TERMINAL_VIEWER_TOKEN = prevViewer
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevAnthropic
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevGemini
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevOpenAi
  }
  assertReleased()
})

test('native Codex blocks image URL SSRF/file://, replays early turn notifications in order, fails on empty output or non-object JSON, and preserves tool roles', async () => {
  // 1. Block remote & file:// image URLs before RPC; normalize image/jpg -> image/jpeg
  for (const badUrl of ['https://169.254.169.254/latest/meta-data', 'file:///etc/passwd', 'data:image/svg+xml;base64,PHN2Zz4=']) {
    const { result } = await invoke({
      modelRequest: {
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: badUrl } }] }],
      },
    })
    assert.equal(result.success, false)
    assert.match(result.error || '', /data URL|Unsupported image type/)
    assertReleased()
  }

  const beforeJpg = records().length
  const jpgTurn = await invoke({
    modelRequest: {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'current' }, { type: 'image_url', image_url: { url: 'data:image/jpg;base64,/9j/2Q==' } }] },
      ],
    },
  })
  assert.equal(jpgTurn.result.success, true, jpgTurn.result.error)
  const jpgInject = records().slice(beforeJpg).find(r => r.message?.method === 'thread/inject_items')
  assert.equal(jpgInject.message.params.items[0].content[1].image_url, 'data:image/jpeg;base64,/9j/2Q==')
  assertReleased()

  // 2. Early turn notifications arriving before turn/start RPC response are buffered & replayed in order, and streaming deltas don't repeat provider headers
  const displayed: string[] = []
  let cleanupEarly: (() => Promise<void>) | undefined
  const earlyRes = await runProvider('codex', '', request('early-notifications'), receipts, new AbortController().signal,
    async chunk => { displayed.push(chunk) }, () => {}, release => { cleanupEarly = release })
  await cleanupEarly?.()
  assert.equal(earlyRes.success, true, earlyRes.error)
  assert.equal(earlyRes.output, 'ordered-reply')
  const rendered = displayed.join('')
  assert.equal(rendered.split('\x1b[1;36mCodex\x1b[0m').length - 1, 1, 'Streaming deltas must emit provider header once')
  assert.ok(rendered.includes('ordered-reply'))
  assertReleased()

  // 3. Empty / commentary-only output fails instead of false success
  const emptyTurn = await invoke(request('empty'))
  assert.equal(emptyTurn.result.success, false)
  assert.match(emptyTurn.result.error || '', /without a final agent message/)
  assertReleased()

  // 4. Non-object JSON line fails cleanly
  const nonObj = await invoke(request('non-object-json'))
  assert.equal(nonObj.result.success, false)
  assert.match(nonObj.result.error || '', /non-object JSON-RPC message/)
  assertReleased()

  // 5. Preserve tool role, tool_calls (even when content is null), and tool_call_id
  const beforeTools = records().length
  const toolTurn = await invoke({
    modelRequest: {
      messages: [
        { role: 'user', content: 'Check status' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_42', type: 'function', function: { name: 'get_status', arguments: '{"verbose":true}' } }],
        },
        { role: 'tool', tool_call_id: 'call_42', name: 'get_status', content: '{"ok":true}' },
        { role: 'user', content: 'current' },
      ],
    },
  })
  assert.equal(toolTurn.result.success, true, toolTurn.result.error)
  const toolInject = records().slice(beforeTools).find(r => r.message?.method === 'thread/inject_items')
  const items = toolInject.message.params.items
  assert.equal(items[1].role, 'assistant')
  assert.match(items[1].content[0].text, /\[Tool Call: get_status \(id=call_42\)\]/)
  assert.match(items[1].content[0].text, /\{"verbose":true\}/)
  assert.equal(items[2].role, 'tool')
  assert.match(items[2].content[0].text, /\[Tool \(get_status id=call_42\)\]: \{"ok":true\}/)
  assertReleased()
})

test('runProvider avoids grandchild stdio deadlock, preserves real stderr over EPIPE, propagates structured errors, rejects symlink resultFile, and sanitizes stderr', async () => {
  const configPath = path.join(root, 'etc', 'tool-executor.json')
  const originalConfig = fs.readFileSync(configPath, 'utf8')
  const sessionFixture = path.join(root, 'session-fixture.cjs')
  const grandchildPidFile = path.join(root, 'grandchild.pid')
  fs.writeFileSync(sessionFixture, `#!/usr/bin/env node
const fs = require('fs');
const { spawn } = require('child_process');
const mode = process.argv[process.argv.indexOf('--mode-flag') + 1] || '';
if (mode === 'grandchild-stdio') {
  const bg = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
  fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(bg.pid));
  bg.unref();
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'leader-done' }) + '\\n', () => process.exit(0));
} else if (mode === 'epipe-real-error') {
  process.stderr.write('\\x1b[2J\\x1b]52;c;ZXZpbA==\\x07Real provider auth error\\n', () => process.exit(1));
} else if (mode === 'structured-error') {
  process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Structured Claude refusal' }) + '\\n', () => process.exit(0));
} else if (mode === 'symlink-result') {
  const idx = process.argv.indexOf('--output-last-message');
  const outPath = process.argv[idx + 1];
  try { fs.unlinkSync(outPath); } catch {}
  fs.symlinkSync('/etc/hostname', outPath);
  process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n', () => process.exit(0));
}
`, { mode: 0o700 })

  try {
    // 1. Grandchild inheriting stdout/stderr must NOT deadlock runProvider after leader exits
    fs.writeFileSync(configPath, JSON.stringify({
      backends: {
        'claude-code': { enabled: true, command: sessionFixture, args: ['--mode-flag', 'grandchild-stdio'] },
      },
    }))
    const startedAt = Date.now()
    const grandchildRes = await runProvider('claude-code', 'hi', {}, receipts, new AbortController().signal,
      async () => {}, () => {}, () => {})
    assert.equal(grandchildRes.success, true, grandchildRes.error)
    assert.equal(grandchildRes.output, 'leader-done')
    assert.ok(Date.now() - startedAt < 5000, 'Must complete promptly instead of deadlocking on grandchild stdio')
    const bgPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim())
    assert.equal(alive(bgPid), false, 'Inherited-stdio grandchild must be terminated')

    // 2. Benign EPIPE on huge stdin must NOT mask real stderr + exit code, and stderr VT escapes are stripped from display
    fs.writeFileSync(configPath, JSON.stringify({
      backends: {
        'claude-code': { enabled: true, command: sessionFixture, args: ['--mode-flag', 'epipe-real-error'] },
      },
    }))
    const displayedStderr: string[] = []
    const epipeRes = await runProvider('claude-code', 'x'.repeat(256 * 1024), {}, receipts, new AbortController().signal,
      async chunk => { displayedStderr.push(chunk) }, () => {}, () => {})
    assert.equal(epipeRes.success, false)
    assert.match(epipeRes.error || '', /Real provider auth error/)
    assert.doesNotMatch(epipeRes.error || '', /EPIPE/)
    const rawDisplay = displayedStderr.join('')
    assert.equal(rawDisplay.includes('\x1b[2J'), false, 'stderr CSI clear-screen must be stripped')
    assert.equal(rawDisplay.includes('\x1b]52;'), false, 'stderr OSC 52 must be stripped')
    assert.match(rawDisplay, /Real provider auth error/)

    // 3. Structured event error propagates into failure even when CLI exits 0
    fs.writeFileSync(configPath, JSON.stringify({
      backends: {
        'claude-code': { enabled: true, command: sessionFixture, args: ['--mode-flag', 'structured-error'] },
      },
    }))
    const structuredRes = await runProvider('claude-code', 'hi', {}, receipts, new AbortController().signal,
      async () => {}, () => {}, () => {})
    assert.equal(structuredRes.success, false)
    assert.equal(structuredRes.error, 'Structured Claude refusal')

    // 4. Symlinked resultFile is rejected by lstatSync check
    fs.writeFileSync(configPath, JSON.stringify({
      backends: {
        codex: { enabled: true, command: sessionFixture, args: ['exec', '--mode-flag', 'symlink-result'] },
      },
    }))
    const symlinkRes = await runProvider('codex', 'hi', {}, receipts, new AbortController().signal,
      async () => {}, () => {}, () => {})
    assert.equal(symlinkRes.success, false)
    assert.match(symlinkRes.error || '', /regular non-symlink file/)
  } finally {
    fs.writeFileSync(configPath, originalConfig)
  }
  assertReleased()
})
