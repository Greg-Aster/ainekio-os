import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-semi-config-'))
process.env.METAHUMAN_ROOT = root
globalThis.fetch = async () => { throw new Error('Configuration tests prohibit network') }
const { ACTIVE_OPERATOR_CONFIG_FILE, ACTIVE_OPERATOR_DEFAULTS_FILE, loadConfig, saveConfig, updateConfig } = await import('./state-persister.js')
const { handleUpdateActiveOperatorConfig } = await import('../api/handlers/active-operator.js')
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
after(() => fs.rmSync(root, { recursive: true, force: true }))

test('H3 & M5: runtime state persists under logs/run with 0o600, seeds from etc/active-operator.json, never dirties etc, and stamps modeUpdatedAt on every mode transition', async () => {
  assert.equal(ACTIVE_OPERATOR_CONFIG_FILE, path.join(root, 'logs', 'run', 'active-operator-config.json'))
  assert.equal(ACTIVE_OPERATOR_DEFAULTS_FILE, path.join(root, 'etc', 'active-operator.json'))

  assert.deepEqual(loadConfig(), { autonomyMode: 'reactive', semiAssessmentMinutes: 5 })
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  const initialDefaults = JSON.stringify({ autonomyMode: 'semi', semiInactivityMinutes: 1.5 })
  fs.writeFileSync(ACTIVE_OPERATOR_DEFAULTS_FILE, initialDefaults)
  assert.deepEqual(loadConfig(), { autonomyMode: 'semi', semiAssessmentMinutes: 1.5 })
  assert.equal(fs.existsSync(ACTIVE_OPERATOR_CONFIG_FILE), false, 'read-only seeding must not create runtime file')

  const request = (value: unknown) => ({ user: { isAuthenticated: true, role: 'owner', username: 'fixture' },
    body: { semiAssessmentMinutes: value } }) as any
  const result = await handleUpdateActiveOperatorConfig(request(2.5))
  assert.equal(result.status, 200)
  assert.deepEqual(loadConfig(), { autonomyMode: 'semi', semiAssessmentMinutes: 2.5 })
  assert.equal(fs.existsSync(ACTIVE_OPERATOR_CONFIG_FILE), true)
  assert.equal(fs.statSync(ACTIVE_OPERATOR_CONFIG_FILE).mode & 0o777, 0o600)
  assert.equal(
    fs.readFileSync(ACTIVE_OPERATOR_DEFAULTS_FILE, 'utf8'),
    initialDefaults,
    'Tracked etc/active-operator.json must never be mutated by runtime updates',
  )
  assert.equal('semiInactivityMinutes' in JSON.parse(fs.readFileSync(ACTIVE_OPERATOR_CONFIG_FILE, 'utf8')), false)

  assert.equal((result.data as any).semiAssessmentMinutes, 2.5)
  for (const invalid of [0, -1, NaN, Infinity, '5']) {
    assert.equal((await handleUpdateActiveOperatorConfig(request(invalid))).status, 400)
    assert.equal(loadConfig().semiAssessmentMinutes, 2.5)
  }

  // Every mode transition stamps modeUpdatedAt
  const toFull = updateConfig({ autonomyMode: 'full' })
  assert.equal(toFull.autonomyMode, 'full')
  assert.equal(toFull.semiAssessmentMinutes, 2.5)
  assert.ok(toFull.modeUpdatedAt, 'semi -> full must stamp modeUpdatedAt')

  await new Promise(resolve => setTimeout(resolve, 10))
  const toReactive = updateConfig({ autonomyMode: 'reactive' })
  assert.equal(toReactive.autonomyMode, 'reactive')
  assert.ok(toReactive.modeUpdatedAt && toReactive.modeUpdatedAt !== toFull.modeUpdatedAt, 'full -> reactive must stamp modeUpdatedAt')

  await new Promise(resolve => setTimeout(resolve, 10))
  const toSemi = updateConfig({ autonomyMode: 'semi' })
  assert.equal(toSemi.autonomyMode, 'semi')
  assert.ok(toSemi.modeUpdatedAt && toSemi.modeUpdatedAt !== toReactive.modeUpdatedAt, 'reactive -> semi must stamp modeUpdatedAt')
})

test('saveConfig atomically replaces active-operator-config.json via sibling rename with 0o600 and cleans up failed temp writes', async () => {
  const runDir = path.dirname(ACTIVE_OPERATOR_CONFIG_FILE)
  fs.mkdirSync(runDir, { recursive: true })
  saveConfig({ autonomyMode: 'semi', semiAssessmentMinutes: 5 })
  assert.equal(fs.statSync(ACTIVE_OPERATOR_CONFIG_FILE).mode & 0o777, 0o600)

  const observedDuringWatch: Array<{ autonomyMode: string; semiAssessmentMinutes: number }> = []
  let watchParseErrors = 0
  const watcher = fs.watch(runDir, (_event, filename) => {
    if (filename?.toString() !== path.basename(ACTIVE_OPERATOR_CONFIG_FILE)) return
    try {
      observedDuringWatch.push(JSON.parse(fs.readFileSync(ACTIVE_OPERATOR_CONFIG_FILE, 'utf8')))
    } catch {
      watchParseErrors += 1
    }
  })

  try {
    for (let i = 0; i < 25; i += 1) {
      saveConfig({
        autonomyMode: i % 2 === 0 ? 'full' : 'semi',
        semiAssessmentMinutes: 2 + i,
      })
      assert.deepEqual(loadConfig(), {
        autonomyMode: i % 2 === 0 ? 'full' : 'semi',
        semiAssessmentMinutes: 2 + i,
      })
    }
    await new Promise(resolve => setTimeout(resolve, 30))
  } finally {
    watcher.close()
  }

  assert.equal(watchParseErrors, 0, 'fs.watch readers must never observe truncated or invalid JSON mid-write')
  assert.ok(observedDuringWatch.length > 0, 'fs.watch must observe atomic replacements of active-operator-config.json')
  assert.deepEqual(
    fs.readdirSync(runDir).filter(entry => entry.endsWith('.tmp')),
    [],
    'No temporary files may remain after atomic saves',
  )

  const originalRenameSync = fs.renameSync
  fs.renameSync = (() => {
    throw new Error('simulated rename failure')
  }) as typeof fs.renameSync
  try {
    assert.throws(
      () => saveConfig({ autonomyMode: 'reactive', semiAssessmentMinutes: 9 }),
      /simulated rename failure/,
    )
  } finally {
    fs.renameSync = originalRenameSync
  }

  assert.deepEqual(
    loadConfig(),
    { autonomyMode: 'full', semiAssessmentMinutes: 26 },
    'Failed rename must leave existing active-operator-config.json intact',
  )
  assert.deepEqual(
    fs.readdirSync(runDir).filter(entry => entry.endsWith('.tmp')),
    [],
    'Failed saveConfig must remove its temporary file',
  )
})
