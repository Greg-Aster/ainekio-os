import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_MAX_CODING_EPISODE_CHARS,
  detectPrimaryRepoForPath,
  extractVerifiedCodingEpisodesFromQwenJsonl,
  findSurvivingCodingSecrets,
  harvestVerifiedCodingTrajectories,
  readVerifiedCodingTrajectories,
  scrubCodingSecrets,
} from './coding-training-bank.js'

function jsonl(records: unknown[]): string {
  return `${records.map(r => JSON.stringify(r)).join('\n')}\n`
}

test('scrubCodingSecrets redacts API keys, private keys, AWS keys, and env secrets cleanly', () => {
  const dirty = [
    'GOOGLE_API_KEY=AIzaSy1234567890abcdefGHIJKLMNOPQRSTUVWX',
    'RUNPOD=rpa_ABCDEF1234567890ABCDEF1234',
    'AWS=AKIAIOSFODNN7EXAMPLE',
    'GITHUB=ghp_1234567890abcdefGHIJ123456',
    'URL=https://example.com/dl?X-Amz-Signature=abcdef0123456789abcdef0123456789',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----',
  ].join('\n')

  const scrubbed = scrubCodingSecrets(dirty)
  assert.ok(scrubbed.redactions >= 6)
  assert.deepEqual(findSurvivingCodingSecrets(scrubbed.text), [])
  assert.ok(!scrubbed.text.includes('AIzaSy'))
  assert.ok(!scrubbed.text.includes('rpa_'))
  assert.ok(!scrubbed.text.includes('AKIAIOSFODNN7EXAMPLE'))
  assert.ok(!scrubbed.text.includes('ghp_'))
  assert.ok(!scrubbed.text.includes('BEGIN PRIVATE KEY'))
})

test('detectPrimaryRepoForPath accepts MetaHuman/Ainekio repos and rejects /tmp eval sandboxes', () => {
  assert.equal(detectPrimaryRepoForPath('-home-greggles-metahuman'), 'metahuman')
  assert.equal(detectPrimaryRepoForPath('/home/greggles/Ainekio'), 'Ainekio')
  assert.equal(detectPrimaryRepoForPath('-home-greggles-ainekio-coding-lora-f6081b'), 'ainekio-coding-lora')
  assert.equal(detectPrimaryRepoForPath('-tmp-ainekio-coding-eval-run-mh-01'), null)
  assert.equal(detectPrimaryRepoForPath('/home/greggles/Desktop'), null)
})

test('extractVerifiedCodingEpisodesFromQwenJsonl accepts verified edits and rejects unverified edits and failures', () => {
  const sessionText = jsonl([
    // Episode 0: verified edit + passing test (ACCEPT, and scrub embedded token)
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:00:00.000Z',
      type: 'user',
      cwd: '/home/greggles/metahuman',
      message: { role: 'user', parts: [{ text: 'Fix foo.ts and run tests' }] },
    },
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:00:01.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
    },
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:00:02.000Z',
      type: 'assistant',
      cwd: '/home/greggles/metahuman',
      message: {
        role: 'model',
        parts: [
          { thought: true, text: 'Let me edit foo.ts first.' },
          { functionCall: { id: 'c1', name: 'edit', args: { file_path: 'foo.ts', old_string: 'a', new_string: 'b' } } },
        ],
      },
    },
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:00:03.000Z',
      type: 'tool_result',
      message: { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'edit', response: { output: 'Edited foo.ts' } } }] },
    },
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:00:04.000Z',
      type: 'assistant',
      message: {
        role: 'model',
        parts: [{ functionCall: { id: 'c2', name: 'run_shell_command', args: { command: 'pnpm test' } } }],
      },
    },
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:00:05.000Z',
      type: 'tool_result',
      message: {
        role: 'user',
        parts: [{
          functionResponse: {
            id: 'c2',
            name: 'run_shell_command',
            response: { output: 'All tests passed (token rpa_ABCDEF1234567890ABCDEF1234)\nExit Code: 0' },
          },
        }],
      },
    },
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:00:06.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'Updated foo.ts and verified pnpm test exits 0.' }] },
    },
    // Episode 1: unverified mutation (REJECT)
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:05:00.000Z',
      type: 'user',
      cwd: '/home/greggles/metahuman',
      message: { role: 'user', parts: [{ text: 'Write bar.ts' }] },
    },
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:05:01.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ functionCall: { id: 'c3', name: 'write_file', args: { file_path: 'bar.ts', content: 'x' } } }] },
    },
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:05:02.000Z',
      type: 'tool_result',
      message: { role: 'user', parts: [{ functionResponse: { id: 'c3', name: 'write_file', response: { output: 'Wrote bar.ts' } } }] },
    },
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:05:03.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'Done!' }] },
    },
    // Episode 2: nonzero final shell exit (REJECT)
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:10:00.000Z',
      type: 'user',
      cwd: '/home/greggles/metahuman',
      message: { role: 'user', parts: [{ text: 'Check build' }] },
    },
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:10:01.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ functionCall: { id: 'c4', name: 'run_shell_command', args: { command: 'pnpm build' } } }] },
    },
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:10:02.000Z',
      type: 'tool_result',
      message: { role: 'user', parts: [{ functionResponse: { id: 'c4', name: 'run_shell_command', response: { output: 'Failed\nExit Code: 1' } } }] },
    },
    {
      sessionId: 'sess-1',
      timestamp: '2026-12-16T10:10:03.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'Build failed.' }] },
    },
  ])

  const res = extractVerifiedCodingEpisodesFromQwenJsonl(sessionText, {
    wireSchemaPath: '/nonexistent/wire-schema.json',
  })

  assert.equal(res.episodes.length, 1)
  assert.equal(res.rejected.unverified_mutation, 1)
  assert.equal(res.rejected.nonzero_final_shell_exit, 1)
  assert.equal(res.redactions, 1)

  const ep = res.episodes[0]!
  assert.equal(ep.primaryRepo, 'metahuman')
  assert.equal(ep.verification.verifiedShellZero, true)
  assert.deepEqual(ep.supervisedAssistantOrdinals, [0, 1, 2])
  assert.ok(!JSON.stringify(ep).includes('rpa_'))
  assert.ok(JSON.stringify(ep).includes('<REDACTED_RUNPOD_KEY>'))
})

test('harvestVerifiedCodingTrajectories persists and deduplicates episodes in profile training memory', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-coding-bank-'))
  const prevRoot = process.env.METAHUMAN_ROOT
  const projectsDir = path.join(tmpRoot, 'qwen-projects')
  const chatsDir = path.join(projectsDir, '-home-greggles-metahuman', 'chats')
  const ignoredChatsDir = path.join(projectsDir, '-tmp-ainekio-coding-eval-run-01', 'chats')
  fs.mkdirSync(chatsDir, { recursive: true })
  fs.mkdirSync(ignoredChatsDir, { recursive: true })

  const sampleSession = jsonl([
    {
      sessionId: 'sess-harvest-1',
      timestamp: '2026-12-16T11:00:00.000Z',
      type: 'user',
      cwd: '/home/greggles/metahuman',
      message: { role: 'user', parts: [{ text: 'Inspect package.json' }] },
    },
    {
      sessionId: 'sess-harvest-1',
      timestamp: '2026-12-16T11:00:01.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ functionCall: { id: 'r1', name: 'read_file', args: { file_path: 'package.json' } } }] },
    },
    {
      sessionId: 'sess-harvest-1',
      timestamp: '2026-12-16T11:00:02.000Z',
      type: 'tool_result',
      message: { role: 'user', parts: [{ functionResponse: { id: 'r1', name: 'read_file', response: { output: '{"name":"metahuman"}' } } }] },
    },
    {
      sessionId: 'sess-harvest-1',
      timestamp: '2026-12-16T11:00:03.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'The workspace package name is metahuman.' }] },
    },
  ])
  fs.writeFileSync(path.join(chatsDir, 'sess-harvest-1.jsonl'), sampleSession, 'utf8')
  fs.writeFileSync(path.join(ignoredChatsDir, 'eval-run.jsonl'), sampleSession, 'utf8')

  const username = `coding-bank-test-${Date.now()}`
  const profileDir = path.join(process.cwd(), 'profiles', username)
  fs.mkdirSync(path.join(profileDir, 'memory', 'training'), { recursive: true })

  try {
    const first = harvestVerifiedCodingTrajectories(username, {
      qwenProjectsDir: projectsDir,
      wireSchemaPath: '/nonexistent/wire-schema.json',
    })
    assert.equal(first.scannedFiles, 1)
    assert.equal(first.added, 1)
    assert.equal(first.total, 1)

    const second = harvestVerifiedCodingTrajectories(username, {
      qwenProjectsDir: projectsDir,
      wireSchemaPath: '/nonexistent/wire-schema.json',
    })
    assert.equal(second.added, 0)
    assert.equal(second.total, 1)

    const stored = readVerifiedCodingTrajectories(username)
    assert.equal(stored.length, 1)
    assert.equal(stored[0]!.convId, 'sess-harvest-1')

    // Appending a legacy non-trajectory patch stub (no messages[]) or oversized trajectory (> 220k chars) must be ignored
    const bankFile = path.join(profileDir, 'memory', 'training', 'coding', 'verified-episodes.jsonl')
    fs.appendFileSync(bankFile, `${JSON.stringify({ schemaVersion: 1, executionId: 'legacy-stub', patch: 'diff' })}\n`, 'utf8')
    fs.appendFileSync(bankFile, `${JSON.stringify({ id: 'oversized-ep', convId: 'big', messages: [{ role: 'user', content: 'x'.repeat(DEFAULT_MAX_CODING_EPISODE_CHARS + 5000) }, { role: 'assistant', content: 'done' }] })}\n`, 'utf8')
    assert.equal(readVerifiedCodingTrajectories(username).length, 1)
  } finally {
    if (prevRoot === undefined) delete process.env.METAHUMAN_ROOT
    else process.env.METAHUMAN_ROOT = prevRoot
    fs.rmSync(tmpRoot, { recursive: true, force: true })
    fs.rmSync(profileDir, { recursive: true, force: true })
  }
})

test('extractVerifiedCodingEpisodesFromQwenJsonl supports 15 tools, masks intermediate failed turns, and rejects thinking loops', () => {
  const repeatedThought = 'We should inspect the exact same line again and again without stopping right now! '.repeat(6)
  const sessionText = jsonl([
    // Episode 0: failed first shell turn -> agent recovery via grep_search + edit + passing test
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:00:00.000Z',
      type: 'user',
      cwd: '/home/greggles/metahuman',
      message: { role: 'user', parts: [{ text: 'Locate bug with grep_search, fix it, and verify' }] },
    },
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:00:01.000Z',
      type: 'assistant',
      message: {
        role: 'model',
        parts: [{ functionCall: { id: 'fail1', name: 'run_shell_command', args: { command: 'pnpm test' } } }],
      },
    },
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:00:02.000Z',
      type: 'tool_result',
      message: {
        role: 'user',
        parts: [{ functionResponse: { id: 'fail1', name: 'run_shell_command', response: { output: 'AssertionError\nExit Code: 1' } } }],
      },
    },
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:00:03.000Z',
      type: 'assistant',
      message: {
        role: 'model',
        parts: [{ functionCall: { id: 'g1', name: 'grep_search', args: { pattern: 'buggyFn', path: 'packages/core' } } }],
      },
    },
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:00:04.000Z',
      type: 'tool_result',
      message: {
        role: 'user',
        parts: [{ functionResponse: { id: 'g1', name: 'grep_search', response: { output: 'packages/core/a.ts:10:buggyFn()' } } }],
      },
    },
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:00:05.000Z',
      type: 'assistant',
      message: {
        role: 'model',
        parts: [{ functionCall: { id: 'e1', name: 'edit', args: { file_path: 'packages/core/a.ts', old_string: 'buggyFn()', new_string: 'fixedFn()' } } }],
      },
    },
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:00:06.000Z',
      type: 'tool_result',
      message: {
        role: 'user',
        parts: [{ functionResponse: { id: 'e1', name: 'edit', response: { output: 'Updated packages/core/a.ts' } } }],
      },
    },
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:00:07.000Z',
      type: 'assistant',
      message: {
        role: 'model',
        parts: [{ functionCall: { id: 'ok1', name: 'run_shell_command', args: { command: 'pnpm test' } } }],
      },
    },
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:00:08.000Z',
      type: 'tool_result',
      message: {
        role: 'user',
        parts: [{ functionResponse: { id: 'ok1', name: 'run_shell_command', response: { output: 'PASS\nExit Code: 0' } } }],
      },
    },
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:00:09.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'Fixed and verified.' }] },
    },
    // Episode 1: degenerate thinking loop (REJECT)
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:10:00.000Z',
      type: 'user',
      cwd: '/home/greggles/metahuman',
      message: { role: 'user', parts: [{ text: 'Read file' }] },
    },
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:10:01.000Z',
      type: 'assistant',
      message: {
        role: 'model',
        parts: [
          { thought: true, text: repeatedThought },
          { functionCall: { id: 'r1', name: 'agent', args: { subagent_type: 'gemini', description: 'check', prompt: 'inspect' } } },
        ],
      },
    },
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:10:02.000Z',
      type: 'tool_result',
      message: { role: 'user', parts: [{ functionResponse: { id: 'r1', name: 'agent', response: { output: 'ok' } } }] },
    },
    {
      sessionId: 'sess-v3',
      timestamp: '2026-12-17T12:10:03.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'ok' }] },
    },
  ])

  const res = extractVerifiedCodingEpisodesFromQwenJsonl(sessionText, {
    wireSchemaPath: '/nonexistent/wire-schema.json',
  })

  assert.equal(res.episodes.length, 1)
  assert.equal(res.rejected.degenerate_thinking_loop, 1)
  // Ordinal 0 failed (Exit Code: 1) and ordinal 3 repeated `pnpm test`, so ordinals [1, 2, 4] are supervised!
  assert.deepEqual(res.episodes[0]!.supervisedAssistantOrdinals, [1, 2, 4])
  assert.equal(res.episodes[0]!.tools.length, 15)
})
