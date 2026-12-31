/**
 * Linux Kernel Bubblewrap (bwrap) Confinement for Terminal CLI Agents.
 *
 * Enforces hard kernel mount-namespace & PID-namespace boundaries around the
 * entire spawned CLI process (covering both built-in Node/Rust file tools such
 * as read_file/edit/write_file/glob/grep AND shell subprocesses) for all trust
 * tiers below unrestricted YOLO ('full'):
 *
 * 1. Repo-only visibility: Replaces the user's $HOME and /tmp with ephemeral
 *    tmpfs mounts so files outside the repository (e.g., ~/.ssh, ~/.cloudflared,
 *    ~/.aws, sibling repositories, /etc/shadow) do not exist inside the container.
 * 2. Sensitive-file masking inside the repo: Masks secrets, credentials, keys,
 *    session databases, user password hashes, recovery codes, encrypted vaults,
 *    and internal daemon tokens/sockets with unreadable 0o000 file mounts and
 *    empty tmpfs directories.
 * 3. Graduated read vs read-write repo mounts:
 *    - 'read-only' (observe, suggest): entire repository is mounted --ro-bind.
 *    - 'edit-only' / 'workspace-bounded' (supervised_auto, bounded_auto,
 *      adaptive_auto without YOLO): repository is mounted --bind writable,
 *      EXCEPT all trust, auth, and security-enforcement files (.git/hooks,
 *      decision-rules.json, trust-coupling.json, tool-executor.json,
 *      trust-policy.ts, bwrap-confinement.ts, etc.) remain --ro-bind immutable.
 * 4. 'full' (YOLO mode locally when not exposed online): runs directly on the
 *    host without bwrap repo confinement, giving full computer & file access
 *    while programmatic anti-self-escalation trust guards remain active.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type {
  TerminalPolicyTier,
  TerminalProvider,
  TerminalTrustLevelName,
} from './types.js'

const BWRAP_CANDIDATES = ['/usr/bin/bwrap', '/bin/bwrap'] as const

const SAFE_ETC_ENTRIES = [
  '/etc/passwd',
  '/etc/group',
  '/etc/nsswitch.conf',
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/hostname',
  '/etc/localtime',
  '/etc/timezone',
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/ld.so.conf.d',
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/pki',
  '/etc/alternatives',
  '/etc/gitconfig',
  '/etc/mime.types',
  '/etc/protocols',
  '/etc/services',
] as const

const STATIC_SENSITIVE_REPO_DIRS = [
  '.aws',
  '.claude',
  '.codex',
  '.ssh',
  'logs/run',
  'etc/.backups',
] as const

const STATIC_IMMUTABLE_SECURITY_PATHS = [
  '.git/hooks',
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'QWEN.md',
  'agents_big_brother',
  'start.sh',
  'stop.sh',
  'bin',
  'etc/tool-executor.json',
  'etc/trust-coupling.json',
  'etc/security-policy.json',
  'etc/services.json',
  'etc/agents.json',
  'etc/agency.json',
  'etc/deployment.json',
  'etc/runtime.json',
  'packages/core/src/security/trust-guard.ts',
  'packages/core/src/auth/identity.ts',
  'packages/core/src/security/trust-coupling.ts',
  'packages/core/src/security/security-policy.ts',
  'packages/core/src/terminal/trust-policy.ts',
  'packages/core/src/terminal/bwrap-confinement.ts',
  'packages/core/src/terminal/runtime.ts',
  'packages/core/src/terminal/providers/cli.ts',
  'packages/core/src/terminal/providers/session.ts',
  'packages/core/src/api/handlers/trust.ts',
  'packages/core/src/api/handlers/trust-coupling.ts',
  'packages/core/src/api/handlers/cognitive-mode.ts',
  'packages/core/src/api/handlers/terminal.ts',
  'packages/cli/src/main.ts',
] as const

const PROFILE_IMMUTABLE_REL_PATHS = [
  'persona/decision-rules.json',
  'etc/trust-coupling.json',
  'persona/cognitive-mode.json',
  'etc/cognitive-mode.json',
  'etc/operator.json',
  'etc/autonomy.json',
  'etc/agency.json',
] as const

export function resolveBubblewrapBinary(): string | null {
  if (process.platform !== 'linux') return null
  for (const candidate of BWRAP_CANDIDATES) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // keep checking
    }
  }
  return null
}

export function isBubblewrapAvailable(): boolean {
  return resolveBubblewrapBinary() !== null
}

function isSensitiveFilename(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower.endsWith('.example') || lower.endsWith('.sample') || lower.endsWith('.template')) {
    return false
  }
  if (lower === '.env' || lower.startsWith('.env.')) return true
  if (lower === '.npmrc' || lower === '.netrc') return true
  if (lower === 'credentials.txt' || lower.includes('credentials') && lower.endsWith('.json')) return true
  if (lower === 'recovery-codes.json' || lower === 'runpod.json' || lower === 'cloudflare.json') return true
  if (
    lower.endsWith('.pem')
    || lower.endsWith('.key')
    || lower.endsWith('.p12')
    || lower.endsWith('.pfx')
    || lower.endsWith('.kdbx')
    || lower.endsWith('.enc')
  ) {
    return true
  }
  if (lower.startsWith('id_rsa') || lower.startsWith('id_ed25519') || lower.startsWith('id_ecdsa')) {
    return true
  }
  return false
}

function listDirectSensitiveFiles(dirPath: string): string[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true })
  } catch {
    return []
  }
  const found: string[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (isSensitiveFilename(entry.name)) {
      found.push(path.join(dirPath, entry.name))
    }
  }
  return found
}

function isResolvedInsideWorkspace(targetPath: string, realWorkspaceDir: string): boolean {
  try {
    const resolvedTarget = fs.realpathSync(targetPath)
    return isInside(resolvedTarget, realWorkspaceDir)
  } catch {
    return false
  }
}

export function collectSensitiveRepoDirs(workspaceDir: string): string[] {
  let realWorkspace: string
  try {
    realWorkspace = fs.realpathSync(workspaceDir)
  } catch {
    realWorkspace = path.resolve(workspaceDir)
  }
  const dirs = new Set<string>()
  for (const rel of STATIC_SENSITIVE_REPO_DIRS) {
    const target = path.join(workspaceDir, rel)
    try {
      if (fs.lstatSync(target).isDirectory() && isResolvedInsideWorkspace(target, realWorkspace)) {
        dirs.add(target)
      }
    } catch {}
  }

  const profilesDir = path.join(workspaceDir, 'profiles')
  try {
    for (const prof of fs.readdirSync(profilesDir, { withFileTypes: true })) {
      if (!prof.isDirectory()) continue
      for (const rel of ['.backups', 'etc/.backups', 'persona/.backups']) {
        const target = path.join(profilesDir, prof.name, rel)
        try {
          if (fs.lstatSync(target).isDirectory() && isResolvedInsideWorkspace(target, realWorkspace)) {
            dirs.add(target)
          }
        } catch {}
      }
    }
  } catch {}

  return [...dirs]
}

export function collectSensitiveRepoFiles(workspaceDir: string): string[] {
  let realWorkspace: string
  try {
    realWorkspace = fs.realpathSync(workspaceDir)
  } catch {
    realWorkspace = path.resolve(workspaceDir)
  }
  const files = new Set<string>()

  for (const dir of [workspaceDir, path.join(workspaceDir, 'etc'), path.join(workspaceDir, 'docker')]) {
    for (const file of listDirectSensitiveFiles(dir)) {
      if (isResolvedInsideWorkspace(file, realWorkspace)) files.add(file)
    }
  }

  const usersDb = path.join(workspaceDir, 'persona', 'users.json')
  try {
    if (fs.lstatSync(usersDb).isFile() && isResolvedInsideWorkspace(usersDb, realWorkspace)) {
      files.add(usersDb)
    }
  } catch {}

  const profilesDir = path.join(workspaceDir, 'profiles')
  try {
    for (const prof of fs.readdirSync(profilesDir, { withFileTypes: true })) {
      if (!prof.isDirectory()) continue
      const profRoot = path.join(profilesDir, prof.name)
      for (const sub of [
        profRoot,
        path.join(profRoot, 'etc'),
        path.join(profRoot, 'persona'),
        path.join(profRoot, 'state'),
      ]) {
        for (const file of listDirectSensitiveFiles(sub)) {
          if (isResolvedInsideWorkspace(file, realWorkspace)) files.add(file)
        }
      }
    }
  } catch {}

  return [...files]
}

export function collectImmutableSecurityPaths(workspaceDir: string): string[] {
  let realWorkspace: string
  try {
    realWorkspace = fs.realpathSync(workspaceDir)
  } catch {
    realWorkspace = path.resolve(workspaceDir)
  }
  const locked = new Set<string>()

  for (const rel of STATIC_IMMUTABLE_SECURITY_PATHS) {
    const target = path.join(workspaceDir, rel)
    try {
      const stat = fs.lstatSync(target)
      if ((stat.isFile() || stat.isDirectory()) && isResolvedInsideWorkspace(target, realWorkspace)) {
        locked.add(target)
      }
    } catch {}
  }

  const profilesDir = path.join(workspaceDir, 'profiles')
  try {
    for (const prof of fs.readdirSync(profilesDir, { withFileTypes: true })) {
      if (!prof.isDirectory()) continue
      const profRoot = path.join(profilesDir, prof.name)
      for (const rel of PROFILE_IMMUTABLE_REL_PATHS) {
        const target = path.join(profRoot, rel)
        try {
          if (fs.lstatSync(target).isFile() && isResolvedInsideWorkspace(target, realWorkspace)) {
            locked.add(target)
          }
        } catch {}
      }
    }
  } catch {}

  return [...locked]
}

function addSystemRootMount(bwrapArgs: string[], hostPath: string): void {
  try {
    const stat = fs.lstatSync(hostPath)
    if (stat.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(hostPath)
      bwrapArgs.push('--symlink', linkTarget, hostPath)
    } else if (stat.isDirectory()) {
      bwrapArgs.push('--ro-bind', hostPath, hostPath)
    }
  } catch {}
}

function addRoBindIfExists(bwrapArgs: string[], hostPath: string): void {
  try {
    const stat = fs.lstatSync(hostPath)
    if (stat.isSymbolicLink()) {
      const real = fs.realpathSync(hostPath)
      bwrapArgs.push('--ro-bind', real, hostPath)
    } else if (stat.isFile() || stat.isDirectory()) {
      bwrapArgs.push('--ro-bind', hostPath, hostPath)
    }
  } catch {}
}

function addRwBindIfExists(bwrapArgs: string[], hostPath: string): void {
  try {
    const stat = fs.lstatSync(hostPath)
    if (stat.isFile() || stat.isDirectory()) {
      bwrapArgs.push('--bind', hostPath, hostPath)
    }
  } catch {}
}

function isInside(childPath: string, parentPath: string): boolean {
  const c = path.resolve(childPath)
  const p = path.resolve(parentPath)
  return c === p || `${c}${path.sep}`.startsWith(`${p}${path.sep}`)
}

/**
 * Mount an absolute executable inside bwrap while preserving its symlink
 * realpath so Node ESM wrappers (e.g. ~/.local/bin/qwen -> ~/.nvm/.../cli-entry.js)
 * resolve sibling relative imports (`./cli.js`) from their true package directory.
 */
function mountExecutablePreservingRealpath(
  bwrapArgs: string[],
  execPath: string,
  mountedRoots: readonly string[],
  realHome: string,
  workspaceDir: string,
): void {
  if (!path.isAbsolute(execPath)) return
  try {
    const stat = fs.lstatSync(execPath)
    if (stat.isSymbolicLink()) {
      const realExec = fs.realpathSync(execPath)
      if (!mountedRoots.some(root => isInside(realExec, root))) {
        const pkgDir = path.dirname(realExec)
        if (
          pkgDir !== '/'
          && pkgDir !== realHome
          && !isInside(realHome, pkgDir)
          && !isInside(workspaceDir, pkgDir)
        ) {
          bwrapArgs.push('--ro-bind', pkgDir, pkgDir)
        } else {
          bwrapArgs.push('--ro-bind', realExec, realExec)
        }
      }
      if (!mountedRoots.some(root => isInside(execPath, root))) {
        bwrapArgs.push('--symlink', realExec, execPath)
      }
    } else if (stat.isFile()) {
      if (!mountedRoots.some(root => isInside(execPath, root))) {
        bwrapArgs.push('--ro-bind', execPath, execPath)
      }
    }
  } catch {}
}

export interface BubblewrapWrapRequest {
  provider: TerminalProvider
  command: string
  args: string[]
  cwd: string
  tempDir: string
  isolatedHome?: string
  policyTier?: TerminalPolicyTier
  trustLevel?: TerminalTrustLevelName
  onlineExposed?: boolean
}

export interface BubblewrapWrapResult {
  command: string
  args: string[]
  confined: boolean
  containerHome?: string
}

/**
 * Wrap a provider CLI invocation in a Linux Bubblewrap container when policyTier
 * is below 'full' (YOLO). Fails closed with an explicit error if confinement is
 * required on Linux and bwrap is missing.
 */
export function wrapInvocationWithBubblewrap(req: BubblewrapWrapRequest): BubblewrapWrapResult {
  if (!req.policyTier || req.policyTier === 'full') {
    return { command: req.command, args: req.args, confined: false }
  }

  const bwrapBin = resolveBubblewrapBinary()
  if (!bwrapBin) {
    if (process.platform === 'linux') {
      throw new Error('Bubblewrap (/usr/bin/bwrap) is required to enforce non-YOLO trust confinement on Linux.')
    }
    return { command: req.command, args: req.args, confined: false }
  }

  const workspaceDir = path.resolve(req.cwd)
  const tempDir = path.resolve(req.tempDir)
  const realHome = path.resolve(process.env.HOME || os.homedir())

  // Create a 0-byte 0o000 mask file inside tempDir for masking sensitive files inside the repo
  const maskFile = path.join(tempDir, '.mh-masked-secret')
  fs.writeFileSync(maskFile, '', { mode: 0o000 })
  fs.chmodSync(maskFile, 0o000)

  const bwrapArgs: string[] = [
    '--die-with-parent',
    '--new-session',
    '--unshare-pid',
  ]

  // 1. Read-only OS runtime mounts
  addSystemRootMount(bwrapArgs, '/usr')
  addSystemRootMount(bwrapArgs, '/bin')
  addSystemRootMount(bwrapArgs, '/sbin')
  addSystemRootMount(bwrapArgs, '/lib')
  addSystemRootMount(bwrapArgs, '/lib64')
  addSystemRootMount(bwrapArgs, '/lib32')

  bwrapArgs.push('--proc', '/proc')
  bwrapArgs.push('--dev', '/dev')
  bwrapArgs.push('--tmpfs', '/tmp')
  bwrapArgs.push('--tmpfs', '/run')
  try {
    if (fs.lstatSync('/var/tmp').isDirectory()) bwrapArgs.push('--tmpfs', '/var/tmp')
  } catch {}

  for (const etcEntry of SAFE_ETC_ENTRIES) {
    addRoBindIfExists(bwrapArgs, etcEntry)
  }

  // 2. Replace user $HOME with empty tmpfs so NO outside-repo directories/files are visible
  if (realHome !== '/' && !isInside(realHome, '/tmp')) {
    bwrapArgs.push('--tmpfs', realHome)
  }

  const mountedRoots: string[] = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32', workspaceDir]

  // Read-only runtime toolchains inside $HOME (Node/NVM, npm/pnpm globals, Rust/Cargo)
  for (const runtimeRel of ['.nvm', '.npm-global', '.local/lib', '.local/share/pnpm', '.bun', '.cargo/bin', '.rustup']) {
    const runtimePath = path.join(realHome, runtimeRel)
    if (!isInside(workspaceDir, runtimePath)) {
      addRoBindIfExists(bwrapArgs, runtimePath)
      try {
        if (fs.existsSync(runtimePath)) mountedRoots.push(runtimePath)
      } catch {}
    }
  }

  // Ensure current Node binary directory is reachable for #!/usr/bin/env node scripts
  const nodeBinDir = path.dirname(process.execPath)
  if (!mountedRoots.some(root => isInside(nodeBinDir, root))) {
    addRoBindIfExists(bwrapArgs, nodeBinDir)
    mountedRoots.push(nodeBinDir)
  }

  // Minimal provider state in $HOME (never SSH keys, cloudflared, browser data, or sibling repos)
  if (req.provider === 'qwen-code') {
    addRoBindIfExists(bwrapArgs, path.join(realHome, '.qwen', 'settings.json'))
    addRoBindIfExists(bwrapArgs, path.join(realHome, '.qwen', 'agents'))
    addRwBindIfExists(bwrapArgs, path.join(realHome, '.qwen', 'projects'))
    addRwBindIfExists(bwrapArgs, path.join(realHome, '.qwen', 'sessions'))
  }
  const allowCodexSubagent = req.provider === 'codex'
    || (req.provider === 'qwen-code' && req.trustLevel === 'adaptive_auto' && !req.onlineExposed)
  if (allowCodexSubagent) {
    addRoBindIfExists(bwrapArgs, path.join(realHome, '.codex', 'auth.json'))
    addRoBindIfExists(bwrapArgs, path.join(realHome, '.codex', 'config.toml'))
    addRwBindIfExists(bwrapArgs, path.join(realHome, '.codex', 'sessions'))
    mountExecutablePreservingRealpath(
      bwrapArgs,
      path.join(realHome, '.local', 'bin', 'codex'),
      mountedRoots,
      realHome,
      workspaceDir,
    )
  }
  if (req.provider === 'claude-code') {
    addRoBindIfExists(bwrapArgs, path.join(realHome, '.claude.json'))
    addRwBindIfExists(bwrapArgs, path.join(realHome, '.claude', 'projects'))
  }

  // 3. Mount ONLY the target repository workspace (read-only at observe/suggest, writable above)
  if (req.policyTier === 'read-only') {
    bwrapArgs.push('--ro-bind', workspaceDir, workspaceDir)
  } else {
    bwrapArgs.push('--bind', workspaceDir, workspaceDir)
  }

  // 4. Mask sensitive directories inside the repo (.aws, logs/run sessions & tokens, backups)
  for (const sensitiveDir of collectSensitiveRepoDirs(workspaceDir)) {
    bwrapArgs.push('--tmpfs', sensitiveDir)
  }

  // 5. Lock trust, auth, and security-enforcement files --ro-bind even when repo is writable
  if (req.policyTier !== 'read-only') {
    for (const immutablePath of collectImmutableSecurityPaths(workspaceDir)) {
      addRoBindIfExists(bwrapArgs, immutablePath)
    }
  }

  // 6. Mask sensitive secret files inside the repo (.env, credentials, users.json, recovery-codes, *.enc, *.key)
  for (const sensitiveFile of collectSensitiveRepoFiles(workspaceDir)) {
    bwrapArgs.push('--ro-bind', maskFile, sensitiveFile)
  }

  // 7. Re-mount ONLY this turn's isolated tempDir (and lock the 0o000 mask file inside it)
  bwrapArgs.push('--bind', tempDir, tempDir)
  bwrapArgs.push('--ro-bind', maskFile, maskFile)

  // If isolatedHome resides inside workspaceDir (e.g. logs/run/terminal/jobs/.../qwen-home),
  // bind-mount it at /tmp/.mh-isolated-home so qwen's inner executionSandbox never sees $HOME overlapping workspaceDir.
  let containerHome: string | undefined
  if (req.isolatedHome) {
    const resolvedIsoHome = path.resolve(req.isolatedHome)
    containerHome = '/tmp/.mh-isolated-home'
    bwrapArgs.push('--bind', resolvedIsoHome, containerHome)
  }

  // Allow isolated unit-test mock spy files in /tmp/mh-(terminal-service|codex-model)-* to record CLI args
  if (
    workspaceDir.startsWith(path.join(os.tmpdir(), 'mh-terminal-service-'))
    || workspaceDir.startsWith(path.join(os.tmpdir(), 'mh-codex-model-'))
  ) {
    for (const spyName of ['codex-calls.jsonl', 'calls.jsonl']) {
      const testSpyPath = path.join(workspaceDir, spyName)
      if (fs.existsSync(testSpyPath)) {
        bwrapArgs.push('--bind', testSpyPath, testSpyPath)
      }
    }
  }

  // Ensure custom absolute executable paths outside /usr & workspace (including symlinked Node CLIs like ~/.local/bin/qwen) preserve their symlink realpath
  mountExecutablePreservingRealpath(bwrapArgs, req.command, mountedRoots, realHome, workspaceDir)

  bwrapArgs.push('--chdir', workspaceDir, '--', req.command, ...req.args)

  return {
    command: bwrapBin,
    args: bwrapArgs,
    confined: true,
    ...(containerHome ? { containerHome } : {}),
  }
}
