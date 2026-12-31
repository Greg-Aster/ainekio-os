import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { setAuditEnabled } from '../../system/audit.js'
import { systemPaths } from '../../storage/path-builder.js'
import { handleAppInfo } from './app-info.js'
import { handleGetMobileDownload } from './mobile-download.js'
import { handleGetMobileVersion } from './mobile-version.js'

const request = (query: Record<string, string> = {}, headers: Record<string, string> = {}) => ({
  method: 'GET',
  path: '/api/mobile/version',
  query,
  headers,
  user: { id: 'owner', username: 'owner', role: 'owner', isAuthenticated: true },
}) as any

async function collectBinaryStream(stream: NodeJS.ReadableStream | ReadableStream<Uint8Array> | undefined): Promise<Buffer> {
  assert.ok(stream, 'expected binaryStream')
  const chunks: Buffer[] = []
  for await (const chunk of stream as AsyncIterable<Buffer | Uint8Array>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

function writeRelease(directory: string, overrides: Record<string, unknown> = {}): Buffer {
  const version = typeof overrides.version === 'string' ? overrides.version : '1.2.3'
  const binary = Buffer.from('signed-apk-fixture')
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, `metahuman-${version}.apk`), binary)
  fs.writeFileSync(path.join(directory, 'version.json'), `${JSON.stringify({
    version,
    versionCode: 12,
    releaseDate: '2026-08-30',
    releaseNotes: 'Focused update fixture',
    minAndroidVersion: 24,
    fileSize: binary.length,
    ...overrides,
  }, null, 2)}\n`)
  return binary
}

test('mobile update handlers stream releases strictly and return explicit sanitized failures', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-mobile-release-'))
  const originalReleaseDirectory = systemPaths.mobileReleases
  systemPaths.mobileReleases = root
  setAuditEnabled(false)

  try {
    const missing = await handleGetMobileVersion(request({ versionCode: '11' }))
    assert.equal(missing.status, 404)
    assert.match(missing.error || '', /No mobile release/)

    fs.writeFileSync(path.join(root, 'version.json'), '{invalid')
    const malformed = await handleGetMobileVersion(request({ versionCode: '11' }))
    assert.equal(malformed.status, 500)
    assert.match(malformed.error || '', /metadata is unreadable/)
    assert.equal((malformed.error || '').includes(root), false, 'error must not leak host paths')

    const expectedBinary = writeRelease(root)
    const available = await handleGetMobileVersion(request({ current: '1.2.2', versionCode: '11' }))
    assert.equal(available.status, 200)
    assert.equal(available.data.updateAvailable, true)
    assert.equal(available.data.latest.version, '1.2.3')
    assert.equal(available.data.latest.fileSize, expectedBinary.length)
    assert.equal(available.data.latest.downloadUrl, '/api/mobile/download?version=1.2.3')
    assert.equal(available.headers?.['Access-Control-Allow-Origin'], '*')

    const download = await handleGetMobileDownload(request({ version: '1.2.3' }))
    assert.equal(download.status, 200)
    assert.equal(download.binary, undefined, 'APK download must stream instead of buffering in binary')
    assert.equal(download.headers?.['Content-Length'], String(expectedBinary.length))
    assert.deepEqual(await collectBinaryStream(download.binaryStream), expectedBinary)

    const invalidVersion = await handleGetMobileDownload(request({ version: '../../etc' }))
    assert.equal(invalidVersion.status, 400)

    const unavailableVersion = await handleGetMobileDownload(request({ version: '9.9.9' }))
    assert.equal(unavailableVersion.status, 404)

    writeRelease(root, { fileSize: expectedBinary.length + 1 })
    const sizeMismatch = await handleGetMobileVersion(request({ versionCode: '11' }))
    assert.equal(sizeMismatch.status, 500)
    assert.match(sizeMismatch.error || '', /size does not match/)
  } finally {
    systemPaths.mobileReleases = originalReleaseDirectory
    setAuditEnabled(true)
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('mobile version URL-encodes SemVer build metadata and download rejects symlinks without leaking paths', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-mobile-sec-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-mobile-outside-'))
  const originalReleaseDirectory = systemPaths.mobileReleases
  systemPaths.mobileReleases = root
  setAuditEnabled(false)

  try {
    // SemVer with '+' build metadata
    const plusVersion = '1.2.3+build.42'
    const expectedBinary = writeRelease(root, { version: plusVersion })
    const metaRes = await handleGetMobileVersion(request({ versionCode: '11' }))
    assert.equal(metaRes.status, 200)
    assert.equal(metaRes.data.latest.downloadUrl, '/api/mobile/download?version=1.2.3%2Bbuild.42')

    const parsedUrl = new URL(metaRes.data.latest.downloadUrl, 'http://localhost')
    const dlRes = await handleGetMobileDownload(request({ version: parsedUrl.searchParams.get('version')! }))
    assert.equal(dlRes.status, 200)
    assert.deepEqual(await collectBinaryStream(dlRes.binaryStream), expectedBinary)

    // Symlinked APK pointing outside must be rejected
    const secretFile = path.join(outside, 'secret.bin')
    fs.writeFileSync(secretFile, expectedBinary)
    const apkPath = path.join(root, `metahuman-${plusVersion}.apk`)
    fs.unlinkSync(apkPath)
    fs.symlinkSync(secretFile, apkPath)

    const symlinkApkVersion = await handleGetMobileVersion(request({ versionCode: '11' }))
    assert.equal(symlinkApkVersion.status, 500)
    assert.match(symlinkApkVersion.error || '', /regular file/)
    assert.equal((symlinkApkVersion.error || '').includes(outside), false)
    assert.equal((symlinkApkVersion.error || '').includes(root), false)

    const symlinkApkDownload = await handleGetMobileDownload(request({ version: plusVersion }))
    assert.equal(symlinkApkDownload.status, 500)
    assert.equal((symlinkApkDownload.error || '').includes(outside), false)

    // Symlinked version.json pointing outside must be rejected
    const externalMeta = path.join(outside, 'version.json')
    fs.writeFileSync(externalMeta, fs.readFileSync(path.join(root, 'version.json')))
    fs.unlinkSync(path.join(root, 'version.json'))
    fs.symlinkSync(externalMeta, path.join(root, 'version.json'))

    const symlinkMeta = await handleGetMobileVersion(request({ versionCode: '11' }))
    assert.equal(symlinkMeta.status, 500)
    assert.match(symlinkMeta.error || '', /regular file/)
    assert.equal((symlinkMeta.error || '').includes(outside), false)
    assert.equal((symlinkMeta.error || '').includes(root), false)
  } finally {
    systemPaths.mobileReleases = originalReleaseDirectory
    setAuditEnabled(true)
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('mobile download truncates oversized user-agent headers in audit logs to 256 characters', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-mobile-ua-'))
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-mobile-logs-'))
  const originalReleaseDirectory = systemPaths.mobileReleases
  const originalLogsDir = systemPaths.logs
  systemPaths.mobileReleases = root
  systemPaths.logs = logsDir
  setAuditEnabled(true)

  try {
    writeRelease(root)
    const longUa = 'A'.repeat(600)
    const dl = await handleGetMobileDownload(request({ version: '1.2.3' }, { 'user-agent': longUa }))
    assert.equal(dl.status, 200)
    await collectBinaryStream(dl.binaryStream)

    const auditDir = path.join(logsDir, 'audit')
    const auditFiles = fs.readdirSync(auditDir).filter(f => f.endsWith('.ndjson'))
    assert.ok(auditFiles.length > 0, 'expected audit log file')
    const lines = auditFiles
      .flatMap(file => fs.readFileSync(path.join(auditDir, file), 'utf8').trim().split('\n'))
      .filter(Boolean)
      .map(line => JSON.parse(line))
    const downloadEvent = lines.find(entry => entry.event === 'mobile_app_download')
    assert.ok(downloadEvent, 'expected mobile_app_download audit entry')
    assert.equal(downloadEvent.details.userAgent.length, 256)
  } finally {
    const { eventBus } = await import('../../infrastructure/event-bus/client.js')
    eventBus.disconnect()
    systemPaths.mobileReleases = originalReleaseDirectory
    systemPaths.logs = originalLogsDir
    setAuditEnabled(false)
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(logsDir, { recursive: true, force: true })
  }
})

test('mobile app information rejects missing build metadata instead of fabricating a version', async () => {
  const original = {
    mobile: process.env.METAHUMAN_MOBILE,
    version: process.env.APP_VERSION,
    versionCode: process.env.APP_VERSION_CODE,
    buildDate: process.env.APP_BUILD_DATE,
  }

  try {
    process.env.METAHUMAN_MOBILE = 'true'
    delete process.env.APP_VERSION
    delete process.env.APP_VERSION_CODE
    delete process.env.APP_BUILD_DATE
    const missing = await handleAppInfo(request())
    assert.equal(missing.status, 503)

    process.env.APP_VERSION = '1.2.3'
    process.env.APP_VERSION_CODE = '12'
    process.env.APP_BUILD_DATE = '2026-08-30T12:00:00Z'
    const valid = await handleAppInfo(request())
    assert.equal(valid.status, 200)
    assert.equal(valid.data.version, '1.2.3')
    assert.equal(valid.data.versionCode, 12)
    assert.equal(valid.data.packageName, 'com.metahuman.os')
  } finally {
    if (original.mobile === undefined) delete process.env.METAHUMAN_MOBILE
    else process.env.METAHUMAN_MOBILE = original.mobile
    if (original.version === undefined) delete process.env.APP_VERSION
    else process.env.APP_VERSION = original.version
    if (original.versionCode === undefined) delete process.env.APP_VERSION_CODE
    else process.env.APP_VERSION_CODE = original.versionCode
    if (original.buildDate === undefined) delete process.env.APP_BUILD_DATE
    else process.env.APP_BUILD_DATE = original.buildDate
  }
})
