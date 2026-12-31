import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { setAuditEnabled } from '../system/audit.js'
import { withUserContext } from '../storage/context.js'
import { initializeEncryption, lockProfile } from '../security/encryption.js'
import { eventBus } from '../infrastructure/event-bus/client.js'
import { getDefaultPersonaCore, loadPersonaCore, savePersonaCore, type PersonaCore } from '../auth/identity.js'
import { registerProfileStorageConfigGetter, systemPaths } from '../storage/path-builder.js'
import { getProfileStorageConfig } from '../auth/users.js'
import { applyPersonaDraft, mergePersonaDraft, type MergeStrategy } from './merger.js'

setAuditEnabled(false)
eventBus.disconnect()

test('persona drafts merge only into canonical persona fields', () => {
  const current = getDefaultPersonaCore()
  const { updated, diff } = mergePersonaDraft(current, {
    traits: { openness: 0.9 },
    communicationStyle: {
      tone: ['direct'],
      verbosity: 'concise',
      emphasis: 'concrete evidence',
    },
    interests: ['robotics'],
    background: 'Builds local-first systems.',
    currentFocus: ['MetaHuman OS'],
    confidence: { overall: 100, categories: {} },
  })

  assert.equal(updated.personality.traits?.openness, 0.9)
  assert.equal(updated.personality.communicationStyle?.verbosity, 'concise')
  assert.deepEqual(updated.personality.interests, ['robotics'])
  assert.deepEqual(updated.context.currentFocus, ['MetaHuman OS'])
  assert.equal(updated.background, 'Builds local-first systems.')
  assert.equal('bigFive' in updated.personality, false)
  assert.equal('currentFocus' in updated, false)
  assert.ok(diff.changes.some(change => change.field === 'personality.traits.openness'))
  assert.ok(diff.changes.some(change => change.field === 'context.currentFocus'))
  assert.ok(diff.changes.some(change => change.field === 'background'))
})

test('persona drafts preserve structured background fields', () => {
  const current = getDefaultPersonaCore()
  current.background = { keyExperiences: ['Existing history'], narrative: 'Old narrative' }

  const { updated } = mergePersonaDraft(current, { background: 'New narrative' })

  assert.deepEqual(updated.background, {
    keyExperiences: ['Existing history'],
    narrative: 'New narrative',
  })
})

test('persona merge does not fabricate a missing canonical trait collection', () => {
  const current = getDefaultPersonaCore()
  delete current.personality.traits

  assert.throws(
    () => mergePersonaDraft(current, { traits: { openness: 0.9 } }),
    /personality\.traits is missing/,
  )
})

test('persona merge rejects unsupported strategies and legacy stored drafts', () => {
  assert.throws(
    () => mergePersonaDraft(getDefaultPersonaCore(), { interests: ['robotics'] }, 'unknown' as MergeStrategy),
    /Unsupported persona merge strategy/,
  )
  assert.throws(
    () => applyPersonaDraft({ bigFive: { openness: 75 }, confidence: { overall: 20 } }),
    /invalid top-level shape/,
  )
})

test('append strategy preserves structured background fields when narrative is empty or missing', () => {
  const missingNarrative = getDefaultPersonaCore()
  missingNarrative.background = { keyExperiences: ['Built local robot'], formativePeriods: ['2020s'] }
  const appendedMissing = mergePersonaDraft(missingNarrative, { background: 'Appended narrative' }, 'append')
  assert.deepEqual(appendedMissing.updated.background, {
    keyExperiences: ['Built local robot'],
    formativePeriods: ['2020s'],
    narrative: 'Appended narrative',
  })

  const emptyNarrative = getDefaultPersonaCore()
  emptyNarrative.background = { keyExperiences: ['Existing history'], narrative: '   ' }
  const appendedEmpty = mergePersonaDraft(emptyNarrative, { background: 'Filled narrative' }, 'append')
  assert.deepEqual(appendedEmpty.updated.background, {
    keyExperiences: ['Existing history'],
    narrative: 'Filled narrative',
  })

  const populatedNarrative = getDefaultPersonaCore()
  populatedNarrative.background = { keyExperiences: ['Existing history'], narrative: 'Keep original' }
  const appendedPopulated = mergePersonaDraft(populatedNarrative, { background: 'Should not overwrite' }, 'append')
  assert.deepEqual(appendedPopulated.updated.background, {
    keyExperiences: ['Existing history'],
    narrative: 'Keep original',
  })
})

test('merging interests into a sparse persona without personality does not crash', () => {
  const sparse = getDefaultPersonaCore()
  delete (sparse as Partial<PersonaCore>).personality

  const { updated, diff } = mergePersonaDraft(sparse, { interests: ['robotics', 'acoustics'] }, 'merge')
  assert.deepEqual(updated.personality.interests, ['robotics', 'acoustics'])
  assert.ok(diff.changes.some(change => change.field === 'personality.interests' && change.action === 'add'))
})

test('applyPersonaDraft forwards username to encrypted storage, reconciles learningProvenance, and rejects guests', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-merger-spec-'))
  const root = path.join(base, 'profile')
  fs.mkdirSync(root, { recursive: true })
  const username = 'merger-aes-owner'
  const prevUsersDb = systemPaths.usersDb
  const usersDb = path.join(base, 'users.json')
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'owner-1',
      username,
      role: 'owner',
      metadata: {
        profileStorage: { path: root, type: 'encrypted', encryption: { type: 'aes256' } },
      },
    }],
  }))
  systemPaths.usersDb = usersDb
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  initializeEncryption(root, 'merger-fixture-password')
  t.after(() => {
    eventBus.disconnect()
    lockProfile(root)
    systemPaths.usersDb = prevUsersDb
    fs.rmSync(base, { recursive: true, force: true })
  })

  const initial = getDefaultPersonaCore()
  initial.personality.traits!.openness = 0.55
  initial.personality.interests = ['Astronomy']
  initial.learningProvenance = [
    {
      path: 'personality.traits',
      key: 'openness',
      evidenceIds: ['ev-trait'],
      reason: 'Psychoanalyzer learned openness',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      path: 'personality.interests',
      key: 'astronomy',
      evidenceIds: ['ev-interest'],
      reason: 'Psychoanalyzer learned astronomy',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ]
  savePersonaCore(initial, new Date('2026-01-01T00:00:00.000Z'), username)

  // Works using explicit username parameter even without active AsyncLocalStorage context.
  const { updated, archiveFilename } = applyPersonaDraft(
    { traits: { openness: 0.92 } },
    'merge',
    username,
  )

  assert.equal(updated.personality.traits?.openness, 0.92)
  assert.deepEqual(
    updated.learningProvenance,
    [initial.learningProvenance[1]],
    'changed trait must clear stale Psychoanalyzer provenance while preserving untouched fields',
  )
  const persisted = loadPersonaCore(username)
  assert.equal(persisted.personality.traits?.openness, 0.92)
  assert.deepEqual(persisted.learningProvenance, [initial.learningProvenance[1]])
  assert.equal(fs.existsSync(path.join(root, 'persona', 'archives', `${archiveFilename}.enc`)), true)
  assert.equal(fs.existsSync(path.join(root, 'persona', 'core.json')), false)

  // Guest writes are rejected.
  assert.throws(
    () => applyPersonaDraft({ interests: ['robotics'] }, 'merge', 'guest'),
    /Guest users cannot modify persona core/,
  )
  await withUserContext(
    { userId: 'guest-1', username: 'guest', role: 'guest', activeProfile: username },
    () => {
      assert.throws(
        () => applyPersonaDraft({ interests: ['robotics'] }, 'merge', username),
        /Guest users cannot modify persona core/,
      )
    },
  )
})
