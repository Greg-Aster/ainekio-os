import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createOllamaGgufModel } from './ollama-lora.js'
import { initializeEncryption, lockProfile } from '../security/encryption.js'
import { registerProfileStorageConfigGetter, systemPaths } from '../storage/path-builder.js'
import { getProfileStorageConfig } from '../auth/users.js'

test('createOllamaGgufModel rejects invalid model names, Modelfile injection paths, and escaping symlinks', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-ollama-gguf-'))
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-ollama-outside-'))
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outsideDir, { recursive: true, force: true })
  })

  const validGguf = path.join(root, 'model.gguf')
  fs.writeFileSync(validGguf, 'GGUF')

  for (const badName of ['', '   ', '-flag', 'UPPER:candidate', 'bad\nSYSTEM hijack', '../escape', 'a b']) {
    await assert.rejects(
      createOllamaGgufModel(badName, validGguf, 'http://127.0.0.1:11434', root),
      /Invalid candidate model name/,
    )
  }

  for (const badPath of ['', '   ', `${validGguf}\nSYSTEM hijack`, `${root}/"evil".gguf`, `${root}/evil\\path.gguf`]) {
    await assert.rejects(
      createOllamaGgufModel('candidate-model:candidate', badPath, 'http://127.0.0.1:11434', root),
      /Invalid GGUF candidate path/,
    )
  }

  const outsideGguf = path.join(outsideDir, 'outside.gguf')
  fs.writeFileSync(outsideGguf, 'gguf')
  const symlinkGguf = path.join(root, 'link.gguf')
  fs.symlinkSync(outsideGguf, symlinkGguf)
  await assert.rejects(
    createOllamaGgufModel('candidate-model:candidate', symlinkGguf, 'http://127.0.0.1:11434', root),
    /escapes allowed directory/,
  )
})

test('createOllamaGgufModel enforces DNS/SSRF guard, locked profile check, and AbortSignal cancellation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-ollama-ssrf-'))
  const previousUsersDb = systemPaths.usersDb
  const previousPath = process.env.PATH
  t.after(() => {
    lockProfile(root)
    systemPaths.usersDb = previousUsersDb
    process.env.PATH = previousPath
    fs.rmSync(root, { recursive: true, force: true })
  })

  const validGguf = path.join(root, 'model.gguf')
  fs.writeFileSync(validGguf, 'GGUF')

  // Literal metadata IP is blocked
  await assert.rejects(
    createOllamaGgufModel('candidate-model:candidate', validGguf, 'http://169.254.169.254:11434', root),
    /not allowed/i,
  )

  // DNS rebinding to cloud metadata IP is blocked via assertResolvedRemoteHostSafe
  await assert.rejects(
    createOllamaGgufModel('candidate-model:candidate', validGguf, 'http://ollama.example.test:11434', root, {
      lookup: async () => [{ address: '169.254.169.254', family: 4 }],
    }),
    /disallowed host/i,
  )

  // Embedded credentials and non-root paths are blocked
  await assert.rejects(
    createOllamaGgufModel('candidate-model:candidate', validGguf, 'http://user:pass@127.0.0.1:11434', root),
    /embedded credentials/i,
  )
  await assert.rejects(
    createOllamaGgufModel('candidate-model:candidate', validGguf, 'http://127.0.0.1:11434/api', root),
    /non-root path/i,
  )

  // Locked AES-256 profile fails closed
  const username = 'ollama-locked-user'
  systemPaths.usersDb = path.join(root, 'users.json')
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'u1',
      username,
      role: 'owner',
      metadata: { profileStorage: { path: root, type: 'encrypted', encryption: { type: 'aes256' } } },
    }],
  }))
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  initializeEncryption(root, 'test-password')
  lockProfile(root)
  await assert.rejects(
    createOllamaGgufModel('candidate-model:candidate', validGguf, 'http://127.0.0.1:11434', root, { username }),
    /locked/i,
  )

  // Pre-aborted signal fails before invoking ollama
  const aborted = new AbortController()
  aborted.abort(new Error('caller cancelled import'))
  await assert.rejects(
    createOllamaGgufModel('candidate-model:candidate', validGguf, 'http://127.0.0.1:11434', root, { signal: aborted.signal }),
    /caller cancelled import/,
  )

  // Mid-flight AbortSignal cancels the spawned ollama process cleanly
  const fakeBin = path.join(root, 'bin')
  fs.mkdirSync(fakeBin, { recursive: true })
  const startedMarker = path.join(root, 'started')
  fs.writeFileSync(
    path.join(fakeBin, 'ollama'),
    `#!/bin/sh\necho "$OLLAMA_HOST" > ${JSON.stringify(startedMarker)}\nsleep 10\n`,
    { mode: 0o755 },
  )
  process.env.PATH = `${fakeBin}:${previousPath}`
  const midflight = new AbortController()
  const promise = createOllamaGgufModel('candidate-model:candidate', validGguf, 'http://127.0.0.1:11434', root, {
    signal: midflight.signal,
  })
  const deadline = Date.now() + 2000
  while (!fs.existsSync(startedMarker) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(fs.existsSync(startedMarker), true)
  midflight.abort(new Error('mid-flight abort'))
  await assert.rejects(promise, /mid-flight abort/)
})
