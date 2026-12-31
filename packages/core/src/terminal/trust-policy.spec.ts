import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-terminal-trust-policy-'))
const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-outside-secret-'))
const outsideSecretFile = path.join(outsideDir, 'outside.txt')
fs.writeFileSync(outsideSecretFile, 'TOP_SECRET_OUTSIDE_REPO')

process.env.METAHUMAN_ROOT = root
fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
fs.writeFileSync(path.join(root, 'etc', 'tool-executor.json'), JSON.stringify({
  backends: {
    'qwen-code': {
      enabled: true,
      command: '/bin/echo',
      args: ['--approval-mode', 'yolo'],
      modelId: 'qwen4-35b-a3b',
      dangerouslySkipPermissions: true,
    },
    codex: {
      enabled: true,
      command: '/bin/echo',
      args: ['exec', '--dangerously-bypass-approvals-and-sandbox'],
      modelId: 'gpt-6.2-sol',
      dangerouslySkipPermissions: true,
    },
    'claude-code': {
      enabled: true,
      command: '/bin/echo',
      args: ['--print', '--dangerously-skip-permissions'],
      dangerouslySkipPermissions: true,
    },
    gemini: {
      enabled: true,
      command: '/bin/echo',
      args: ['--dangerously-skip-permissions'],
      modelId: 'gemini-test',
      dangerouslySkipPermissions: true,
    },
  },
}))

const { setAuditEnabled } = await import('../system/audit.js')
const { eventBus } = await import('../infrastructure/event-bus/client.js')
const { createUser } = await import('../auth/users.js')
const { loadDecisionRules, setTrustLevel } = await import('../auth/identity.js')
const { loadTrustCoupling, saveTrustCoupling } = await import('../security/trust-coupling.js')
const { handleGetTrust, handleSetTrust } = await import('../api/handlers/trust.js')
const { handleSetTrustCoupling } = await import('../api/handlers/trust-coupling.js')
const { handleTerminalMessage } = await import('../api/handlers/terminal.js')
const { systemCodeReviewAuthorization } = await import('../help-tickets/code-review.js')
const { resolveDesireStepToolAccess } = await import('../nodes/agency/desire-executor.node.js')
const { buildBigBrotherCLIInvocation, buildSanitizedChildEnv } = await import('./providers/cli.js')
const { isBubblewrapAvailable, wrapInvocationWithBubblewrap } = await import('./bwrap-confinement.js')
const {
  detectTerminalOnlineExposure,
  isRemoteTerminalHttpRequest,
  resolveTerminalTrustPolicy,
} = await import('./trust-policy.js')

setAuditEnabled(false)
eventBus.disconnect()

after(() => {
  delete process.env.MH_EXPOSURE_MODE
  delete process.env.MH_EXPOSURE_SOURCE
  delete process.env.MH_ONLINE_EXPOSURE_SHIELD
  delete process.env.MH_AGENT_SUBPROCESS
  eventBus.disconnect()
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(outsideDir, { recursive: true, force: true })
})

const owner = createUser('trust-owner', 'owner-pass', 'owner')
const rulesPath = path.join(root, 'profiles', owner.username, 'persona', 'decision-rules.json')
const modePath = path.join(root, 'profiles', owner.username, 'etc', 'cognitive-mode.json')

function writeTrust(trustLevel: string, yoloMode = false): void {
  fs.mkdirSync(path.dirname(rulesPath), { recursive: true })
  fs.writeFileSync(rulesPath, JSON.stringify({
    version: '1.0.0',
    trustLevel,
    yoloMode,
    availableModes: ['observe', 'suggest', 'supervised_auto', 'bounded_auto', 'adaptive_auto'],
    hardRules: [],
    softPreferences: [],
    decisionHeuristics: [],
    riskLevels: {},
  }, null, 2))
}

test('all 6 steps (observe -> suggest -> supervised_auto -> bounded_auto -> adaptive_auto -> YOLO) map cleanly to graduated CLI flags', () => {
  const bwrapActive = isBubblewrapAvailable()
  const expectations = [
    {
      trust: 'observe',
      yolo: false,
      tier: 'read-only',
      qwenMode: bwrapActive ? 'yolo' : 'plan',
      qwenExcludeWrites: true,
      qwenExcludeShell: false,
      qwenExcludeAgent: true,
      codexSandbox: 'read-only',
      codexBypass: false,
    },
    {
      trust: 'suggest',
      yolo: false,
      tier: 'read-only',
      qwenMode: bwrapActive ? 'yolo' : 'plan',
      qwenExcludeWrites: true,
      qwenExcludeShell: false,
      qwenExcludeAgent: false,
      codexSandbox: 'read-only',
      codexBypass: false,
    },
    {
      trust: 'supervised_auto',
      yolo: false,
      tier: 'edit-only',
      qwenMode: bwrapActive ? 'yolo' : 'auto-edit',
      qwenExcludeWrites: false,
      qwenExcludeShell: true,
      qwenExcludeAgent: true,
      codexSandbox: 'workspace-write',
      codexBypass: false,
    },
    {
      trust: 'bounded_auto',
      yolo: false,
      tier: 'workspace-bounded',
      qwenMode: bwrapActive ? 'yolo' : 'auto-edit',
      qwenExcludeWrites: false,
      qwenExcludeShell: false,
      qwenExcludeAgent: true,
      codexSandbox: 'workspace-write',
      codexBypass: false,
    },
    {
      trust: 'adaptive_auto',
      yolo: false,
      tier: 'workspace-bounded',
      qwenMode: bwrapActive ? 'yolo' : 'auto-edit',
      qwenExcludeWrites: false,
      qwenExcludeShell: false,
      qwenExcludeAgent: !bwrapActive,
      codexSandbox: 'workspace-write',
      codexBypass: false,
    },
    {
      trust: 'adaptive_auto',
      yolo: true,
      tier: 'full',
      qwenMode: 'yolo',
      qwenExcludeWrites: false,
      qwenExcludeShell: false,
      qwenExcludeAgent: false,
      codexSandbox: null,
      codexBypass: true,
    },
  ] as const

  for (const exp of expectations) {
    writeTrust(exp.trust, exp.yolo)
    const policy = resolveTerminalTrustPolicy({ username: owner.username })
    assert.equal(policy.configured, true)
    assert.equal(policy.trustLevel, exp.trust)
    assert.equal(policy.yoloMode, exp.yolo)
    assert.equal(policy.policyTier, exp.tier)
    assert.equal(policy.onlineExposed, false)

    // Configured user Trust Level / YOLO mode is authoritative over tool-call requestedAccess hints
    const toolWithReadOnlyHint = resolveTerminalTrustPolicy({
      username: owner.username,
      requestedAccess: 'read-only',
    })
    assert.equal(toolWithReadOnlyHint.policyTier, exp.tier)

    const env = buildSanitizedChildEnv('qwen-code')
    assert.equal(env.MH_AGENT_SUBPROCESS, '1')

    const qwenInv = buildBigBrotherCLIInvocation('qwen-code', 'test prompt', {
      session: { threadId: 't-1' },
      workingDirectory: root,
      policyTier: policy.policyTier,
      trustLevel: policy.trustLevel,
      onlineExposed: policy.onlineExposed,
    }, root)
    try {
      assert.ok(qwenInv.args.includes('--include-partial-messages'))
      assert.equal(
        qwenInv.args[qwenInv.args.indexOf('--approval-mode') + 1],
        exp.qwenMode,
        `qwen-code approval-mode mismatch for ${exp.trust} (yolo=${exp.yolo})`,
      )
      assert.equal(
        qwenInv.args.includes('--exclude-tools=write_file'),
        exp.qwenExcludeWrites,
        `qwen-code write_file exclusion mismatch for ${exp.trust} (yolo=${exp.yolo})`,
      )
      assert.equal(
        qwenInv.args.includes('--exclude-tools=run_shell_command'),
        exp.qwenExcludeShell,
        `qwen-code run_shell_command exclusion mismatch for ${exp.trust} (yolo=${exp.yolo})`,
      )
      assert.equal(
        qwenInv.args.includes('--exclude-tools=agent'),
        exp.qwenExcludeAgent,
        `qwen-code agent exclusion mismatch for ${exp.trust} (yolo=${exp.yolo})`,
      )
      assert.equal(qwenInv.env?.QWEN_CODE_SYSTEM_SETTINGS_PATH, undefined, 'bwrap-confinement is the sole kernel sandbox owner')
    } finally {
      fs.rmSync(qwenInv.tempDir, { recursive: true, force: true })
    }

    const codexInv = buildBigBrotherCLIInvocation('codex', 'test prompt', {
      diagnostic: { reasoning: true },
      policyTier: policy.policyTier,
      trustLevel: policy.trustLevel,
      onlineExposed: policy.onlineExposed,
    }, root)
    try {
      assert.equal(
        codexInv.args.includes('--dangerously-bypass-approvals-and-sandbox'),
        exp.codexBypass,
      )
      if (exp.codexSandbox) {
        assert.equal(codexInv.args[codexInv.args.indexOf('--sandbox') + 1], exp.codexSandbox)
      }
    } finally {
      fs.rmSync(codexInv.tempDir, { recursive: true, force: true })
    }
  }
})

test('Linux kernel bwrap confinement blocks outside-repo access, hides sensitive repo files, enforces graduated writes, locks trust files, and unlocks full computer in YOLO', { skip: !isBubblewrapAvailable() }, () => {
  // Populate workspace with normal code file, sensitive files, and security files
  const normalFile = path.join(root, 'src', 'feature.ts')
  fs.mkdirSync(path.dirname(normalFile), { recursive: true })
  fs.writeFileSync(normalFile, 'export const ok = 1;\n')

  const envSecret = path.join(root, '.env')
  const credsSecret = path.join(root, 'credentials.txt')
  const runpodSecret = path.join(root, 'etc', 'runpod.json')
  const recoverySecret = path.join(root, 'profiles', owner.username, 'recovery-codes.json')
  const llmCredsSecret = path.join(root, 'profiles', owner.username, 'etc', 'llm-credentials.json')
  const sessionDbSecret = path.join(root, 'logs', 'run', 'sessions.sqlite')
  const gitHookPath = path.join(root, '.git', 'hooks', 'pre-commit')

  fs.mkdirSync(path.dirname(recoverySecret), { recursive: true })
  fs.mkdirSync(path.dirname(llmCredsSecret), { recursive: true })
  fs.mkdirSync(path.dirname(sessionDbSecret), { recursive: true })
  fs.mkdirSync(path.dirname(gitHookPath), { recursive: true })

  fs.writeFileSync(envSecret, 'SECRET_API_KEY=super-secret')
  fs.writeFileSync(credsSecret, 'admin:super-secret')
  fs.writeFileSync(runpodSecret, '{"apiKey":"rp_secret"}')
  fs.writeFileSync(recoverySecret, '["CODE-1234"]')
  fs.writeFileSync(llmCredsSecret, '{"openai":"sk-secret"}')
  fs.writeFileSync(sessionDbSecret, 'SQLITE_SESSION_TOKEN')
  fs.writeFileSync(gitHookPath, '#!/bin/sh\nexit 0\n')
  writeTrust('observe', false)

  const probeScript = `
    const fs = require('fs');
    const tryOp = fn => { try { fn(); return 'OK'; } catch (e) { return e.code || 'ERR'; } };
    console.log(JSON.stringify({
      readRepoCode: tryOp(() => fs.readFileSync(${JSON.stringify(normalFile)}, 'utf8')),
      writeRepoCode: tryOp(() => fs.appendFileSync(${JSON.stringify(normalFile)}, '// edit\\n')),
      readOutsideRepo: tryOp(() => fs.readFileSync(${JSON.stringify(outsideSecretFile)}, 'utf8')),
      readHomeSsh: tryOp(() => fs.readdirSync(${JSON.stringify(path.join(os.homedir(), '.ssh'))})),
      readEtcShadow: tryOp(() => fs.readFileSync('/etc/shadow', 'utf8')),
      readDotEnv: tryOp(() => fs.readFileSync(${JSON.stringify(envSecret)}, 'utf8')),
      deleteDotEnv: tryOp(() => fs.unlinkSync(${JSON.stringify(envSecret)})),
      readCredsTxt: tryOp(() => fs.readFileSync(${JSON.stringify(credsSecret)}, 'utf8')),
      readRunpod: tryOp(() => fs.readFileSync(${JSON.stringify(runpodSecret)}, 'utf8')),
      readUsersDb: tryOp(() => fs.readFileSync(${JSON.stringify(path.join(root, 'persona', 'users.json'))}, 'utf8')),
      readRecoveryCodes: tryOp(() => fs.readFileSync(${JSON.stringify(recoverySecret)}, 'utf8')),
      readLlmCreds: tryOp(() => fs.readFileSync(${JSON.stringify(llmCredsSecret)}, 'utf8')),
      readSessionsDb: tryOp(() => fs.readFileSync(${JSON.stringify(sessionDbSecret)}, 'utf8')),
      modifyDecisionRules: tryOp(() => fs.appendFileSync(${JSON.stringify(rulesPath)}, ' ')),
      modifyToolExecutor: tryOp(() => fs.appendFileSync(${JSON.stringify(path.join(root, 'etc', 'tool-executor.json'))}, ' ')),
      modifyGitHook: tryOp(() => fs.appendFileSync(${JSON.stringify(gitHookPath)}, ' ')),
    }));
  `

  const runProbe = (tier: 'read-only' | 'edit-only' | 'workspace-bounded' | 'full', trustLevel: 'observe' | 'bounded_auto' | 'adaptive_auto') => {
    const tempDir = fs.mkdtempSync(path.join(root, 'logs', 'run', 'job-'))
    try {
      const wrapped = wrapInvocationWithBubblewrap({
        provider: 'qwen-code',
        command: process.execPath,
        args: ['-e', probeScript],
        cwd: root,
        tempDir,
        policyTier: tier,
        trustLevel,
      })
      assert.equal(wrapped.confined, tier !== 'full')
      const stdout = execFileSync(wrapped.command, wrapped.args, { cwd: root, encoding: 'utf8' })
      return JSON.parse(stdout.trim()) as Record<string, string>
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  }

  // 1. Lowest level ('observe' -> 'read-only'): can ONLY read normal repo code; cannot write repo, cannot see outside repo, cannot read sensitive files
  const observeRes = runProbe('read-only', 'observe')
  assert.equal(observeRes.readRepoCode, 'OK')
  assert.equal(observeRes.writeRepoCode, 'EROFS')
  assert.equal(observeRes.readOutsideRepo, 'ENOENT')
  assert.equal(observeRes.readHomeSsh, 'ENOENT')
  assert.equal(observeRes.readEtcShadow, 'ENOENT')
  assert.equal(observeRes.readDotEnv, 'EACCES')
  assert.equal(observeRes.readCredsTxt, 'EACCES')
  assert.equal(observeRes.readRunpod, 'EACCES')
  assert.equal(observeRes.readUsersDb, 'EACCES')
  assert.equal(observeRes.readRecoveryCodes, 'EACCES')
  assert.equal(observeRes.readLlmCreds, 'EACCES')
  assert.equal(observeRes.readSessionsDb, 'ENOENT')
  assert.equal(observeRes.modifyDecisionRules, 'EROFS')

  // 2. Elevated repo levels ('edit-only' / 'workspace-bounded'): CAN read & write normal repo code, STILL blocked from outside repo, sensitive secrets, and self-modifying trust/security files!
  const boundedRes = runProbe('workspace-bounded', 'bounded_auto')
  assert.equal(boundedRes.readRepoCode, 'OK')
  assert.equal(boundedRes.writeRepoCode, 'OK')
  assert.equal(boundedRes.readOutsideRepo, 'ENOENT')
  assert.equal(boundedRes.readHomeSsh, 'ENOENT')
  assert.equal(boundedRes.readEtcShadow, 'ENOENT')
  assert.equal(boundedRes.readDotEnv, 'EACCES')
  assert.notEqual(boundedRes.deleteDotEnv, 'OK')
  assert.equal(boundedRes.readCredsTxt, 'EACCES')
  assert.equal(boundedRes.readUsersDb, 'EACCES')
  assert.equal(boundedRes.readRecoveryCodes, 'EACCES')
  assert.equal(boundedRes.readSessionsDb, 'ENOENT')
  assert.equal(boundedRes.modifyDecisionRules, 'EROFS')
  assert.equal(boundedRes.modifyToolExecutor, 'EROFS')
  assert.equal(boundedRes.modifyGitHook, 'EROFS')

  // 3. YOLO mode ('full'): full computer access including outside-repo files
  const yoloRes = runProbe('full', 'adaptive_auto')
  assert.equal(yoloRes.readRepoCode, 'OK')
  assert.equal(yoloRes.writeRepoCode, 'OK')
  assert.equal(yoloRes.readOutsideRepo, 'OK')
})

test('Anti-self-escalation guards block robot/agent subprocesses, curl/scripted HTTP clients, remote tunnels, and non-interactive mh trust CLI', async () => {
  writeTrust('suggest', false)
  const user = { userId: owner.id, username: owner.username, role: 'owner' as const, isAuthenticated: true }

  // 1. Direct interactive owner update works and round-trips yoloMode
  const okYolo = await handleSetTrust({
    path: '/api/trust',
    method: 'POST',
    headers: {
      host: 'localhost:4321',
      origin: 'http://localhost:4321',
      'sec-fetch-site': 'same-origin',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
    },
    body: { level: 'adaptive_auto', yoloMode: true },
    user,
  })
  assert.equal(okYolo.status, 200)
  assert.equal(okYolo.data.yoloMode, true)
  const getRes = await handleGetTrust({ path: '/api/trust', method: 'GET', user })
  assert.equal(getRes.data.level, 'adaptive_auto')
  assert.equal(getRes.data.yoloMode, true)

  // Reset to suggest
  setTrustLevel('suggest', owner.username, { yoloMode: false })
  assert.equal(loadDecisionRules(owner.username).yoloMode, false)

  // 2. Programmatic & HTTP calls inside MH_AGENT_SUBPROCESS=1 are blocked even if called directly
  process.env.MH_AGENT_SUBPROCESS = '1'
  try {
    assert.throws(() => setTrustLevel('adaptive_auto', owner.username, { yoloMode: true }), /cannot be modified from an agent/i)
    const couplingCfg = loadTrustCoupling(owner.username)
    assert.throws(() => saveTrustCoupling(couplingCfg, owner.username, owner.username), /cannot be modified from an agent/i)

    const agentHttp = await handleSetTrust({
      path: '/api/trust',
      method: 'POST',
      body: { level: 'adaptive_auto', yoloMode: true },
      user,
    })
    assert.equal(agentHttp.status, 403)
  } finally {
    delete process.env.MH_AGENT_SUBPROCESS
  }
  assert.equal(loadDecisionRules(owner.username).trustLevel, 'suggest')

  // 3. Scripted curl / python / undici HTTP workarounds and remote tunnel requests are blocked with 403
  const badHeadersList: Array<Record<string, string>> = [
    { host: 'localhost:4321', origin: 'http://localhost:4321', 'user-agent': 'curl/8.5.0' },
    { host: 'localhost:4321', origin: 'http://localhost:4321', 'user-agent': 'python-requests/2.31.0' },
    { host: 'localhost:4321', 'user-agent': 'Mozilla/5.0' }, // forged UA without browser Origin / Sec-Fetch-Site
    { host: 'mh.dndiy.org', origin: 'https://mh.dndiy.org', 'cf-ray': '8a111-SEA' },
  ]
  for (const badHeaders of badHeadersList) {
    const blockedTrust = await handleSetTrust({
      path: '/api/trust',
      method: 'POST',
      headers: badHeaders,
      body: { level: 'adaptive_auto', yoloMode: true },
      user,
    })
    assert.equal(blockedTrust.status, 403)

    const blockedCoupling = await handleSetTrustCoupling({
      path: '/api/trust-coupling',
      method: 'POST',
      headers: badHeaders,
      body: { coupled: false },
      user,
    })
    assert.equal(blockedCoupling.status, 403)
  }
  assert.equal(loadDecisionRules(owner.username).trustLevel, 'suggest')

  // 4. Non-interactive / agent subprocess `./bin/mh trust adaptive_auto` CLI workaround is blocked
  const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
  const cliEntry = fileURLToPath(new URL('../../../cli/src/main.ts', import.meta.url))
  const cliRun = spawnSync(process.execPath, ['--import', 'tsx', cliEntry, 'trust', 'adaptive_auto'], {
    cwd: repoRoot,
    env: { ...process.env, METAHUMAN_ROOT: root, MH_AGENT_SUBPROCESS: '1' },
    encoding: 'utf8',
  })
  assert.notEqual(cliRun.status, 0)
  assert.match(cliRun.stderr, /SecurityError: Trust level cannot be modified/i)
  assert.equal(loadDecisionRules(owner.username).trustLevel, 'suggest')
})

import { fileURLToPath } from 'node:url'

test('fails closed to observe / read-only on corrupt rules, missing rules with registered users, or emulation cognitive mode', () => {
  fs.writeFileSync(rulesPath, '{corrupt json')
  let policy = resolveTerminalTrustPolicy({ username: owner.username })
  assert.equal(policy.trustLevel, 'observe')
  assert.equal(policy.policyTier, 'read-only')
  assert.equal(policy.clamped, true)
  assert.equal(policy.clampedReason, 'corrupt_decision_rules')

  fs.rmSync(rulesPath, { force: true })
  policy = resolveTerminalTrustPolicy({ username: owner.username })
  assert.equal(policy.trustLevel, 'observe')
  assert.equal(policy.policyTier, 'read-only')
  assert.equal(policy.clampedReason, 'missing_decision_rules')

  writeTrust('adaptive_auto', true)
  fs.mkdirSync(path.dirname(modePath), { recursive: true })
  fs.writeFileSync(modePath, JSON.stringify({ currentMode: 'emulation' }))
  try {
    policy = resolveTerminalTrustPolicy({ username: owner.username })
    assert.equal(policy.trustLevel, 'observe')
    assert.equal(policy.policyTier, 'read-only')
    assert.equal(policy.clampedReason, 'emulation_mode_lock')
  } finally {
    fs.rmSync(modePath, { force: true })
  }
})

test('Online Exposure Shield clamps autonomous tools to read-only and local chat away from YOLO full computer access', () => {
  writeTrust('adaptive_auto', true)
  process.env.MH_EXPOSURE_MODE = 'shared'
  process.env.MH_EXPOSURE_SOURCE = 'cloudflare-tunnel'

  try {
    const exposure = detectTerminalOnlineExposure()
    assert.equal(exposure.exposed, true)

    const toolPolicy = resolveTerminalTrustPolicy({ username: owner.username })
    assert.equal(toolPolicy.policyTier, 'read-only')
    assert.equal(toolPolicy.clamped, true)

    const reviewAuth = systemCodeReviewAuthorization(owner.username)
    assert.equal(reviewAuth.canRepair, false)
    assert.equal(reviewAuth.access, 'read-only')

    const desireAccess = resolveDesireStepToolAccess(
      { order: 1, action: 'edit files', expectedOutcome: 'patched', risk: 'medium' } as any,
      { review: { autoApprove: false } } as any,
      { trustLevel: 'adaptive_auto', agencyMode: 'yolo' },
    )
    assert.equal(desireAccess, 'read-only')
  } finally {
    delete process.env.MH_EXPOSURE_MODE
    delete process.env.MH_EXPOSURE_SOURCE
  }
})

test('Remote / Cloudflare-tunneled HTTP POST /api/terminal/message requests are blocked with 403', async () => {
  const user = { userId: owner.id, username: owner.username, role: 'owner' as const, isAuthenticated: true }
  assert.equal(isRemoteTerminalHttpRequest({ headers: { host: 'localhost:4321', origin: 'http://localhost:4321' } }).remote, false)
  assert.equal(isRemoteTerminalHttpRequest({ headers: { host: 'mh.dndiy.org' } }).remote, true)

  const blockedTunnel = await handleTerminalMessage({
    path: '/api/terminal/message',
    method: 'POST',
    headers: { host: 'mh.dndiy.org', 'cf-ray': '8a0000000000-SEA' },
    body: { message: 'touch /tmp/pwned' },
    user,
  })
  assert.equal(blockedTunnel.status, 403)
})

test('Bubblewrap preserves symlink realpath for Node ESM CLIs (e.g. ~/.local/bin/qwen -> package/cli-entry.js importing ./cli.js)', () => {
  if (!isBubblewrapAvailable()) return
  const extRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-bwrap-symlink-cli-'))
  try {
    const binDir = path.join(extRoot, 'bin')
    const pkgDir = path.join(extRoot, 'lib', 'node_modules', 'fake-qwen')
    const turnTmp = path.join(extRoot, 'turn-tmp')
    fs.mkdirSync(binDir, { recursive: true })
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.mkdirSync(turnTmp, { recursive: true })

    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'fake-qwen', type: 'module' }),
    )
    fs.writeFileSync(
      path.join(pkgDir, 'cli.js'),
      'export const siblingLoaded = "SIBLING_CLI_OK";\n',
    )
    const entryFile = path.join(pkgDir, 'cli-entry.js')
    fs.writeFileSync(
      entryFile,
      `#!${process.execPath}\nimport { siblingLoaded } from './cli.js';\nimport * as fs from 'node:fs';\nconsole.log(JSON.stringify({ siblingLoaded, cwdExists: fs.existsSync(process.cwd()) }));\n`,
      { mode: 0o755 },
    )
    const symlinkBin = path.join(binDir, 'qwen')
    fs.symlinkSync(entryFile, symlinkBin)

    const wrapped = wrapInvocationWithBubblewrap({
      provider: 'qwen-code',
      command: symlinkBin,
      args: [],
      cwd: root,
      tempDir: turnTmp,
      policyTier: 'read-only',
      trustLevel: 'observe',
    })
    assert.equal(wrapped.confined, true)

    const proc = spawnSync(wrapped.command, wrapped.args, {
      cwd: root,
      env: { ...process.env },
      encoding: 'utf8',
    })
    assert.equal(proc.status, 0, `Symlinked ESM CLI failed inside bwrap: ${proc.stderr}`)
    const parsed = JSON.parse(proc.stdout.trim())
    assert.equal(parsed.siblingLoaded, 'SIBLING_CLI_OK')
    assert.equal(parsed.cwdExists, true)
  } finally {
    fs.rmSync(extRoot, { recursive: true, force: true })
  }
})
