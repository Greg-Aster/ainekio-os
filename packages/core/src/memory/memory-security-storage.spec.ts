import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { setAuditEnabled } from '../system/audit.js'
import { withUserContext } from '../storage/context.js'
import { initializeEncryption, lockProfile, unlockProfile } from '../security/encryption.js'
import { acquireLock, profileMemoryResetLockName } from '../system/locks.js'
import * as memoryContentFilter from './memory-content-filter.js'
import { extractMemoryContent } from './memory-content-filter.js'
import {
  computeMemoryMetrics,
  getMemoryMetrics,
  invalidateMetricsCache,
  readMetricsFromCache,
  updateMetricsCache,
  writeMetricsToCache,
} from './memory-metrics-cache.js'
import { validateEvent } from './memory-validation.js'
import * as memoryModule from './memory.js'
import {
  addTaskDependency,
  assignTaskToProject,
  captureEventWithDetails,
  clearMemoryCaptureCache,
  createProject,
  createTask,
  deleteEpisodicMemoryFile,
  deleteProject,
  deleteTask,
  getDependentTasks,
  getProject,
  getProjectTasks,
  listActiveTasks,
  listCompletedTasks,
  listEpisodicFiles,
  listProjects,
  readCapturedEpisodicEvent,
  removeTaskDependency,
  scanEpisodicMemoryRecords,
  searchMemory,
  updateEpisodicMemoryMetadata,
  updateEpisodicValidation,
  updateProject,
  updateTask,
  updateTaskStatus,
} from './memory.js'
import { registerProfileStorageConfigGetter, systemPaths } from '../storage/path-builder.js'
import { storageClient } from '../storage/storage-client.js'
import { getProfileStorageConfig } from '../auth/users.js'
import { saveIndex } from './vector-index.js'

setAuditEnabled(false)

function setupProfileFixture(
  t: test.TestContext,
  options: { encrypted?: boolean; fallbackReadonly?: boolean } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-mem-sec-'))
  const profileDir = path.join(root, 'profile-vault')
  fs.mkdirSync(profileDir, { recursive: true })
  const username = `sec-user-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const userId = `uid-${username}`
  const origUsersDb = systemPaths.usersDb
  const origLogs = systemPaths.logs
  const origRun = systemPaths.run

  systemPaths.usersDb = path.join(root, 'users.json')
  systemPaths.logs = path.join(root, 'logs')
  systemPaths.run = path.join(root, 'run')

  const storageConfig = options.fallbackReadonly
    ? {
        path: path.join(root, 'unmounted-external-drive'),
        type: 'external' as const,
        fallbackBehavior: 'readonly' as const,
      }
    : options.encrypted
      ? {
          path: profileDir,
          type: 'encrypted' as const,
          encryption: { type: 'aes256' as const },
        }
      : {
          path: profileDir,
          type: 'internal' as const,
        }

  fs.writeFileSync(
    systemPaths.usersDb,
    JSON.stringify({
      version: 1,
      users: [{ id: userId, username, role: 'owner', metadata: { profileStorage: storageConfig } }],
    }),
  )
  registerProfileStorageConfigGetter(getProfileStorageConfig)

  const password = 'fixture-encryption-password'
  if (options.encrypted) {
    initializeEncryption(profileDir, password)
  }

  t.after(() => {
    clearMemoryCaptureCache(username)
    lockProfile(profileDir)
    systemPaths.usersDb = origUsersDb
    systemPaths.logs = origLogs
    systemPaths.run = origRun
    fs.rmSync(root, { recursive: true, force: true })
  })

  const asUser = <T>(fn: () => T): Promise<T> =>
    withUserContext({ userId, username, role: 'owner' }, fn)

  return { root, profileDir, username, userId, password, asUser }
}

test('C1: captureEventWithDetails does not leak plaintext to sync logs and dead logSync/logDecision exports are removed', async t => {
  const { root, username, asUser } = setupProfileFixture(t, { encrypted: true })

  assert.equal('logSync' in memoryModule, false, 'logSync must be removed')
  assert.equal('logDecision' in memoryModule, false, 'logDecision must be removed')

  const secretText = 'SUPER_SECRET_PRIVATE_MEMORY_PLAINTEXT_TOKEN_12345'
  const result = await asUser(() =>
    captureEventWithDetails(secretText, {
      type: 'conversation',
      metadata: { cognitiveMode: 'emulation', skipDedup: true },
    }),
  )

  assert.equal(result.encrypted, true)
  assert.ok(result.filePath.endsWith('.json.enc'))
  assert.doesNotMatch(fs.readFileSync(result.filePath, 'utf8'), new RegExp(secretText))
  assert.equal(
    fs.existsSync(path.join(root, 'logs', 'sync')),
    false,
    'Capturing events must never write plaintext logs/sync/*.ndjson',
  )
  assert.equal(
    fs.existsSync(path.join(root, 'logs', 'decisions')),
    false,
  )
  // Verify encrypted record still decrypts cleanly via canonical reader
  assert.equal(readCapturedEpisodicEvent(username, result.filePath).content, secretText)
})

test('C3: taskId and projectId reject traversal, separators, null bytes, overlong IDs, and symlink escapes', async t => {
  const { root, profileDir, asUser } = setupProfileFixture(t)
  const outsideFile = path.join(root, 'outside-secret.json')
  fs.writeFileSync(outsideFile, JSON.stringify({ id: 'outside', title: 'secret', status: 'todo' }))

  const badIds = [
    '',
    '.',
    '..',
    '../outside-secret',
    '../../etc/passwd',
    'foo/bar',
    'foo\\bar',
    'task\0null',
    'has space',
    'a'.repeat(129),
  ]

  await asUser(() => {
    const validTaskPath = createTask('Legitimate task')
    const validTaskId = path.basename(validTaskPath, '.json')
    const validProjectId = createProject('Legitimate project')

    for (const badId of badIds) {
      assert.throws(() => updateTaskStatus(badId, 'done'), /Invalid taskId/)
      assert.throws(() => updateTask(badId, { title: 'x' }), /Invalid taskId/)
      assert.throws(() => deleteTask(badId), /Invalid taskId/)
      assert.throws(() => getProject(badId), /Invalid projectId/)
      assert.throws(() => updateProject(badId, { title: 'x' }), /Invalid projectId/)
      assert.throws(() => deleteProject(badId), /Invalid projectId/)
      assert.throws(() => getProjectTasks(badId), /Invalid projectId/)
      assert.throws(() => getDependentTasks(badId), /Invalid taskId/)
      assert.throws(() => addTaskDependency(badId, validTaskId), /Invalid taskId/)
      assert.throws(() => addTaskDependency(validTaskId, badId), /Invalid dependsOnId/)
      assert.throws(() => removeTaskDependency(badId, validTaskId), /Invalid taskId/)
      assert.throws(() => removeTaskDependency(validTaskId, badId), /Invalid dependsOnId/)
      assert.throws(() => assignTaskToProject(badId, validProjectId), /Invalid taskId/)
      assert.throws(() => assignTaskToProject(validTaskId, badId), /Invalid projectId/)
      assert.throws(() => createTask('Bad proj ref', { projectId: badId }), /Invalid projectId/)
    }

    // Plant a symlink inside tasks/active pointing outside profile root
    const symlinkTaskPath = path.join(profileDir, 'memory', 'tasks', 'active', 'evil-link.json')
    fs.symlinkSync(outsideFile, symlinkTaskPath)
    assert.throws(() => updateTaskStatus('evil-link', 'done'), /symbolic link|escapes/i)
    assert.throws(() => updateTask('evil-link', { title: 'pwned' }), /symbolic link|escapes/i)
    assert.throws(() => deleteTask('evil-link'), /symbolic link|escapes/i)
    assert.throws(() => assignTaskToProject('evil-link', validProjectId), /symbolic link|escapes/i)

    // Plant a symlink inside tasks/projects pointing outside profile root
    const symlinkProjPath = path.join(profileDir, 'memory', 'tasks', 'projects', 'evil-proj.json')
    fs.symlinkSync(outsideFile, symlinkProjPath)
    assert.throws(() => getProject('evil-proj'), /symbolic link|escapes/i)
    assert.throws(() => updateProject('evil-proj', { title: 'pwned' }), /symbolic link|escapes/i)

    // Outside file remains untouched
    assert.equal(JSON.parse(fs.readFileSync(outsideFile, 'utf8')).title, 'secret')
  })
})

test('H2: validateEvent truncation is strictly idempotent and captureEventWithDetails rejects invalid events', async t => {
  const { username, asUser } = setupProfileFixture(t)

  // Oversized content and response: truncation reserves suffix length so re-validation has zero warnings
  const hugeContent = 'A'.repeat(55_000)
  const hugeResponse = 'B'.repeat(55_000)
  const res1 = validateEvent({
    id: 'evt-trunc-1',
    timestamp: '2026-08-29T12:00:00.000Z',
    content: hugeContent,
    response: hugeResponse,
    type: 'conversation',
  })
  assert.equal(res1.valid, true)
  assert.ok(res1.warnings.length >= 2)
  assert.ok(res1.sanitized!.content.length <= 50_000)
  assert.ok(res1.sanitized!.content.endsWith('... [truncated]'))
  assert.ok(res1.sanitized!.response!.length <= 50_000)
  assert.ok(res1.sanitized!.response!.endsWith('... [truncated]'))

  const revalidate1 = validateEvent(res1.sanitized!)
  assert.equal(revalidate1.valid, true)
  assert.deepEqual(revalidate1.warnings, [])
  assert.deepEqual(revalidate1.errors, [])

  // Oversized metadata with heavy JSON escaping (quotes & newlines)
  const heavyEscapeValue = '"line\nwith\\quotes"'.repeat(500)
  const hugeMetadata: Record<string, any> = {
    cognitiveMode: 'dual',
    conversationId: 'conv-1',
  }
  for (let i = 0; i < 30; i++) {
    hugeMetadata[`field_"${i}"`] = heavyEscapeValue
  }
  const res2 = validateEvent({
    id: 'evt-trunc-2',
    timestamp: '2026-08-29T12:00:00.000Z',
    content: 'Metadata truncation test',
    type: 'tool_invocation',
    metadata: hugeMetadata,
  })
  assert.equal(res2.valid, true)
  assert.ok(res2.warnings.length >= 1)
  assert.equal(res2.sanitized!.metadata!._truncated, true)
  assert.ok(Number(res2.sanitized!.metadata!._truncatedFields) > 0)
  assert.ok(
    JSON.stringify(res2.sanitized!.metadata).length <= 100_000,
    `Truncated metadata length ${JSON.stringify(res2.sanitized!.metadata).length} exceeded 100000`,
  )

  const revalidate2 = validateEvent(res2.sanitized!)
  assert.equal(revalidate2.valid, true)
  assert.deepEqual(revalidate2.warnings, [])
  assert.deepEqual(revalidate2.errors, [])

  // Truncated capture persists cleanly and is readable by scanEpisodicMemoryRecords without normalization error
  const captured = await asUser(() =>
    captureEventWithDetails(hugeContent, {
      type: 'conversation',
      response: hugeResponse,
      metadata: { ...hugeMetadata, cognitiveMode: 'emulation', skipDedup: true },
    }),
  )
  const reread = readCapturedEpisodicEvent(username, captured.filePath)
  assert.ok(reread.content.length <= 50_000)
  assert.equal(reread.metadata?._truncated, true)

  // Invalid events MUST throw and MUST NOT persist to disk
  const countBefore = [...scanEpisodicMemoryRecords(username)].length
  await assert.rejects(
    asUser(() => captureEventWithDetails('', { metadata: { cognitiveMode: 'emulation' } })),
    /Invalid episodic event/i,
  )
  const circular: Record<string, any> = {}
  circular.self = circular
  await assert.rejects(
    asUser(() => captureEventWithDetails('Valid content with circular meta', { metadata: circular as any })),
    /Invalid episodic event/i,
  )
  assert.equal([...scanEpisodicMemoryRecords(username)].length, countBefore)
})

test('H3 & L1: tasks, projects, searchMemory, and listEpisodicFiles encrypt via storageClient and fail closed when locked/fallback/resetting', async t => {
  const { profileDir, username, password, asUser } = setupProfileFixture(t, { encrypted: true })

  let taskAId = ''
  let taskBId = ''
  let projId = ''

  await asUser(() => {
    // L1: createTask preserves optional fields + encrypts to .json.enc
    projId = createProject('Encrypted Project', { description: 'Alpha', priority: 'P1', source: 'user' })
    const taskAPath = createTask('Encrypted Task A', {
      description: 'FindableTaskKeyword',
      priority: 'P1',
      projectId: projId,
      source: 'reflection',
      sourceId: 'evt-source-1',
      estimatedMinutes: 45,
      actualMinutes: 15,
    })
    assert.ok(taskAPath.endsWith('.json.enc'), `Expected encrypted task path, got ${taskAPath}`)
    assert.doesNotMatch(fs.readFileSync(taskAPath, 'utf8'), /FindableTaskKeyword/)
    taskAId = path.basename(taskAPath, '.json.enc')

    const taskBPath = createTask('Encrypted Task B', { priority: 'P2' })
    taskBId = path.basename(taskBPath, '.json.enc')

    const active = listActiveTasks()
    assert.equal(active.length, 2)
    const loadedA = active.find(t => t.id === taskAId)!
    assert.equal(loadedA.projectId, projId)
    assert.equal(loadedA.source, 'reflection')
    assert.equal(loadedA.sourceId, 'evt-source-1')
    assert.equal(loadedA.estimatedMinutes, 45)
    assert.equal(loadedA.actualMinutes, 15)

    // Dependencies + project assignment + updates work through encrypted storage
    assert.equal(addTaskDependency(taskBId, taskAId), true)
    assert.equal(listActiveTasks().find(t => t.id === taskBId)?.dependencies?.includes(taskAId), true)
    assert.equal(removeTaskDependency(taskBId, taskAId), true)
    assert.equal(assignTaskToProject(taskBId, projId), true)
    assert.equal(getProjectTasks(projId).length, 2)

    updateTask(taskAId, { title: 'Encrypted Task A Updated' })
    assert.equal(listActiveTasks().find(t => t.id === taskAId)?.title, 'Encrypted Task A Updated')

    updateTaskStatus(taskAId, 'done')
    assert.equal(listActiveTasks().length, 1)
    assert.equal(listCompletedTasks().length, 1)
    assert.equal(getProject(projId)?.title, 'Encrypted Project')
    assert.equal(listProjects().find(p => p.id === projId)?.progress, 50)

    const updatedProj = updateProject(projId, { description: 'Beta' })
    assert.equal(updatedProj?.description, 'Beta')

    // Capture encrypted episodic memory + encrypted semantic note for searchMemory/listEpisodicFiles
    const cap = captureEventWithDetails('EncryptedEpisodicSearchNeedle', {
      type: 'observation',
      metadata: { cognitiveMode: 'emulation', skipDedup: true },
    })
    assert.ok(cap.filePath.endsWith('.json.enc'))
    const semWrite = storageClient.writeSync({
      username,
      category: 'memory',
      subcategory: 'semantic',
      relativePath: 'note.md',
      data: 'EncryptedSemanticSearchNeedle',
    })
    assert.equal(semWrite.success, true)

    assert.equal(listEpisodicFiles().length, 1)
    assert.ok(listEpisodicFiles()[0].endsWith('.json.enc'))

    const episodicHits = searchMemory('EncryptedEpisodicSearchNeedle')
    assert.equal(episodicHits.length, 1)
    const semanticHits = searchMemory('EncryptedSemanticSearchNeedle')
    assert.equal(semanticHits.length, 1)
    const taskHits = searchMemory('FindableTaskKeyword')
    assert.equal(taskHits.length, 1)

    // Delete task archives encrypted and removes source
    const archivePath = deleteTask(taskBId)
    assert.ok(archivePath.endsWith('.json.enc'))
    assert.equal(listActiveTasks().length, 0)
  })

  // Lock profile -> ALL task, project, episodic list, and search operations fail closed!
  lockProfile(profileDir)
  await asUser(() => {
    assert.throws(() => listActiveTasks(), /locked/i)
    assert.throws(() => listCompletedTasks(), /locked/i)
    assert.throws(() => createTask('Blocked while locked'), /locked/i)
    assert.throws(() => updateTaskStatus(taskAId, 'todo'), /locked/i)
    assert.throws(() => updateTask(taskAId, { title: 'Blocked' }), /locked/i)
    assert.throws(() => deleteTask(taskAId), /locked/i)
    assert.throws(() => createProject('Blocked'), /locked/i)
    assert.throws(() => getProject(projId), /locked/i)
    assert.throws(() => updateProject(projId, { title: 'Blocked' }), /locked/i)
    assert.throws(() => listProjects(), /locked/i)
    assert.throws(() => addTaskDependency(taskAId, taskBId), /locked/i)
    assert.throws(() => removeTaskDependency(taskAId, taskBId), /locked/i)
    assert.throws(() => assignTaskToProject(taskAId, projId), /locked/i)
    assert.throws(() => searchMemory('EncryptedEpisodicSearchNeedle'), /locked/i)
    assert.throws(() => listEpisodicFiles(), /locked/i)
  })

  // Unlock and verify reset lock blocks task/project writes
  assert.equal(unlockProfile(profileDir, password), true)
  const resetLock = acquireLock(profileMemoryResetLockName(username), { exitOnSignal: false })
  try {
    await asUser(() => {
      assert.throws(() => createTask('Blocked during reset'), /resetting its memory/i)
      assert.throws(() => createProject('Blocked during reset'), /resetting its memory/i)
      assert.throws(() => updateTaskStatus(taskAId, 'todo'), /resetting its memory/i)
    })
  } finally {
    resetLock.release()
  }
})

test('H3 fallback: read-only fallback mode blocks episodic, task, and project writes', async t => {
  const { username, asUser } = setupProfileFixture(t, { fallbackReadonly: true })

  await asUser(() => {
    assert.throws(
      () => captureEventWithDetails('Must not write to fallback', { metadata: { cognitiveMode: 'emulation' } }),
      /read-only fallback/i,
    )
    assert.throws(() => createTask('Must not write task to fallback'), /read-only fallback/i)
    assert.throws(() => createProject('Must not write project to fallback'), /read-only fallback/i)
    assert.throws(
      () => deleteEpisodicMemoryFile(username, '2026/08/29/evt.json'),
      /read-only fallback/i,
    )
    assert.throws(
      () => updateEpisodicValidation(username, '2026/08/29/evt.json', { status: 'correct' }),
      /read-only fallback/i,
    )
    assert.throws(
      () => updateEpisodicMemoryMetadata({
        username,
        relativePath: '2026/08/29/evt.json',
        expectedId: 'evt-1',
        tags: [],
        entities: [],
        metadata: { processed: true, processedAt: '2026-08-29T12:00:00.000Z', organizerStatus: 'skipped' },
      }),
      /read-only fallback/i,
    )
  })
})

test('C5: deleteEpisodicMemoryFile and updateEpisodicValidation enforce confinement, symlinks, encryption, locks, and reset guards', async t => {
  const { root, profileDir, username, password, asUser } = setupProfileFixture(t, { encrypted: true })

  const cap1 = await asUser(() =>
    captureEventWithDetails('Episodic validation target', {
      type: 'conversation',
      metadata: { cognitiveMode: 'emulation', skipDedup: true },
    }),
  )
  const cap2 = await asUser(() =>
    captureEventWithDetails('Episodic delete target', {
      type: 'conversation',
      metadata: { cognitiveMode: 'emulation', skipDedup: true },
    }),
  )
  const episodicRoot = path.join(profileDir, 'memory', 'episodic')
  const rel1Enc = path.relative(episodicRoot, cap1.filePath)
  const rel1Logical = rel1Enc.replace(/\.enc$/, '')
  const rel2Enc = path.relative(episodicRoot, cap2.filePath)

  // Validate using logical .json path on an AES-256 profile -> updates encrypted file atomically without plaintext downgrade
  const validated = updateEpisodicValidation(username, rel1Logical, { status: 'correct', by: 'owner' })
  assert.equal(validated.encrypted, true)
  assert.equal(validated.validation.status, 'correct')
  assert.equal(fs.existsSync(cap1.filePath), true)
  assert.equal(fs.existsSync(cap1.filePath.replace(/\.enc$/, '')), false)
  assert.doesNotMatch(fs.readFileSync(cap1.filePath, 'utf8'), /Episodic validation target/)
  const reread = readCapturedEpisodicEvent(username, cap1.filePath)
  assert.equal(reread.validation?.status, 'correct')
  assert.equal(reread.validation?.by, 'owner')

  // Reject path traversal, invalid status, non-JSON, and escaping symlinks
  assert.throws(() => deleteEpisodicMemoryFile(username, '../../etc/passwd.json'), /escapes its profile root/i)
  assert.throws(() => updateEpisodicValidation(username, '../escape.json', { status: 'correct' }), /escapes its profile root/i)
  assert.throws(() => deleteEpisodicMemoryFile(username, 'not-json.txt'), /Unsupported episodic memory file/i)
  assert.throws(
    () => updateEpisodicValidation(username, rel1Logical, { status: 'bogus' as any }),
    /must be "correct" or "incorrect"/,
  )

  const outsideTarget = path.join(root, 'outside-memory.json')
  fs.writeFileSync(outsideTarget, JSON.stringify({ id: 'out', timestamp: '2026-08-29T00:00:00Z', content: 'outside' }))
  const symlinkPath = path.join(episodicRoot, 'escape-link.json')
  fs.symlinkSync(outsideTarget, symlinkPath)
  assert.throws(() => deleteEpisodicMemoryFile(username, 'escape-link.json'), /symbolic link|escapes/i)
  assert.throws(() => updateEpisodicValidation(username, 'escape-link.json', { status: 'incorrect' }), /symbolic link|escapes/i)
  assert.equal(fs.existsSync(outsideTarget), true)

  // Missing file throws ENOENT
  assert.throws(
    () => deleteEpisodicMemoryFile(username, '2026/08/29/does-not-exist.json'),
    (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
  )

  // Reset lock blocks delete and validation
  const resetLock = acquireLock(profileMemoryResetLockName(username), { exitOnSignal: false })
  try {
    assert.throws(() => deleteEpisodicMemoryFile(username, rel2Enc), /resetting its memory/i)
    assert.throws(() => updateEpisodicValidation(username, rel1Enc, { status: 'incorrect' }), /resetting its memory/i)
  } finally {
    resetLock.release()
  }

  // Locked AES-256 profile blocks delete and validation
  lockProfile(profileDir)
  assert.throws(() => deleteEpisodicMemoryFile(username, rel2Enc), /locked/i)
  assert.throws(() => updateEpisodicValidation(username, rel1Enc, { status: 'incorrect' }), /locked/i)

  // Unlock and delete cleanly
  assert.equal(unlockProfile(profileDir, password), true)
  const deleted = deleteEpisodicMemoryFile(username, rel2Enc)
  assert.equal(deleted.deleted, true)
  assert.equal(deleted.encrypted, true)
  assert.equal(fs.existsSync(cap2.filePath), false)
})

test('H4 & M7: memory-metrics-cache recursively counts encrypted YYYY/MM/DD memories, passes explicit profileName to index status, encrypts cache, propagates locks, and coalesces in-flight calls', async t => {
  const { profileDir, username, password, asUser } = setupProfileFixture(t, { encrypted: true })

  // Capture encrypted memories across nested YYYY/MM/DD and category subdirs
  await asUser(() => {
    captureEventWithDetails('Nested conversation one', {
      type: 'conversation',
      timestamp: new Date().toISOString(),
      metadata: { cognitiveMode: 'emulation', skipDedup: true },
    })
    captureEventWithDetails('Nested summary one', {
      type: 'summary',
      timestamp: new Date().toISOString(),
      metadata: { cognitiveMode: 'emulation', skipDedup: true },
    })
    captureEventWithDetails('Recent tool call', {
      type: 'tool_invocation',
      timestamp: new Date().toISOString(),
      metadata: { cognitiveMode: 'emulation', skipDedup: true },
    })
    captureEventWithDetails('Recent file op', {
      type: 'file_read',
      timestamp: new Date().toISOString(),
      metadata: { cognitiveMode: 'emulation', skipDedup: true },
    })
  })

  // Save a real vector index for this profile (2 of 4 memories indexed => 50% coverage)
  saveIndex(
    {
      meta: { model: 'qwen3-embedding-0.6b', provider: 'fixture', dimensions: 2, items: 2, createdAt: new Date().toISOString() },
      data: [
        { id: 'v1', path: '', type: 'episodic', text: 'a', vector: [1, 0] },
        { id: 'v2', path: '', type: 'episodic', text: 'b', vector: [0, 1] },
      ],
    },
    undefined,
    username,
  )

  // Compute WITHOUT ambient ALS context (verifies explicit profileName passed to getIndexStatus & scanEpisodicMemoryRecords)
  const metrics = await getMemoryMetrics(username, { forceFresh: true })
  assert.equal(metrics.totalMemories, 4)
  assert.equal(metrics.memoriesByType.conversation, 1)
  assert.equal(metrics.memoriesByType.summary, 1)
  assert.equal(metrics.memoriesByType.tool_invocation, 1)
  assert.equal(metrics.memoriesByType.file_read, 1)
  assert.equal(metrics.conversationSummaries, 1)
  assert.equal(metrics.recentToolInvocations, 1)
  assert.equal(metrics.recentFileOperations, 1)
  assert.equal(metrics.vectorIndexCoverage, 50)

  // Cache file is written encrypted via storageClient (no plaintext state/memory-metrics.json)
  const plainCachePath = path.join(profileDir, 'state', 'memory-metrics.json')
  const encCachePath = `${plainCachePath}.enc`
  assert.equal(fs.existsSync(plainCachePath), false)
  assert.equal(fs.existsSync(encCachePath), true)
  assert.doesNotMatch(fs.readFileSync(encCachePath, 'utf8'), /totalMemories/)

  // Cache hit returns the persisted metrics
  const cached = await readMetricsFromCache(username)
  assert.equal(cached?.totalMemories, 4)

  // Coalescing: concurrent computeMemoryMetrics calls for the same profile share one scan
  const origReaddirSync = fs.readdirSync.bind(fs)
  let episodicRootReads = 0
  const episodicRoot = path.join(profileDir, 'memory', 'episodic')
  const readdirMock = t.mock.method(fs, 'readdirSync', ((target: fs.PathLike, ...args: any[]) => {
    if (path.resolve(String(target)) === episodicRoot) episodicRootReads += 1
    return (origReaddirSync as any)(target, ...args)
  }) as typeof fs.readdirSync)

  const [m1, m2, m3] = await Promise.all([
    computeMemoryMetrics(username),
    computeMemoryMetrics(username),
    computeMemoryMetrics(username),
  ])
  readdirMock.mock.restore()
  assert.equal(episodicRootReads, 1, 'Concurrent computeMemoryMetrics calls must coalesce into one scan')
  assert.deepEqual(m1, m2)
  assert.deepEqual(m2, m3)

  // Locked profile MUST propagate errors (never return zeros or serve/write cache while locked)
  lockProfile(profileDir)
  await assert.rejects(() => getMemoryMetrics(username), /locked/i)
  await assert.rejects(() => computeMemoryMetrics(username), /locked/i)
  await assert.rejects(() => readMetricsFromCache(username), /locked/i)
  await assert.rejects(() => writeMetricsToCache(username, metrics), /locked/i)
  await assert.rejects(() => updateMetricsCache(username), /locked/i)
  await assert.rejects(() => invalidateMetricsCache(username), /locked/i)

  // Unlock and invalidate cleanly removes the encrypted cache file
  assert.equal(unlockProfile(profileDir, password), true)
  await invalidateMetricsCache(username)
  assert.equal(fs.existsSync(encCachePath), false)
})

test('M3: extractMemoryContent aligns with vector-index modes and removes dead exports', () => {
  assert.equal('shouldIncludeMemory' in memoryContentFilter, false)
  assert.equal('getMemoryContentModeSync' in memoryContentFilter, false)
  assert.equal('clearMemoryContentModeCache' in memoryContentFilter, false)

  // 'agent' mode includes reflection, reflection_summary, summary, tool_invocation
  assert.equal(extractMemoryContent({ type: 'reflection', content: 'Reflected insight' }, 'agent'), 'Reflected insight')
  assert.equal(extractMemoryContent({ type: 'reflection_summary', content: 'Reflection summary' }, 'agent'), 'Reflection summary')
  assert.equal(extractMemoryContent({ type: 'summary', content: 'Conversation summary' }, 'agent'), 'Conversation summary')
  assert.equal(extractMemoryContent({ type: 'tool_invocation', content: 'Called weather tool' }, 'agent'), 'Called weather tool')

  // 'all' mode includes BOTH content and legacy response without duplicating
  assert.equal(
    extractMemoryContent({ type: 'conversation', content: 'Hi', response: 'Hello there!' }, 'all'),
    'Hi\n\nAssistant: Hello there!',
  )
  assert.equal(
    extractMemoryContent({ type: 'conversation', content: 'Hi\n\nAssistant: Hello there!', response: 'Hello there!' }, 'all'),
    'Hi\n\nAssistant: Hello there!',
  )
  assert.equal(
    extractMemoryContent({ type: 'conversation', content: '', response: 'Response only' }, 'all'),
    'Response only',
  )

  // 'user' mode excludes reflection_summary and summary (matching reflection)
  assert.equal(extractMemoryContent({ type: 'reflection', content: 'Ref' }, 'user'), null)
  assert.equal(extractMemoryContent({ type: 'reflection_summary', content: 'Ref sum' }, 'user'), null)
  assert.equal(extractMemoryContent({ type: 'summary', content: 'Sum' }, 'user'), null)
})
