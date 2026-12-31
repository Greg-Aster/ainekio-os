import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { setAuditEnabled } from '../system/audit.js'
import {
  getProfilePaths,
  registerProfileStorageConfigGetter,
  systemPaths,
} from '../storage/path-builder.js'
import {
  PERSONA_INSIGHTS_VERSION,
  readPersonaInsights,
  validatePersonaInsights,
} from './persona-insights.js'
import { getProfileStorageConfig } from '../auth/users.js'

setAuditEnabled(false)

test('persona insights validates the canonical Psychoanalyzer record contract', () => {
  const value = validatePersonaInsights({
    version: PERSONA_INSIGHTS_VERSION,
    lastUpdated: '2026-09-04T12:00:00.000Z',
    entries: [{
      timestamp: '2026-09-04T12:00:00.000Z',
      type: 'addition',
      category: 'personality',
      section: 'personality.interests',
      items: ['music'],
      memoriesAnalyzed: 10,
      confidence: 0.9,
      reasoning: 'Repeated explicit evidence',
      sessionId: 'psych-run',
    }],
  })
  assert.equal(value.entries[0]?.sessionId, 'psych-run')
})

test('persona insights explicitly migrates the retired profile seed shape', () => {
  const migrated = validatePersonaInsights({
    version: '1.0.0',
    lastUpdated: '2025-01-01T00:00:00.000Z',
    insights: [{
      id: 'old-insight',
      type: 'interest',
      content: 'music',
      source: 'legacy analysis',
      confidence: 0.8,
      createdAt: '2025-01-01T00:00:00.000Z',
    }],
  })
  assert.equal(migrated.version, PERSONA_INSIGHTS_VERSION)
  assert.equal(migrated.entries[0]?.sessionId, 'legacy:old-insight')
  assert.deepEqual(migrated.entries[0]?.items, ['music'])
})

test('persona insights rejects malformed persisted entries', () => {
  assert.throws(
    () => validatePersonaInsights({
      version: PERSONA_INSIGHTS_VERSION,
      lastUpdated: null,
      entries: [{ type: 'addition' }],
    }),
    /items must be an array/,
  )
})

function legacyInsightsPayload(count: number) {
  return {
    version: '1.0.0',
    lastUpdated: '2025-01-01T00:00:00.000Z',
    insights: Array.from({ length: count }, (_, index) => ({
      id: `legacy-${index}`,
      type: 'interest',
      content: `topic-${index}`,
      source: 'legacy analysis',
      confidence: 0.8,
      createdAt: '2025-01-01T00:00:00.000Z',
    })),
  }
}

test('readPersonaInsights caps >1000 migrated legacy entries and persists cleanly on writable profiles', async t => {
  const username = `_persona-insights-cap-${process.pid}-${Date.now()}`
  const profilePaths = getProfilePaths(username)
  t.after(() => fs.rmSync(profilePaths.root, { recursive: true, force: true }))

  fs.mkdirSync(profilePaths.persona, { recursive: true })
  const insightsPath = path.join(profilePaths.persona, 'insights.json')
  fs.writeFileSync(insightsPath, JSON.stringify(legacyInsightsPayload(1005)), 'utf8')

  const migrated = await readPersonaInsights(username)
  assert.equal(migrated.version, PERSONA_INSIGHTS_VERSION)
  assert.equal(migrated.entries.length, 1000)

  const persisted = JSON.parse(fs.readFileSync(insightsPath, 'utf8'))
  assert.equal(persisted.version, PERSONA_INSIGHTS_VERSION)
  assert.equal(persisted.entries.length, 1000)
})

test('readPersonaInsights skips legacy migration write-back in read-only fallback mode', async t => {
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-insights-fallback-'))
  const username = `persona-insights-fb-${process.pid}`
  const fallbackRoot = getProfilePaths(username).root
  const origUsersDb = systemPaths.usersDb
  systemPaths.usersDb = path.join(tempBase, 'users.json')
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'insights-fb-owner',
      username,
      role: 'owner',
      metadata: {
        profileStorage: {
          path: path.join(tempBase, 'disconnected-storage'),
          type: 'external',
          fallbackBehavior: 'readonly',
        },
      },
    }],
  }))
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  t.after(() => {
    systemPaths.usersDb = origUsersDb
    fs.rmSync(fallbackRoot, { recursive: true, force: true })
    fs.rmSync(tempBase, { recursive: true, force: true })
  })

  const personaDir = path.join(fallbackRoot, 'persona')
  fs.mkdirSync(personaDir, { recursive: true })
  const legacyRaw = JSON.stringify(legacyInsightsPayload(3))
  const insightsPath = path.join(personaDir, 'insights.json')
  fs.writeFileSync(insightsPath, legacyRaw, 'utf8')

  const loaded = await readPersonaInsights(username)
  assert.equal(loaded.version, PERSONA_INSIGHTS_VERSION)
  assert.equal(loaded.entries.length, 3)
  assert.equal(fs.readFileSync(insightsPath, 'utf8'), legacyRaw, 'must not write back while in read-only fallback mode')
})
