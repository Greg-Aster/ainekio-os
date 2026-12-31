import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { systemPaths } from '../../storage/paths.js'
import * as s3Upload from '../../storage/s3-upload.js'
import { getTrainingCapabilities } from '../../training/training-launch.js'
import {
  handleGetAddons,
  handleInstallAddonStream,
  handleUninstallAddon,
  isAddonInstalled,
} from './addons.js'

const ownerReq = (body?: unknown, signal?: AbortSignal) => ({
  method: body === undefined ? 'GET' : 'POST',
  path: '/api/addons',
  body,
  signal,
  user: { userId: 'u-owner', username: 'owner', role: 'owner' as const, isAuthenticated: true },
}) as any

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function createKokoroFixture(root: string, opts: {
  marker?: boolean
  python?: boolean
  onnx?: boolean
  voices?: boolean
  server?: boolean
  defaults?: boolean
} = {}): string {
  const kokoroDir = path.join(root, 'external', 'kokoro')
  fs.mkdirSync(path.join(kokoroDir, 'venv', 'bin'), { recursive: true })
  fs.mkdirSync(path.join(kokoroDir, 'models'), { recursive: true })

  if (opts.python ?? true) {
    const py = path.join(kokoroDir, 'venv', 'bin', 'python3')
    fs.writeFileSync(py, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 })
  }
  if (opts.marker ?? true) {
    fs.writeFileSync(path.join(kokoroDir, 'venv', '.installed-ok'), 'kokoro-onnx\n')
  }
  if (opts.onnx ?? true) {
    fs.writeFileSync(path.join(kokoroDir, 'models', 'kokoro-v1.0.onnx'), 'onnx')
  }
  if (opts.voices ?? true) {
    fs.writeFileSync(path.join(kokoroDir, 'models', 'voices-v1.0.bin'), 'voices')
  }
  if (opts.server ?? true) {
    fs.writeFileSync(path.join(kokoroDir, 'kokoro_server.py'), '# server\n')
  }
  if (opts.defaults ?? true) {
    fs.writeFileSync(path.join(kokoroDir, 'server_defaults.py'), '# defaults\n')
  }
  return kokoroDir
}

test('addons endpoints enforce authentication, owner role, sanitized 500s, and >=3.10 catalog requirement', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-addons-auth-'))
  const origRoot = systemPaths.root
  const origEtc = systemPaths.etc
  systemPaths.root = root
  systemPaths.etc = path.join(root, 'etc')

  try {
    // Catalog maintained requirement matches install-kokoro.sh (>=3.10)
    const repoCatalog = JSON.parse(
      fs.readFileSync(new URL('../../../../../etc/addons.json', import.meta.url), 'utf8'),
    )
    assert.equal(repoCatalog.addons.kokoro.requirements.python, '>=3.10')

    const unauth = {
      method: 'GET',
      path: '/api/addons',
      user: { userId: 'anon', username: 'anon', role: 'guest' as const, isAuthenticated: false },
    } as any
    const standard = {
      method: 'GET',
      path: '/api/addons',
      user: { userId: 'u-std', username: 'std', role: 'standard' as const, isAuthenticated: true },
    } as any
    const guest = {
      method: 'GET',
      path: '/api/addons',
      user: { userId: 'u-guest', username: 'guest', role: 'guest' as const, isAuthenticated: true },
    } as any

    assert.equal((await handleGetAddons(unauth)).status, 401)
    assert.equal((await handleGetAddons(standard)).status, 403)
    assert.equal((await handleGetAddons(guest)).status, 403)
    assert.equal((await handleInstallAddonStream({ ...standard, method: 'POST', body: { addonId: 'kokoro' } })).status, 403)
    assert.equal((await handleUninstallAddon({ ...standard, method: 'POST', body: { addonId: 'kokoro' } })).status, 403)

    // Missing catalog returns sanitized 500 without leaking host paths
    const missing = await handleGetAddons(ownerReq())
    assert.equal(missing.status, 500)
    assert.equal((missing.error || '').includes(root), false, '500 error must not leak host paths')
  } finally {
    systemPaths.root = origRoot
    systemPaths.etc = origEtc
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('isAddonInstalled rejects partial installations missing completion marker or models', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-addons-install-check-'))
  const origRoot = systemPaths.root
  systemPaths.root = root

  try {
    assert.equal(isAddonInstalled('kokoro'), false)

    // Missing .installed-ok marker (partial venv install) -> false
    createKokoroFixture(root, { marker: false })
    assert.equal(isAddonInstalled('kokoro'), false)

    // Missing ONNX model -> false
    fs.rmSync(path.join(root, 'external'), { recursive: true, force: true })
    createKokoroFixture(root, { onnx: false })
    assert.equal(isAddonInstalled('kokoro'), false)

    // Missing voices bin -> false
    fs.rmSync(path.join(root, 'external'), { recursive: true, force: true })
    createKokoroFixture(root, { voices: false })
    assert.equal(isAddonInstalled('kokoro'), false)

    // Complete installation -> true for kokoro, false for other ids
    fs.rmSync(path.join(root, 'external'), { recursive: true, force: true })
    createKokoroFixture(root)
    assert.equal(isAddonInstalled('kokoro'), true)
    assert.equal(isAddonInstalled('other'), false)
  } finally {
    systemPaths.root = origRoot
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('uninstallAddon aborts and preserves venv when stopVoiceService fails', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-addons-uninstall-'))
  const origRoot = systemPaths.root
  systemPaths.root = root

  try {
    const kokoroDir = createKokoroFixture(root)
    const venvDir = path.join(kokoroDir, 'venv')
    assert.equal(fs.existsSync(venvDir), true)

    const blocked = await handleUninstallAddon(ownerReq({ addonId: 'kokoro' }), {
      stopVoiceService: async () => ({
        success: false,
        message: 'kokoro is running outside the voice server manager',
      }),
    })
    assert.equal(blocked.status, 409)
    assert.match(blocked.error || '', /running outside the voice server manager/)
    assert.equal(fs.existsSync(venvDir), true, 'venv must not be removed when stopVoiceService fails')

    const removed = await handleUninstallAddon(ownerReq({ addonId: 'kokoro' }), {
      stopVoiceService: async () => ({ success: true, message: 'Stopped kokoro server' }),
    })
    assert.equal(removed.status, 200)
    assert.equal(fs.existsSync(venvDir), false, 'venv should be removed after successful stop')
  } finally {
    systemPaths.root = origRoot
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('addon installer enforces single-flight mutex, UTF-8/line reassembly, pre-abort check, and detached process-group cleanup', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-addons-stream-'))
  const origRoot = systemPaths.root
  systemPaths.root = root

  try {
    const scriptPath = path.join(root, 'fake-installer.sh')
    const pidFile = path.join(root, 'pids.txt')
    const touchedIfSpawned = path.join(root, 'spawned.flag')

    // 1. Pre-aborted request must never spawn the installer
    fs.writeFileSync(scriptPath, `#!/usr/bin/env bash\ntouch "${touchedIfSpawned}"\n`, { mode: 0o755 })
    const preAborted = new AbortController()
    preAborted.abort()
    const preRes = await handleInstallAddonStream(ownerReq({ addonId: 'kokoro' }, preAborted.signal), {
      getInstaller: () => ({ scriptPath, args: [] }),
    })
    assert.equal(preRes.status, 499)
    assert.equal(fs.existsSync(touchedIfSpawned), false)

    // 2. Normal script with split multi-byte UTF-8 and partial lines across writes
    const utf8Script = path.join(root, 'utf8-installer.sh')
    fs.writeFileSync(utf8Script, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      // Emit rocket emoji (F0 9F 9A 80) split across two separate writes plus partial line
      'printf "hello \\xf0\\x9f"',
      'sleep 0.05',
      'printf "\\x9a\\x80 world\\nfinal-without-newline"',
      'exit 1',
    ].join('\n') + '\n', { mode: 0o755 })

    const utf8Res = await handleInstallAddonStream(ownerReq({ addonId: 'kokoro' }), {
      getInstaller: () => ({ scriptPath: utf8Script, args: [] }),
    })
    assert.equal(utf8Res.status, 200)
    assert.ok(utf8Res.stream)
    const frames: string[] = []
    for await (const frame of utf8Res.stream) {
      frames.push(frame)
    }
    const logMessages = frames
      .filter(f => f.startsWith('event: log\n'))
      .map(f => JSON.parse(f.split('data: ')[1]!).message)
    assert.deepEqual(logMessages, ['hello 🚀 world', 'final-without-newline'])

    // 3. SIGTERM-trapping detached installer with grandchild + concurrent 409 mutex + SIGKILL escalation
    const stubbornScript = path.join(root, 'stubborn-installer.sh')
    fs.writeFileSync(stubbornScript, [
      '#!/usr/bin/env bash',
      'trap "" TERM',
      'sleep 60 &',
      'CHILD_PID=$!',
      `printf "%s %s\\n" "$$" "$CHILD_PID" > "${pidFile}"`,
      'echo "STARTED"',
      'while true; do sleep 0.2; done',
    ].join('\n') + '\n', { mode: 0o755 })

    const controller = new AbortController()
    const streamRes = await handleInstallAddonStream(ownerReq({ addonId: 'kokoro' }, controller.signal), {
      getInstaller: () => ({ scriptPath: stubbornScript, args: [] }),
      killGraceMs: 250,
    })
    assert.equal(streamRes.status, 200)
    assert.ok(streamRes.stream)

    const iterator = streamRes.stream[Symbol.asyncIterator]()
    const startFrame = await iterator.next()
    assert.equal(startFrame.done, false)
    assert.match(startFrame.value, /^event: start/)

    const logFrame = await iterator.next()
    assert.equal(logFrame.done, false)
    assert.match(logFrame.value, /STARTED/)

    // Concurrent install and uninstall must both return 409 while active
    const overlapInstall = await handleInstallAddonStream(ownerReq({ addonId: 'kokoro' }), {
      getInstaller: () => ({ scriptPath: stubbornScript, args: [] }),
    })
    assert.equal(overlapInstall.status, 409)

    const overlapUninstall = await handleUninstallAddon(ownerReq({ addonId: 'kokoro' }), {
      stopVoiceService: async () => ({ success: true, message: 'ok' }),
    })
    assert.equal(overlapUninstall.status, 409)

    const [parentPid, childPid] = fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number)
    assert.ok(parentPid > 1 && childPid > 1)
    assert.equal(isPidAlive(parentPid), true)

    // Cancel stream via iterator.return() — must escalate to SIGKILL on process group and wait for exit before releasing lock
    await iterator.return?.()
    assert.equal(isPidAlive(parentPid), false, 'detached installer parent must be dead after cancel')
    assert.equal(isPidAlive(childPid), false, 'detached installer grandchild must be dead after process-group SIGKILL')

    // Lock is released once process group exited
    const afterCleanup = await handleUninstallAddon(ownerReq({ addonId: 'kokoro' }), {
      stopVoiceService: async () => ({ success: true, message: 'ok' }),
    })
    assert.equal(afterCleanup.status, 200)
  } finally {
    systemPaths.root = origRoot
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('s3-upload removes dead exports, validates env/endpoint/prefix, skips symlinks & FIFOs, and supports AbortSignal', async () => {
  // Dead helpers removed and createS3Client kept internal
  assert.equal('uploadFileToS3' in s3Upload, false)
  assert.equal('checkS3FileExists' in s3Upload, false)
  assert.equal('createS3Client' in s3Upload, false)

  const envBackup = {
    access: process.env.RUNPOD_S3_ACCESS_KEY,
    secret: process.env.RUNPOD_S3_SECRET_KEY,
    endpoint: process.env.RUNPOD_S3_ENDPOINT,
    bucket: process.env.RUNPOD_S3_BUCKET,
    region: process.env.RUNPOD_S3_REGION,
    mobile: process.env.METAHUMAN_MOBILE,
    tls: process.env.NODE_TLS_REJECT_UNAUTHORIZED,
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-s3-sec-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-s3-outside-'))
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-s3-cert-'))
  let server: https.Server | null = null

  try {
    // loadS3ConfigFromEnv validation + training-launch reuse
    process.env.METAHUMAN_MOBILE = 'true'
    process.env.RUNPOD_S3_ACCESS_KEY = 'ak-test'
    process.env.RUNPOD_S3_SECRET_KEY = 'sk-test'
    process.env.RUNPOD_S3_ENDPOINT = 'http://insecure.example.com/'
    assert.equal(s3Upload.loadS3ConfigFromEnv(), null)
    const capsInsecure = await getTrainingCapabilities('owner')
    assert.equal(capsInsecure.hasS3Configured, false)

    process.env.RUNPOD_S3_ENDPOINT = 'https://user:pass@storage.runpod.io/'
    assert.equal(s3Upload.loadS3ConfigFromEnv(), null)

    process.env.RUNPOD_S3_ENDPOINT = 'https://storage.runpod.io///'
    process.env.RUNPOD_S3_REGION = 'eu-west-1'
    process.env.RUNPOD_S3_BUCKET = 'custom-bucket'
    const loaded = s3Upload.loadS3ConfigFromEnv()
    assert.deepEqual(loaded, {
      accessKeyId: 'ak-test',
      secretAccessKey: 'sk-test',
      endpoint: 'https://storage.runpod.io',
      bucket: 'custom-bucket',
      region: 'eu-west-1',
    })
    const capsValid = await getTrainingCapabilities('owner')
    assert.equal(capsValid.hasS3Configured, true)

    // Direct uploadDirectoryToS3 validation errors
    const validLocalDir = path.join(root, 'payload')
    fs.mkdirSync(path.join(validLocalDir, 'nested'), { recursive: true })
    fs.writeFileSync(path.join(validLocalDir, 'adapter.bin'), 'adapter-bytes')
    fs.writeFileSync(path.join(validLocalDir, 'nested', 'config.json'), '{"ok":true}')
    fs.writeFileSync(path.join(validLocalDir, 'skip.tmp'), 'excluded')
    fs.writeFileSync(path.join(validLocalDir, 'keep(a+)+file'), 'literal-regex-chars')

    // Symlinked file, symlinked dir, and FIFO must all be skipped
    const externalSecret = path.join(outside, 'secret.txt')
    fs.writeFileSync(externalSecret, 'must-never-be-uploaded')
    fs.symlinkSync(externalSecret, path.join(validLocalDir, 'linked-secret.txt'))
    fs.symlinkSync(outside, path.join(validLocalDir, 'linked-dir'))
    execFileSync('mkfifo', [path.join(validLocalDir, 'named-pipe.fifo')])

    const baseConfig: s3Upload.S3Config = {
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      endpoint: 'https://127.0.0.1:1',
      bucket: 'test-bucket',
    }

    assert.equal((await s3Upload.uploadDirectoryToS3(validLocalDir, 'alice/run', { ...baseConfig, endpoint: 'http://127.0.0.1:1' })).success, false)
    assert.equal((await s3Upload.uploadDirectoryToS3(validLocalDir, 'alice/run', { ...baseConfig, endpoint: 'https://u:p@127.0.0.1:1' })).success, false)
    assert.equal((await s3Upload.uploadDirectoryToS3(validLocalDir, '/leading/slash', baseConfig)).success, false)
    assert.equal((await s3Upload.uploadDirectoryToS3(validLocalDir, 'alice/../bob', baseConfig)).success, false)

    const symlinkRoot = path.join(root, 'symlink-root')
    fs.symlinkSync(validLocalDir, symlinkRoot)
    const symlinkRootRes = await s3Upload.uploadDirectoryToS3(symlinkRoot, 'alice/run', baseConfig)
    assert.equal(symlinkRootRes.success, false)
    assert.match(symlinkRootRes.error || '', /regular directory/)

    // Ephemeral self-signed TLS server to exercise real Upload + client.destroy() + AbortSignal
    const keyPath = path.join(certDir, 'key.pem')
    const certPath = path.join(certDir, 'cert.pem')
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048',
      '-keyout', keyPath, '-out', certPath,
      '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1',
    ], { stdio: 'ignore' })

    const uploadedObjects = new Map<string, Buffer>()
    let holdNextRequest = false
    const heldResponses: Array<() => void> = []

    server = https.createServer({
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    }, (req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(Buffer.from(chunk)))
      req.on('end', () => {
        const respond = () => {
          if (req.method === 'PUT' && req.url) {
            const urlPath = decodeURIComponent(new URL(req.url, 'https://127.0.0.1').pathname)
            uploadedObjects.set(urlPath, Buffer.concat(chunks))
            res.writeHead(200, { ETag: '"fixture-etag"' })
            res.end()
          } else {
            res.writeHead(200)
            res.end()
          }
        }
        if (holdNextRequest) {
          holdNextRequest = false
          heldResponses.push(respond)
        } else {
          respond()
        }
      })
    })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

    const liveConfig: s3Upload.S3Config = {
      accessKeyId: 'ak-live',
      secretAccessKey: 'sk-live',
      endpoint: `https://127.0.0.1:${addr.port}/`,
      bucket: 'training-bucket',
      region: 'us-east-1',
    }

    const res = await s3Upload.uploadDirectoryToS3(
      validLocalDir,
      'alice/run-1/',
      liveConfig,
      ['*.tmp', '(a+)+'],
    )
    assert.equal(res.success, true, `upload failed: ${res.error}`)
    assert.equal(res.s3Key, 'alice/run-1')
    assert.equal(res.s3Url, `https://127.0.0.1:${addr.port}/training-bucket/alice/run-1`)

    const keys = [...uploadedObjects.keys()].sort()
    assert.deepEqual(keys, [
      '/training-bucket/alice/run-1/adapter.bin',
      '/training-bucket/alice/run-1/keep(a+)+file',
      '/training-bucket/alice/run-1/nested/config.json',
    ])
    const expectedBytes =
      Buffer.byteLength('adapter-bytes')
      + Buffer.byteLength('{"ok":true}')
      + Buffer.byteLength('literal-regex-chars')
    assert.equal(res.uploadedBytes, expectedBytes)

    // AbortSignal cancellation aborts in-flight upload cleanly
    holdNextRequest = true
    const abortController = new AbortController()
    const abortedUploadPromise = s3Upload.uploadDirectoryToS3(
      validLocalDir,
      'alice/run-abort',
      liveConfig,
      ['*.tmp'],
      undefined,
      abortController.signal,
    )
    setTimeout(() => abortController.abort(new Error('cancelled-by-test')), 50)
    const abortedRes = await abortedUploadPromise
    for (const resume of heldResponses) resume()
    assert.equal(abortedRes.success, false)
  } finally {
    if (server) {
      await new Promise<void>(resolve => server!.close(() => resolve()))
    }
    if (envBackup.access === undefined) delete process.env.RUNPOD_S3_ACCESS_KEY
    else process.env.RUNPOD_S3_ACCESS_KEY = envBackup.access
    if (envBackup.secret === undefined) delete process.env.RUNPOD_S3_SECRET_KEY
    else process.env.RUNPOD_S3_SECRET_KEY = envBackup.secret
    if (envBackup.endpoint === undefined) delete process.env.RUNPOD_S3_ENDPOINT
    else process.env.RUNPOD_S3_ENDPOINT = envBackup.endpoint
    if (envBackup.bucket === undefined) delete process.env.RUNPOD_S3_BUCKET
    else process.env.RUNPOD_S3_BUCKET = envBackup.bucket
    if (envBackup.region === undefined) delete process.env.RUNPOD_S3_REGION
    else process.env.RUNPOD_S3_REGION = envBackup.region
    if (envBackup.mobile === undefined) delete process.env.METAHUMAN_MOBILE
    else process.env.METAHUMAN_MOBILE = envBackup.mobile
    if (envBackup.tls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = envBackup.tls

    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
    fs.rmSync(certDir, { recursive: true, force: true })
  }
})

test('mobile main.js streams binaryStream responses and destroys stream on client disconnect', async (t) => {
  const require = createRequire(import.meta.url)
  const prevTestOnly = process.env.METAHUMAN_MOBILE_TEST_ONLY
  process.env.METAHUMAN_MOBILE_TEST_ONLY = '1'
  const { createMobileHttpHandler } = require('../../../../../apps/react-native/nodejs-assets/nodejs-project/main.js')

  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-main-binstream-'))
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<html></html>')

  let streamDestroyed = false
  let resolveDestroyed!: () => void
  const destroyedPromise = new Promise<void>(resolve => { resolveDestroyed = resolve })

  const payload = Buffer.from('mobile-binary-stream-exact-bytes')
  const handler = createMobileHttpHandler({
    staticDir,
    parseCookies: () => ({}),
    resolveUserFromCookie: () => null,
    isHostAllowed: () => true,
    isOriginAllowed: () => true,
    isMutatingMethod: () => false,
    mobileAgentLifecycle: {
      ensure: async () => {},
      stop: async () => {},
      getState: () => ({ desiredUsername: null, runningUsername: null }),
    },
    handleHttpRequest: async (params: { path: string }) => {
      if (params.path === '/api/mobile/download-slow') {
        let sentFirst = false
        const slow = new Readable({
          read() {
            if (!sentFirst) {
              sentFirst = true
              this.push(Buffer.from('first-chunk'))
            }
          },
          destroy(err, cb) {
            streamDestroyed = true
            resolveDestroyed()
            cb(err)
          },
        })
        return {
          status: 200,
          body: '',
          isBinary: true,
          isStreaming: true,
          binaryStream: slow,
          headers: { 'Content-Type': 'application/octet-stream' },
          cookies: [],
        }
      }
      return {
        status: 200,
        body: '',
        isBinary: true,
        isStreaming: true,
        binaryStream: Readable.from([payload.subarray(0, 12), payload.subarray(12)]),
        headers: {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(payload.length),
        },
        cookies: [],
      }
    },
  })

  const server = http.createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    fs.rmSync(staticDir, { recursive: true, force: true })
    if (prevTestOnly === undefined) delete process.env.METAHUMAN_MOBILE_TEST_ONLY
    else process.env.METAHUMAN_MOBILE_TEST_ONLY = prevTestOnly
  })

  const { port } = server.address() as { port: number }

  // 1. Full binary stream delivery
  const fullBytes = await new Promise<Buffer>((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/mobile/download' }, (res) => {
      assert.equal(res.statusCode, 200)
      assert.equal(res.headers['content-type'], 'application/vnd.android.package-archive')
      assert.equal(res.headers['content-length'], String(payload.length))
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks)))
    })
    req.on('error', reject)
  })
  assert.deepEqual(fullBytes, payload)

  // 2. Client disconnect destroys underlying Node stream
  await new Promise<void>((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/mobile/download-slow' }, (res) => {
      res.once('data', (chunk) => {
        assert.equal(chunk.toString('utf8'), 'first-chunk')
        req.destroy()
        resolve()
      })
    })
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'ECONNRESET') reject(err)
    })
  })

  await Promise.race([
    destroyedPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for binaryStream destroy')), 2000)),
  ])
  assert.equal(streamDestroyed, true)
})
