import assert from 'node:assert/strict'
import fs from 'node:fs'
import { Readable } from 'node:stream'
import vm from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

const compiled = ts.transpileModule(fs.readFileSync(new URL('./astro.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function adapterFromResult(handleHttpRequest: (params: { signal: AbortSignal }) => Promise<Record<string, any>>) {
  const exports: Record<string, any> = {}
  vm.runInNewContext(compiled, {
    exports, Buffer, Uint8Array, AbortController, AbortSignal, ReadableStream, TextEncoder, Response, console,
    require: (name: string) => {
      assert.equal(name, './http.js')
      return { handleHttpRequest }
    },
  })
  return exports.astroHandler
}

function adapter(stream: (signal: AbortSignal) => AsyncIterable<string>) {
  return adapterFromResult(async ({ signal }) => ({
    status: 200, isStreaming: true, stream: stream(signal), cookies: [], headers: { 'Content-Type': 'text/event-stream' },
  }))
}
function context(url = 'http://localhost/api/terminal/events') {
  return { request: new Request(url), url: new URL(url), params: {} }
}

test('HTTP body cancellation aborts and releases a quiet upstream stream', async () => {
  let released = false
  let aborted = false
  const handle = adapter(async function* (signal) {
    try {
      yield 'data: ready\n\n'
      await new Promise<void>(resolve => signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true }))
    } finally { released = true }
  })
  const response: Response = await handle(context())
  const reader = response.body!.getReader()
  await reader.read()
  await new Promise(resolve => setImmediate(resolve))
  await reader.cancel()
  assert.equal(aborted, true)
  assert.equal(released, true)
})

test('a slow browser applies backpressure instead of draining all terminal output', async () => {
  let reads = 0
  const handle = adapter(async function* () { for (let i = 0; i < 1000; i++) { reads++; yield `data: ${i}\n\n` } })
  const response: Response = await handle(context())
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads, 1, 'only the bounded stream queue should fill before a consumer reads')
  await response.body!.cancel()
})

test('binaryStream streams Node Readable chunks and forwards status, headers, and cookies', async () => {
  const payload = Buffer.from('0123456789abcdef-apk-stream-fixture')
  const nodeStream = Readable.from([payload.subarray(0, 10), payload.subarray(10)])
  const handle = adapterFromResult(async () => ({
    status: 200,
    body: '',
    isBinary: true,
    isStreaming: true,
    binaryStream: nodeStream,
    headers: {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Length': String(payload.length),
    },
    cookies: ['mh_test=1; Path=/'],
  }))

  const response: Response = await handle(context('http://localhost/api/mobile/download'))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/vnd.android.package-archive')
  assert.equal(response.headers.get('content-length'), String(payload.length))
  assert.equal(response.headers.get('set-cookie'), 'mh_test=1; Path=/')

  const received = Buffer.from(await response.arrayBuffer())
  assert.deepEqual(received, payload)
})

test('binaryStream cancellation destroys the underlying Node Readable immediately', async () => {
  let destroyed = false
  let pushed = 0
  const nodeStream = new Readable({
    read() {
      pushed += 1
      if (pushed === 1) {
        this.push(Buffer.from('chunk-1'))
      }
    },
    destroy(err, cb) {
      destroyed = true
      cb(err)
    },
  })

  const handle = adapterFromResult(async () => ({
    status: 200,
    body: '',
    isBinary: true,
    isStreaming: true,
    binaryStream: nodeStream,
    headers: { 'Content-Type': 'application/octet-stream' },
    cookies: [],
  }))

  const response: Response = await handle(context('http://localhost/api/mobile/download'))
  const reader = response.body!.getReader()
  const first = await reader.read()
  assert.equal(first.done, false)
  assert.equal(Buffer.from(first.value!).toString('utf8'), 'chunk-1')

  await reader.cancel()
  assert.equal(destroyed, true, 'underlying Node stream must be destroyed on client cancel')
})

test('non-streaming Buffer response slices respect byteOffset without extra bytes', async () => {
  const backing = Buffer.from('PREFIX-exact-slice-SUFFIX')
  const slice = backing.subarray(7, 18) // 'exact-slice'
  assert.ok(slice.byteOffset > 0)

  const handle = adapterFromResult(async () => ({
    status: 200,
    body: slice,
    isBinary: true,
    headers: { 'Content-Type': 'application/octet-stream' },
    cookies: [],
  }))

  const response: Response = await handle(context('http://localhost/api/binary'))
  const received = Buffer.from(await response.arrayBuffer())
  assert.equal(received.toString('utf8'), 'exact-slice')
})
