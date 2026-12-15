import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-terminal-trust-policy-'))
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

const { setAuditEnabled } = await import('../audit.js')
const { eventBus } = await import('../infrastructure/event-bus/client.js')
const { createUser } = await import('../users.js')
const { handleTerminalMessage } = await import('../api/handlers/terminal.js')
const { systemCodeReviewAuthorization } = await import('../help-tickets/code-review.js')
const { resolveDesireStepToolAccess } = await import('../nodes/agency/desire-executor.node.js')
const { buildBigBrotherCLIInvocation } = await import('./providers/cli.js')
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
  eventBus.disconnect()
  fs.rmSync(root, { recursive: true, force: true })
})

const owner = createUser('trust-owner', 'owner-pass', 'owner')
const rulesPath = path.join(root, 'profiles', owner.username, 'persona', 'decision-rules.json')
const modePath = path.join(root, 'profiles', owner.username, 'etc', 'cognitive-mode.json')

function writeTrust(trustLevel: string): void {
  fs.mkdirSync(path.dirname(rulesPath), { recursive: true })
  fs.writeFileSync(rulesPath, JSON.stringify({ trustLevel }, null, 2))
}

test('all 5 TrustLevels map cleanly to graduated CLI flags and Linux kernel sandbox policies across providers', () => {
  const expectations = [
    {
      trust: 'observe',
      tier: 'read-only',
      qwenMode: 'plan',
      qwenSandboxFs: 'read-only',
      qwenExcludeAgent: true,
      codexSandbox: 'read-only',
      codexBypass: false,
    },
    {
      trust: 'suggest',
      tier: 'read-only',
      qwenMode: 'plan',
      qwenSandboxFs: 'read-only',
      qwenExcludeAgent: false,
      codexSandbox: 'read-only',
      codexBypass: false,
    },
    {
      trust: 'supervised_auto',
      tier: 'edit-only',
      qwenMode: 'auto-edit',
      qwenSandboxFs: 'workspace-write',
      qwenExcludeAgent: true,
      codexSandbox: 'workspace-write',
      codexBypass: false,
    },
    {
      trust: 'bounded_auto',
      tier: 'workspace-bounded',
      qwenMode: 'yolo',
      qwenSandboxFs: 'workspace-write',
      qwenExcludeAgent: false,
      codexSandbox: 'workspace-write',
      codexBypass: false,
    },
    {
      trust: 'adaptive_auto',
      tier: 'full',
      qwenMode: 'yolo',
      qwenSandboxFs: null,
      qwenExcludeAgent: false,
      codexSandbox: null,
      codexBypass: true,
    },
  ] as const

  for (const exp of expectations) {
    writeTrust(exp.trust)
    const policy = resolveTerminalTrustPolicy({ username: owner.username, mode: 'chat' })
    assert.equal(policy.configured, true)
    assert.equal(policy.trustLevel, exp.trust)
    assert.equal(policy.policyTier, exp.tier)
    assert.equal(policy.onlineExposed, false)

    const qwenInv = buildBigBrotherCLIInvocation('qwen-code', 'test prompt', {
      session: { threadId: 't-1' },
      workingDirectory: root,
      policyTier: policy.policyTier,
      trustLevel: policy.trustLevel,
      onlineExposed: policy.onlineExposed,
    }, root)
    try {
      assert.equal(
        qwenInv.args[qwenInv.args.indexOf('--approval-mode') + 1],
        exp.qwenMode,
        `qwen-code approval-mode mismatch for ${exp.trust}`,
      )
      assert.equal(
        qwenInv.args.includes('--exclude-tools=agent'),
        exp.qwenExcludeAgent,
        `qwen-code agent exclusion mismatch for ${exp.trust}`,
      )
      if (exp.qwenSandboxFs) {
        const sysPath = qwenInv.env?.QWEN_CODE_SYSTEM_SETTINGS_PATH
        if (sysPath) {
          const sysJson = JSON.parse(fs.readFileSync(sysPath, 'utf8'))
          assert.equal(sysJson.tools.executionSandbox.filesystem, exp.qwenSandboxFs)
          assert.equal(sysJson.tools.executionSandbox.network, 'closed')
        }
      } else {
        assert.equal(qwenInv.env?.QWEN_CODE_SYSTEM_SETTINGS_PATH, undefined)
      }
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
        `codex bypass mismatch for ${exp.trust}`,
      )
      if (exp.codexSandbox) {
        assert.equal(codexInv.args[codexInv.args.indexOf('--sandbox') + 1], exp.codexSandbox)
      }
    } finally {
      fs.rmSync(codexInv.tempDir, { recursive: true, force: true })
    }

    const claudeInv = buildBigBrotherCLIInvocation('claude-code', 'test prompt', {
      policyTier: policy.policyTier,
    }, root)
    try {
      assert.equal(
        claudeInv.args.includes('--dangerously-skip-permissions'),
        exp.tier === 'full',
      )
    } finally {
      fs.rmSync(claudeInv.tempDir, { recursive: true, force: true })
    }

    const geminiInv = buildBigBrotherCLIInvocation('gemini', 'test prompt', {
      policyTier: policy.policyTier,
    }, root)
    try {
      assert.equal(
        geminiInv.args.includes('--dangerously-skip-permissions'),
        exp.tier === 'full',
      )
      if (exp.tier !== 'full') {
        assert.equal(geminiInv.args.includes('--sandbox'), true)
      }
    } finally {
      fs.rmSync(geminiInv.tempDir, { recursive: true, force: true })
    }
  }
})

test('fails closed to observe / read-only on corrupt rules, missing rules with registered users, or emulation cognitive mode', () => {
  // 1. Corrupt JSON
  fs.writeFileSync(rulesPath, '{corrupt json')
  let policy = resolveTerminalTrustPolicy({ username: owner.username, mode: 'chat' })
  assert.equal(policy.trustLevel, 'observe')
  assert.equal(policy.policyTier, 'read-only')
  assert.equal(policy.clamped, true)
  assert.equal(policy.clampedReason, 'corrupt_decision_rules')

  // 2. Missing file when registered users exist
  fs.rmSync(rulesPath, { force: true })
  policy = resolveTerminalTrustPolicy({ username: owner.username, mode: 'tool' })
  assert.equal(policy.trustLevel, 'observe')
  assert.equal(policy.policyTier, 'read-only')
  assert.equal(policy.clampedReason, 'missing_decision_rules')

  // 3. Emulation mode locks even adaptive_auto down to observe
  writeTrust('adaptive_auto')
  fs.mkdirSync(path.dirname(modePath), { recursive: true })
  fs.writeFileSync(modePath, JSON.stringify({ currentMode: 'emulation' }))
  try {
    policy = resolveTerminalTrustPolicy({ username: owner.username, mode: 'chat' })
    assert.equal(policy.trustLevel, 'observe')
    assert.equal(policy.policyTier, 'read-only')
    assert.equal(policy.clampedReason, 'emulation_mode_lock')
  } finally {
    fs.rmSync(modePath, { force: true })
  }
})

test('Online Exposure Shield clamps autonomous tools to read-only and local chat away from unsandboxed YOLO even at adaptive_auto', () => {
  writeTrust('adaptive_auto')
  process.env.MH_EXPOSURE_MODE = 'shared'
  process.env.MH_EXPOSURE_SOURCE = 'cloudflare-tunnel'

  try {
    const exposure = detectTerminalOnlineExposure()
    assert.equal(exposure.exposed, true)
    assert.equal(exposure.source, 'cloudflare-tunnel')

    // Autonomous tool / robot delegation clamped strictly to read-only
    const toolPolicy = resolveTerminalTrustPolicy({ username: owner.username, mode: 'tool' })
    assert.equal(toolPolicy.onlineExposed, true)
    assert.equal(toolPolicy.policyTier, 'read-only')
    assert.equal(toolPolicy.clamped, true)
    assert.match(toolPolicy.status?.summary || '', /ONLINE SHIELD/)

    // Execute sessions also clamped strictly to read-only
    const execPolicy = resolveTerminalTrustPolicy({ username: owner.username, mode: 'execute' })
    assert.equal(execPolicy.policyTier, 'read-only')

    // Code review cannot auto-repair while exposed online
    const reviewAuth = systemCodeReviewAuthorization(owner.username)
    assert.equal(reviewAuth.canRepair, false)
    assert.equal(reviewAuth.access, 'read-only')

    // Desire executor cannot grant repair while exposed online
    const desireAccess = resolveDesireStepToolAccess(
      { order: 1, action: 'edit files', expectedOutcome: 'patched', risk: 'medium' } as any,
      { review: { autoApprove: false } } as any,
      { trustLevel: 'adaptive_auto', agencyMode: 'yolo' },
    )
    assert.equal(desireAccess, 'read-only')

    // Local owner interactive chat clamped from 'full' down to 'workspace-bounded' (kernel bwrap + network closed + agent/web_fetch excluded)
    const chatPolicy = resolveTerminalTrustPolicy({ username: owner.username, mode: 'chat' })
    assert.equal(chatPolicy.policyTier, 'workspace-bounded')
    assert.equal(chatPolicy.clamped, true)

    const qwenChat = buildBigBrotherCLIInvocation('qwen-code', 'inspect workspace', {
      session: { threadId: 't-online' },
      workingDirectory: root,
      policyTier: chatPolicy.policyTier,
      trustLevel: chatPolicy.trustLevel,
      onlineExposed: chatPolicy.onlineExposed,
    }, root)
    try {
      assert.equal(qwenChat.args.includes('--exclude-tools=agent'), true)
      assert.equal(qwenChat.args.includes('--exclude-tools=web_fetch'), true)
      if (qwenChat.env?.QWEN_CODE_SYSTEM_SETTINGS_PATH) {
        const sysJson = JSON.parse(fs.readFileSync(qwenChat.env.QWEN_CODE_SYSTEM_SETTINGS_PATH, 'utf8'))
        assert.equal(sysJson.tools.executionSandbox.network, 'closed')
        assert.equal(sysJson.tools.executionSandbox.filesystem, 'workspace-write')
      }
    } finally {
      fs.rmSync(qwenChat.tempDir, { recursive: true, force: true })
    }
  } finally {
    delete process.env.MH_EXPOSURE_MODE
    delete process.env.MH_EXPOSURE_SOURCE
  }
})

test('Remote / Cloudflare-tunneled HTTP POST /api/terminal/message requests are blocked with 403', async () => {
  const user = { userId: owner.id, username: owner.username, role: 'owner' as const, isAuthenticated: true }

  assert.equal(isRemoteTerminalHttpRequest({ headers: { host: 'localhost:4321', origin: 'http://localhost:4321' } }).remote, false)
  assert.equal(isRemoteTerminalHttpRequest({ headers: { host: '127.0.0.1:4321' } }).remote, false)
  assert.equal(isRemoteTerminalHttpRequest({ headers: { host: 'mh.dndiy.org' } }).remote, true)
  assert.equal(isRemoteTerminalHttpRequest({ headers: { host: 'localhost:4321', 'cf-connecting-ip': '203.0.113.10' } }).remote, true)
  assert.equal(isRemoteTerminalHttpRequest({ headers: { host: 'localhost:4321', 'x-forwarded-for': '198.51.100.7' } }).remote, true)

  const blockedTunnel = await handleTerminalMessage({
    path: '/api/terminal/message',
    method: 'POST',
    headers: { host: 'mh.dndiy.org', 'cf-ray': '8a0000000000-SEA' },
    body: { message: 'touch /tmp/pwned' },
    user,
  })
  assert.equal(blockedTunnel.status, 403)
  assert.match(blockedTunnel.error || '', /Remote terminal execution is blocked/i)
})
