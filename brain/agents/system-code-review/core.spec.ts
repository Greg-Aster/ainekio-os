import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { setAuditEnabled, systemPaths } from '@metahuman/core'
import { parseSystemCodeReviewArgs, run, runCycle } from './core.js'

setAuditEnabled(false)

test('H4 & C2: system-code-review rejects unknown CLI args, non-object MH_TASK_PAYLOAD, and invalid usernames', () => {
  assert.deepEqual(parseSystemCodeReviewArgs([], {
    MH_TRIGGER_USERNAME: 'owner-user',
    MH_TASK_PAYLOAD: JSON.stringify({ graphContext: { taskBrief: 'Check recent errors' } }),
  }), {
    username: 'owner-user',
    taskBrief: 'Check recent errors',
  })
  assert.throws(() => parseSystemCodeReviewArgs(['--unknown'], {}), /Unknown system-code-review option/)
  assert.throws(() => parseSystemCodeReviewArgs([], { MH_TASK_PAYLOAD: 'null' }), /JSON object/)
  assert.throws(() => parseSystemCodeReviewArgs([], { MH_TASK_PAYLOAD: '[]' }), /JSON object/)
  assert.throws(() => parseSystemCodeReviewArgs([], { MH_TASK_PAYLOAD: '{bad' }), /valid JSON/)
  assert.throws(() => parseSystemCodeReviewArgs([], { MH_TRIGGER_USERNAME: '../bad' }), /Invalid username format/)
})

test('H4: system-code-review enforces owner role at entry before running planner or mutating tickets', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-scr-owner-'))
  const prevUsersDb = systemPaths.usersDb
  systemPaths.usersDb = path.join(base, 'users.json')
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [
      { id: 'u-std', username: 'standard-user', role: 'standard', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'u-guest', username: 'guest', role: 'guest', createdAt: '2026-01-01T00:00:00.000Z' },
    ],
  }))
  t.after(() => {
    systemPaths.usersDb = prevUsersDb
    fs.rmSync(base, { recursive: true, force: true })
  })

  await assert.rejects(
    runCycle({ username: 'standard-user' }),
    /System Code Review requires owner role/,
  )
  await assert.rejects(
    runCycle({ username: 'guest' }),
    /System Code Review requires owner role/,
  )

  const runtimeNonOwner = await run({ username: 'standard-user', dataDir: base }, {})
  assert.equal(runtimeNonOwner.success, false)
  assert.match(runtimeNonOwner.error || '', /requires owner role/)

  const runtimeUnknownArg = await run({ username: 'standard-user', dataDir: base }, { args: ['--bad'] })
  assert.equal(runtimeUnknownArg.success, false)
  assert.match(runtimeUnknownArg.error || '', /Unknown system-code-review option/)

  const runtimeConflict = await run(
    { username: 'owner-user', dataDir: base },
    { options: { username: 'other-user' } },
  )
  assert.equal(runtimeConflict.success, false)
  assert.match(runtimeConflict.error || '', /conflicts with the triggering user/i)
})
