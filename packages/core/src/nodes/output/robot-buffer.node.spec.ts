import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setAuditEnabled } from '../../system/audit.js'
import { loadBufferForUser } from '../../buffers/conversation-buffer.js'
import { registerProfileStorageConfigGetter, systemPaths } from '../../storage/path-builder.js'
import { createRobotBufferMessage, isInnerMonologueSpeechAction, RobotBufferNode } from './robot-buffer.node.js'

setAuditEnabled(false)

test('receipts identify display feedback separately from motion commands', () => {
  for (const [action, label] of [
    [{ type: 'faceExpression', expression: 'thinking' }, 'display thinking'],
    [{ type: 'faceExpression', expression: 'confused' }, 'display confused'],
    [{ type: 'faceExpression', displayRelease: true }, 'display release'],
    [{ type: 'requestMotion', description: 'wave' }, 'action requestMotion'],
  ] as const) {
    const record = { direction: 'inbound' as const, status: 'completed', message: 'done', actionId: 'action-1', action,
      feedback: { id: 'receipt-1', actionId: 'action-1', type: 'completed' } }
    const entry = createRobotBufferMessage(record)
    assert.equal(entry.content, `Robot ${label} completed: done`)
    assert.deepEqual(entry.meta.bridgeRecord.action, action)
    assert.equal(entry.meta.actionId, record.actionId)
  }
})

test('unidentified receipts do not invent an action identity', () => {
  assert.equal(createRobotBufferMessage({ direction: 'inbound', status: 'completed', message: 'done' }).content,
    'Robot action completed: done')
})

test('RobotBufferNode rejects anonymous, propagates identity/timestamp, and returns admitted entries', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-robot-buffer-node-'))
  const username = `robot-buf-${process.pid}-${Date.now()}`
  const prevRun = systemPaths.run
  systemPaths.run = path.join(root, 'run')
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)
  t.after(() => {
    systemPaths.run = prevRun
    fs.rmSync(root, { recursive: true, force: true })
  })

  const anon = await RobotBufferNode.execute(
    { bridgeRecord: { direction: 'outbound', status: 'sent', message: 'ignored' } },
    { username: 'anonymous' },
    {},
  )
  assert.equal(anon.persisted, false)
  assert.equal(anon.skipped, true)
  assert.deepEqual(anon.entries, [])

  const rawUuid = await RobotBufferNode.execute(
    { bridgeRecord: { direction: 'outbound', status: 'sent', message: 'ignored' } },
    { userId: '00000000-0000-4000-8000-000000000099' },
    {},
  )
  assert.equal(rawUuid.persisted, false)
  assert.equal(rawUuid.skipped, true)

  const feedbackTimestamp = '2026-10-20T12:34:56.000Z'
  const inbound = await RobotBufferNode.execute(
    {
      bridgeRecord: {
        direction: 'inbound',
        status: 'completed',
        message: 'moved',
        feedback: { id: 'fb-123', timestamp: feedbackTimestamp, type: 'completed' },
      },
    },
    { username, idempotencyKey: 'fallback-key', memoryTimestamp: '2026-10-20T00:00:00.000Z' },
    {},
  )
  assert.equal(inbound.persisted, true)
  assert.equal(inbound.entries.length, 1)
  assert.equal(inbound.entries[0].meta.idempotencyKey, 'environment-feedback:fb-123')
  assert.equal(inbound.entries[0].timestamp, Date.parse(feedbackTimestamp))

  const outboundTimestamp = '2026-10-21T01:02:03.000Z'
  const outbound = await RobotBufferNode.execute(
    { bridgeRecord: { direction: 'outbound', status: 'sent', message: 'wave' } },
    { username, idempotencyKey: 'robot-ctx-key', memoryTimestamp: outboundTimestamp },
    {},
  )
  assert.equal(outbound.persisted, true)
  assert.equal(outbound.entries.length, 1)
  assert.equal(outbound.entries[0].meta.idempotencyKey, 'robot-ctx-key')
  assert.equal(outbound.entries[0].timestamp, Date.parse(outboundTimestamp))

  const innerSpeech = await RobotBufferNode.execute(
    {
      bridgeRecord: {
        direction: 'inbound',
        status: 'completed',
        message: 'speech_played',
        actionId: 'speak-inner-1',
        action: {
          id: 'speak-inner-1',
          type: 'speak',
          metadata: { owner: 'tts-out', speechMode: 'inner', speechText: 'Private thought monitor' },
        },
        feedback: { id: 'fb-inner-1', timestamp: '2026-10-21T02:00:00.000Z', type: 'completed' },
      },
    },
    { username },
    {},
  )
  assert.equal(isInnerMonologueSpeechAction({ type: 'speak', metadata: { speechMode: 'inner' } }), true)
  assert.equal(isInnerMonologueSpeechAction({ type: 'speak', metadata: { speechMode: 'conversation' } }), false)
  assert.equal(innerSpeech.persisted, false)
  assert.equal(innerSpeech.skipped, true)
  assert.deepEqual(innerSpeech.entries, [])

  const outwardSpeech = await RobotBufferNode.execute(
    {
      bridgeRecord: {
        direction: 'inbound',
        status: 'completed',
        message: 'speech_played',
        actionId: 'speak-conv-1',
        action: {
          id: 'speak-conv-1',
          type: 'speak',
          metadata: { owner: 'tts-out', speechMode: 'conversation' },
        },
        feedback: { id: 'fb-conv-1', timestamp: '2026-10-21T02:01:00.000Z', type: 'completed' },
      },
    },
    { username },
    {},
  )
  assert.equal(outwardSpeech.persisted, true)

  const persisted = loadBufferForUser(username, 'robot').messages
  assert.equal(persisted.length, 3)
  assert.equal(persisted[0].meta.idempotencyKey, 'environment-feedback:fb-123')
  assert.equal(persisted[1].meta.idempotencyKey, 'robot-ctx-key')
  assert.equal(persisted[2].meta.idempotencyKey, 'environment-feedback:fb-conv-1')
})
