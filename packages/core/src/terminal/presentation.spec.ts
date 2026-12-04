import assert from 'node:assert/strict'
import test from 'node:test'
import { stripVTControlCharacters } from 'node:util'
import { formatProviderDisplay, sanitizeTerminalText, terminalHeading } from './presentation.js'
import { TerminalScreen } from './screen.js'

test('formatted responses retain link destinations and literal fenced code', () => {
  const output = formatProviderDisplay('Codex', [
    '# Findings\n**Updated** `owner.ts`\n[Source](/workspace/owner.ts:12)\n```diff\n- old **literal**\n+ new `literal`\n```',
  ])
  assert.match(output, /\x1b\[1;36mFindings/)
  assert.match(output, /\x1b\[1mUpdated/)
  assert.match(output, /\x1b\[31m- old \*\*literal\*\*/)
  assert.match(output, /\x1b\[32m\+ new `literal`/)
  const plain = stripVTControlCharacters(output)
  assert.match(plain, /Source \(\/workspace\/owner.ts:12\)/)
  assert.match(plain, /- old \*\*literal\*\*/)
  assert.match(plain, /\+ new `literal`/)
})

test('tool output remains literal and error, reasoning, and completion are distinct across all providers', () => {
  const tool = '$ cat owner.md\n# raw heading\n**raw data**'
  assert.equal(stripVTControlCharacters(formatProviderDisplay('Codex', [tool])), `\r\n${tool.replaceAll('\n', '\r\n')}\r\n`)
  assert.match(formatProviderDisplay('Codex', ['💭 Checking the owner']), /\x1b\[1;35mReasoning/)
  assert.match(formatProviderDisplay('Gemini', ['💭 Gemini thought']), /\x1b\[1;35mReasoning/)
  assert.match(formatProviderDisplay('Codex', ['❌ failure']), /\x1b\[1;31m/)
  assert.match(formatProviderDisplay('Codex', ['[Codex] Completed']), /\x1b\[1;32m/)
  assert.match(formatProviderDisplay('Claude Code', ['[Claude] Session init']), /\x1b\[2m\[Claude\] Session init/)
  assert.match(formatProviderDisplay('Gemini', ['[Gemini] Completed']), /\x1b\[1;32m\[Gemini\] Completed/)
  assert.match(formatProviderDisplay('Gemini', ['[Gemini ACP] Session s-1 (m)']), /\x1b\[2m\[Gemini ACP\] Session s-1/)
})

test('terminal reconnect snapshots retain the formatted response and its colors', async () => {
  const screen = new TerminalScreen(100, 30)
  const restored = new TerminalScreen(100, 30)
  try {
    await screen.write(terminalHeading('Diagnostic fixture'))
    await screen.write(formatProviderDisplay('Codex', ['**Verified** `owner.ts`']))
    const snapshot = await screen.snapshot()
    assert.match(snapshot, /\x1b\[/)
    assert.match(stripVTControlCharacters(snapshot), /Verified owner.ts/)
    await restored.write(snapshot)
    assert.equal(await restored.snapshot(), snapshot)
  } finally { screen.dispose(); restored.dispose() }
})

test('VT/ANSI escape sequences and C0/C1 control characters are stripped before styling', () => {
  const hostile = '\x1b[2J\x1b]52;c;c2VjcmV0\x07\x1b]0;Pwned Title\x07\x9b31mspoof\roverwrite\x00\x08\tkeep\nline2'
  assert.equal(sanitizeTerminalText(hostile), 'spoofoverwrite\tkeep\nline2')

  const heading = terminalHeading('Line 1\x1b[31m\nLine 2\x1b]0;bad\x07')
  assert.equal(heading, '\r\n\x1b[1;36mLine 1\r\nLine 2\x1b[0m\r\n')

  const displayed = formatProviderDisplay('Codex\x1b[31m', ['Safe \x1b[2J\x1b]52;c;YWJj\x07output'])
  assert.equal(displayed.includes('\x1b[2J'), false)
  assert.equal(displayed.includes('\x1b]52;'), false)
  assert.equal(displayed.includes('\x1b[31m'), false)
  assert.match(stripVTControlCharacters(displayed), /Codex\r\nSafe output/)
})

test('streaming delta formatting emits headers once per stream and keeps token deltas inline', () => {
  const thought1 = formatProviderDisplay('Gemini', ['💭 Thinking '], { streaming: true, continuation: false })
  const thought2 = formatProviderDisplay('Gemini', ['💭 carefully.'], { streaming: true, continuation: true })
  assert.match(thought1, /^\r\n\x1b\[1;35mReasoning\x1b\[0m\r\nThinking $/)
  assert.equal(thought2, 'carefully.')

  const text1 = formatProviderDisplay('Gemini', ['Hello'], { streaming: true, continuation: false })
  const text2 = formatProviderDisplay('Gemini', [', world\nnext'], { streaming: true, continuation: true })
  assert.match(text1, /^\r\n\x1b\[1;36mGemini\x1b\[0m\r\nHello$/)
  assert.equal(text2, ', world\r\nnext')
  // Continuation delta never repeats provider header
  assert.equal(text2.includes('Gemini'), false)
})
