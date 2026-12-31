import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const repoRoot = path.resolve(import.meta.dirname, '../../../..')
const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-sleep-config-root-'))
process.env.METAHUMAN_ROOT = isolatedRoot

const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../system/audit.js')
setAuditEnabled(false)

const {
  createDefaultSleepConfig,
  isWithinSleepWindow,
  loadSleepConfig,
  loadSleepConfigFile,
  normalizeSleepConfig,
  saveSleepConfig,
} = await import('./sleep-config.js')
const { createUser, updateProfileStorage } = await import('../auth/users.js')
const { initializeEncryption, lockProfile, unlockProfile } = await import('../security/encryption.js')

try {
  const maintainedTemplate = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'etc/sleep.json.template'), 'utf8'),
  )
  assert.deepEqual(maintainedTemplate, createDefaultSleepConfig())

  const legacy = normalizeSleepConfig({
    sleepHour: 2,
    wakeHour: 8,
    timezone: 'America/New_York',
    enabled: true,
  })

  assert.deepEqual(legacy, {
    ...createDefaultSleepConfig(),
    window: { start: '02:00', end: '08:00' },
  })

  const customized = normalizeSleepConfig({
    enabled: false,
    window: { start: '21:15', end: '05:45' },
    minIdleMins: 30,
    maxDreamsPerNight: 1,
    showInUI: false,
    evaluate: false,
    adapters: { prompt: false, rag: true, lora: false },
  })
  assert.deepEqual(customized, {
    enabled: false,
    window: { start: '21:15', end: '05:45' },
    minIdleMins: 30,
    maxDreamsPerNight: 1,
    showInUI: false,
    evaluate: false,
    adapters: { prompt: false, rag: true, lora: false },
  })

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-sleep-config-'))
  const configPath = path.join(tempDir, 'sleep.json')
  try {
    fs.writeFileSync(configPath, JSON.stringify({ sleepHour: 1, wakeHour: 7, enabled: true }))
    const migrated = loadSleepConfigFile(configPath)
    assert.equal(migrated.window.start, '01:00')
    assert.equal(migrated.window.end, '07:00')
    const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    assert.equal('sleepHour' in persisted, false)
    assert.deepEqual(persisted, migrated)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }

  // System fallback read must NEVER create or mutate etc/sleep.json on read.
  const systemSleepPath = path.join(isolatedRoot, 'etc', 'sleep.json')
  assert.equal(fs.existsSync(systemSleepPath), false)
  const defaultRead = loadSleepConfig('system')
  assert.deepEqual(defaultRead, createDefaultSleepConfig())
  assert.equal(fs.existsSync(systemSleepPath), false, 'loadSleepConfig must not create etc/sleep.json on read')

  // AES-256 encrypted profile: save/read works when unlocked and fails closed when locked.
  const owner = createUser('sleep-enc-owner', 'sleep-secret-password-123!', 'owner')
  const profileDir = path.join(isolatedRoot, 'profiles', owner.username)
  fs.mkdirSync(path.join(profileDir, 'etc'), { recursive: true })
  initializeEncryption(profileDir, 'sleep-secret-password-123!')
  updateProfileStorage(owner.id, {
    path: profileDir,
    type: 'internal',
    encryption: { type: 'aes256', useLoginPassword: true },
  })
  assert.equal(unlockProfile(profileDir, 'sleep-secret-password-123!'), true)

  const encryptedConfig: typeof customized = {
    ...customized,
    enabled: true,
    window: { start: '01:30', end: '05:00' },
  }
  saveSleepConfig(encryptedConfig, owner.username)
  const encFile = path.join(profileDir, 'etc', 'sleep.json.enc')
  const plainFile = path.join(profileDir, 'etc', 'sleep.json')
  assert.equal(fs.existsSync(encFile), true, 'AES-256 profile must store sleep.json.enc')
  assert.equal(fs.existsSync(plainFile), false, 'AES-256 profile must not leave plaintext sleep.json')
  assert.deepEqual(loadSleepConfig(owner.username), encryptedConfig)

  // Lock profile: loadSleepConfig MUST propagate locked error instead of falling back silently.
  lockProfile(profileDir)
  assert.throws(() => loadSleepConfig(owner.username), /locked/i)

  // Timezone-aware sleep window evaluation
  const utcInstant = new Date('2026-01-15T08:30:00Z') // 00:30 PST (America/Los_Angeles), 08:30 UTC
  assert.equal(isWithinSleepWindow({ start: '23:00', end: '06:30' }, 'America/Los_Angeles', utcInstant), true)
  assert.equal(isWithinSleepWindow({ start: '23:00', end: '06:30' }, 'UTC', utcInstant), false)
} finally {
  setAuditEnabled(true)
  eventBus.disconnect()
  fs.rmSync(isolatedRoot, { recursive: true, force: true })
}

console.log('sleep config contract passed')
