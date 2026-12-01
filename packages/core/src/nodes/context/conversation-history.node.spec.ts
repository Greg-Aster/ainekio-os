import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

const conversation = [{ role: 'user', content: 'Continue the request.', timestamp: '2026-10-10T01:35:00Z' }]
const inner = [{ role: 'assistant', content: 'An earlier private reflection.', timestamp: '2026-10-10T01:30:00Z' }]
const reads: string[] = []
let failMode: string | null = null
mock.module(new URL('../../chat-settings.ts', import.meta.url).href, {
  namedExports: { loadChatSettingsForUser: () => ({ unifiedConsciousness: true }) },
})
mock.module(new URL('../../conversation-buffer.ts', import.meta.url).href, {
  namedExports: { loadBufferForUser: (_username: string, mode: string) => {
    reads.push(mode)
    if (failMode === mode) {
      throw new Error('Profile is locked. Please unlock with your encryption password.')
    }
    return { messages: mode === 'inner' ? inner : conversation }
  } },
})
const { ConversationHistoryNode } = await import('./conversation-history.node.js')

test('conversation-only selection retains its full entries without loading inner dialogue', async () => {
  reads.length = 0
  const result = await ConversationHistoryNode.execute({}, { username: 'fixture' }, { includeInnerDialogue: false })
  assert.deepEqual(reads, ['conversation'])
  assert.deepEqual(result.history, conversation)
  assert.equal(result.innerDialogueCount, 0)
})

test('existing workflows retain unified history unless they explicitly deselect it', async () => {
  for (const properties of [{}, { includeInnerDialogue: true }]) {
    reads.length = 0
    const result = await ConversationHistoryNode.execute({}, { username: 'fixture' }, properties)
    assert.deepEqual(reads, ['conversation', 'inner'])
    assert.equal(result.innerDialogueCount, 1)
    assert.deepEqual(result.history.at(-1), conversation[0])
    assert.equal(result.history[0].meta.isInnerDialogue, true)
    assert.equal(result.history[0].meta.originalRole, 'assistant')
  }
})

test('explicit inner-buffer selection still works with implicit merging disabled', async () => {
  reads.length = 0
  const result = await ConversationHistoryNode.execute({}, { username: 'fixture' }, { mode: 'inner', includeInnerDialogue: false })
  assert.deepEqual(reads, ['inner'])
  assert.deepEqual(result.history, inner)
})

test('selected retained history has no hidden fifty-entry window', async () => {
  const original = [...conversation]
  try {
    conversation.splice(0, conversation.length, ...Array.from({ length: 80 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user', content: `Retained turn ${index}`, timestamp: String(index),
    })))
    for (const limit of [75, 0]) {
      const result = await ConversationHistoryNode.execute({}, { username: 'fixture' }, { limit, includeInnerDialogue: false })
      assert.deepEqual(result.history, limit ? conversation.slice(-limit) : conversation)
      assert.equal(result.count, limit || 80)
    }
  } finally {
    conversation.splice(0, conversation.length, ...original)
  }
})

test('locked profile and storage errors propagate instead of degrading to empty history', async () => {
  try {
    failMode = 'conversation'
    await assert.rejects(
      () => ConversationHistoryNode.execute({}, { username: 'fixture' }, { includeInnerDialogue: false }),
      /Profile is locked/,
    )
    failMode = 'inner'
    await assert.rejects(
      () => ConversationHistoryNode.execute({}, { username: 'fixture' }, { includeInnerDialogue: true }),
      /Profile is locked/,
    )
  } finally {
    failMode = null
  }
})

test('pruned flag is true only when conversation messages are actually removed', async () => {
  const original = [...conversation]
  try {
    conversation.splice(
      0,
      conversation.length,
      { role: 'system', content: 'System marker 1', timestamp: '1' },
      { role: 'system', content: 'System marker 2', timestamp: '2' },
      { role: 'system', content: 'System marker 3', timestamp: '3' },
      { role: 'user', content: 'User turn 1', timestamp: '4' },
      { role: 'assistant', content: 'Assistant turn 1', timestamp: '5' },
    )
    const unpruned = await ConversationHistoryNode.execute({}, { username: 'fixture' }, { limit: 3, includeInnerDialogue: false })
    assert.equal(unpruned.pruned, false)
    assert.equal(unpruned.count, 5)

    const pruned = await ConversationHistoryNode.execute({}, { username: 'fixture' }, { limit: 1, includeInnerDialogue: false })
    assert.equal(pruned.pruned, true)
    assert.equal(pruned.count, 4)
  } finally {
    conversation.splice(0, conversation.length, ...original)
  }
})
