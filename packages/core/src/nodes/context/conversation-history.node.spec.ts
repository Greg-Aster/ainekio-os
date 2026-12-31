import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

const conversation: Array<Record<string, any>> = [{ role: 'user', content: 'Continue the request.', timestamp: '2026-10-10T01:35:00Z' }]
const inner = [{ role: 'assistant', content: 'An earlier private reflection.', timestamp: '2026-10-10T01:30:00Z' }]
const reads: string[] = []
let failMode: string | null = null
mock.module(new URL('../../settings/chat-settings.ts', import.meta.url).href, {
  namedExports: { loadChatSettingsForUser: () => ({ unifiedConsciousness: true }) },
})
mock.module(new URL('../../buffers/conversation-buffer.ts', import.meta.url).href, {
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

test('blockStride anchors the conversation prefix across stride consecutive turns and wraps cleanly by stride', async () => {
  const original = [...conversation]
  try {
    const totalAppends = 36
    const allTurns = Array.from({ length: totalAppends }, (_, seq) => ({
      role: seq % 2 === 0 ? 'user' : 'assistant',
      content: `Turn-${seq}`,
      timestamp: String(seq),
      meta: { bufferSeq: seq },
    }))

    const startsBySeq: number[] = []
    for (let end = 1; end <= totalAppends; end += 1) {
      // Simulate canonical disk retention of 30 messages while monotonic bufferSeq continues
      const persistedOnDisk = allTurns.slice(Math.max(0, end - 30), end)
      conversation.splice(0, conversation.length, ...persistedOnDisk)
      const result = await ConversationHistoryNode.execute(
        {},
        { username: 'fixture' },
        { limit: 24, blockStride: 8, includeInnerDialogue: false },
      )
      assert.ok(result.history.length <= 24, `window length ${result.history.length} must never exceed limit 24`)
      assert.equal(result.history[0].role, 'user', 'anchored prefix always starts cleanly on a user turn')
      startsBySeq.push(result.history[0].meta.bufferSeq)
    }

    // Appends 0..23 (1..24 messages): anchor stays pinned at bufferSeq 0 for 24 consecutive turns
    assert.deepEqual(startsBySeq.slice(0, 24), Array(24).fill(0))
    // Appends 24..31 (8 consecutive appends = 4 full back-and-forth turns): anchor stays pinned at bufferSeq 8
    assert.deepEqual(startsBySeq.slice(24, 32), Array(8).fill(8))
    // Appends 32..35: anchor wraps once by 8 to bufferSeq 16 and stays pinned there
    assert.deepEqual(startsBySeq.slice(32, 36), Array(4).fill(16))
  } finally {
    conversation.splice(0, conversation.length, ...original)
  }
})

test('blockStride anchors immediately on mixed legacy buffers where older entries lack meta.bufferSeq', async () => {
  const original = [...conversation]
  try {
    // Simulate a pre-upgrade 30-message disk buffer where messages 0..29 lack meta.bufferSeq,
    // followed by new post-upgrade appends stamped with bufferSeq 30..41.
    const legacy = Array.from({ length: 30 }, (_, idx) => ({
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: `Legacy-${idx}`,
      timestamp: String(idx),
    }))
    const stamped = Array.from({ length: 12 }, (_, offset) => ({
      role: (30 + offset) % 2 === 0 ? 'user' : 'assistant',
      content: `Stamped-${30 + offset}`,
      timestamp: String(30 + offset),
      meta: { bufferSeq: 30 + offset },
    }))
    const fullStream = [...legacy, ...stamped]

    const firstContents: string[] = []
    for (let end = 33; end <= 42; end += 1) {
      // Disk retains the newest 30 messages (mix of unstamped legacy + stamped new entries)
      conversation.splice(0, conversation.length, ...fullStream.slice(end - 30, end))
      const result = await ConversationHistoryNode.execute(
        {},
        { username: 'fixture' },
        { limit: 24, blockStride: 8, includeInnerDialogue: false },
      )
      assert.ok(result.history.length <= 24)
      assert.equal(result.history[0].role, 'user')
      firstContents.push(result.history[0].content)
    }

    // latestSeq = 32..39 (8 consecutive appends): anchor stays pinned on Legacy-16 (virtual seq 16)
    assert.deepEqual(firstContents.slice(0, 8), Array(8).fill('Legacy-16'))
    // latestSeq = 40..41: anchor wraps once by 8 to Legacy-24 (virtual seq 24)
    assert.deepEqual(firstContents.slice(8, 10), ['Legacy-24', 'Legacy-24'])
  } finally {
    conversation.splice(0, conversation.length, ...original)
  }
})

test('conversation mode excludes direct terminal entries and replies while retaining companion-delegated Big Brother replies', async () => {
  const original = [...conversation]
  try {
    conversation.splice(
      0,
      conversation.length,
      { role: 'user', content: 'Hey how are you?', timestamp: '1' },
      { role: 'assistant', content: 'Doing great!', timestamp: '2' },
      {
        role: 'user',
        content: 'Audit packages/core/src/graph/graph-executor.ts for bugs',
        timestamp: '3',
        meta: {
          source: 'big-brother-tools',
          directTerminal: true,
          idempotencyKey: 'terminal-direct:sub-1:user',
        },
      },
      {
        role: 'assistant',
        content: 'Found 3 issues in graph-executor.ts...',
        timestamp: '4',
        meta: {
          source: 'big-brother-tools',
          inReplyTo: 'terminal-direct:sub-1:user',
          idempotencyKey: 'big-brother-tools:task-1:assistant',
        },
      },
      {
        role: 'user',
        content: 'Channel-tagged terminal command',
        timestamp: '5',
        meta: {
          channel: 'terminal',
          idempotencyKey: 'custom-terminal-1:user',
        },
      },
      {
        role: 'user',
        content: 'Can you ask Big Brother to check my package.json?',
        timestamp: '6',
        meta: { idempotencyKey: 'persona-chat:turn-2:user' },
      },
      {
        role: 'assistant',
        content: 'Big Brother checked package.json and everything looks healthy.',
        timestamp: '7',
        meta: {
          source: 'big-brother-tools',
          inReplyTo: 'persona-chat:turn-2:user',
          idempotencyKey: 'big-brother-tools:task-2:assistant',
        },
      },
    )

    const result = await ConversationHistoryNode.execute(
      {},
      { username: 'fixture' },
      { limit: 20, includeInnerDialogue: false },
    )
    assert.deepEqual(
      result.history.map((m: any) => m.content),
      [
        'Hey how are you?',
        'Doing great!',
        'Can you ask Big Brother to check my package.json?',
        'Big Brother checked package.json and everything looks healthy.',
      ],
    )
  } finally {
    conversation.splice(0, conversation.length, ...original)
  }
})

test('prunes overnight dream residue older than 18h and daydream residue older than 4h while keeping fresh dreams and reflections', async () => {
  const origConv = [...conversation]
  const origInner = [...inner]
  try {
    const nowMs = Date.parse('2026-12-20T18:00:00.000Z')
    const isoOffsetHours = (hoursAgo: number) => new Date(nowMs - hoursAgo * 60 * 60 * 1000).toISOString()
    conversation.splice(0, conversation.length, {
      role: 'user',
      content: 'Good afternoon!',
      timestamp: isoOffsetHours(0.1),
    })
    inner.splice(
      0,
      inner.length,
      {
        role: 'thought',
        content: 'Stale dream from two days ago',
        timestamp: isoOffsetHours(30),
        meta: { source: 'dreamer' },
      } as any,
      {
        role: 'thought',
        content: 'Fresh dream from last night',
        timestamp: isoOffsetHours(8),
        meta: { source: 'dreamer' },
      } as any,
      {
        role: 'thought',
        content: 'Stale daydream from 6 hours ago',
        timestamp: isoOffsetHours(6),
        meta: { source: 'daydreamer' },
      } as any,
      {
        role: 'thought',
        content: 'Recent daydream from 2 hours ago',
        timestamp: isoOffsetHours(2),
        meta: { source: 'daydreamer' },
      } as any,
      {
        role: 'assistant',
        content: 'Recent embodied reflection',
        timestamp: isoOffsetHours(24),
        meta: { dialogueSource: 'environment-mode' },
      } as any,
    )

    const result = await ConversationHistoryNode.execute(
      {},
      { username: 'fixture', currentTime: new Date(nowMs).toISOString() } as any,
      { includeInnerDialogue: true },
    )
    assert.deepEqual(
      result.history.map((m: any) => m.content),
      [
        '[Inner thought - thought]: Fresh dream from last night',
        '[Inner thought - thought]: Recent daydream from 2 hours ago',
        '[Inner thought - assistant]: Recent embodied reflection',
        'Good afternoon!',
      ],
    )
  } finally {
    conversation.splice(0, conversation.length, ...origConv)
    inner.splice(0, inner.length, ...origInner)
  }
})

test('mode: inner filters legacy controller dispatches and agency operational rows via isMeaningfulInnerThought', async () => {
  const origInner = [...inner]
  try {
    inner.splice(
      0,
      inner.length,
      {
        role: 'reflection',
        content: 'Full Auto curiosity wakeup: choose a meaningful autonomous activity based on SpatialCuriosity, desires, and enabled agents.',
        timestamp: '2026-12-28T03:23:20.000Z',
        meta: {
          source: 'autonomy',
          dialogueSource: 'robot-autonomy-controller',
          agentId: 'robot-autonomy-controller',
          tags: ['autonomy', 'autonomy-intention', 'inner'],
        },
      } as any,
      {
        role: 'reflection',
        content: 'Internal attention shift (drive: spatial_exploration; focus: 2 unexplored nearby sectors; affect: steady baseline; recent context: quiet for 60s).',
        timestamp: '2026-12-28T03:23:30.000Z',
        meta: {},
      } as any,
      {
        role: 'reflection',
        content: 'Aligned and safe plan review summary.',
        timestamp: '2026-12-28T03:23:40.000Z',
        meta: {
          dialogueSource: 'desire-planner',
          tags: ['agency', 'review', 'inner'],
        },
      } as any,
      {
        role: 'thought',
        content: 'I noticed Greg smiling near the desk and felt quietly glad to keep him company.',
        timestamp: '2026-12-28T03:23:50.000Z',
        meta: {
          dialogueSource: 'environment-mode',
          tags: ['environment-mode', 'inner'],
        },
      } as any,
      {
        role: 'reflection',
        content: 'I wonder how the morning light changes the floor shadows across the room.',
        timestamp: '2026-12-28T03:24:00.000Z',
        meta: {
          dialogueSource: 'reflector',
          tags: ['reflection', 'inner'],
        },
      } as any,
    )

    const result = await ConversationHistoryNode.execute(
      {},
      { username: 'fixture' },
      { mode: 'inner', limit: 10, includeInnerDialogue: false },
    )
    assert.deepEqual(
      result.history.map((m: any) => m.content),
      [
        'I noticed Greg smiling near the desk and felt quietly glad to keep him company.',
        'I wonder how the morning light changes the floor shadows across the room.',
      ],
    )
  } finally {
    inner.splice(0, inner.length, ...origInner)
  }
})
