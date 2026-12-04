import assert from 'node:assert/strict';
import test from 'node:test';
import { readServerEvents } from './sse.js';

const text = ': heartbeat\r\nevent: phase\r\ndata: {"text":"猫"}\r\n\r\nevent: result\ndata: first\ndata: second\n\ndata: last\n\n';
const bytes = new TextEncoder().encode(text);
const expected = [{ event: 'phase', data: '{"text":"猫"}' },
  { event: 'result', data: 'first\nsecond' }, { event: 'message', data: 'last' }];

test('SSE framing survives every byte split, CRLF and multiple data lines', async () => {
  for (let split = 1; split < bytes.length; split++) {
    const response = new Response(new ReadableStream({ start(controller) {
      controller.enqueue(bytes.slice(0, split)); controller.enqueue(bytes.slice(split)); controller.close();
    } }));
    const received = [];
    for await (const event of readServerEvents(response)) received.push(event);
    assert.deepEqual(received, expected, `split ${split}`);
    assert.equal(response.body!.locked, false);
  }
});

test('abort releases a pending read and its lock', async () => {
  let cancelled = 0;
  const response = new Response(new ReadableStream({ cancel() { cancelled++; } }));
  const abort = new AbortController();
  const iterator = readServerEvents(response, abort.signal);
  const waiting = iterator.next();
  abort.abort();
  await assert.rejects(waiting, /abort/i);
  assert.equal(cancelled, 1);
  assert.equal(response.body!.locked, false);
});

test('already-aborted reads and early consumer exits release transport ownership', async () => {
  for (const preAborted of [true, false]) {
    let cancelled = 0;
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: invalid-json\n\n')); },
      cancel() { cancelled++; },
    }));
    const abort = new AbortController();
    if (preAborted) abort.abort();
    await assert.rejects(async () => {
      for await (const event of readServerEvents(response, abort.signal)) JSON.parse(event.data);
    });
    assert.equal(cancelled, 1);
    assert.equal(response.body!.locked, false);
  }
});

test('EOF flushes TextDecoder buffered trailing data and releases the reader lock', async () => {
  const OriginalTextDecoder = globalThis.TextDecoder;
  let flushCalls = 0;
  class FlushingTextDecoder extends OriginalTextDecoder {
    override decode(input?: BufferSource, options?: TextDecodeOptions): string {
      if (!options?.stream) {
        flushCalls++;
        return 'data: flushed-tail\n\n';
      }
      return super.decode(input, options);
    }
  }
  globalThis.TextDecoder = FlushingTextDecoder as unknown as typeof TextDecoder;
  try {
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: first\n\n'));
        controller.close();
      },
    }));
    const received = [];
    for await (const event of readServerEvents(response)) received.push(event);
    assert.equal(flushCalls, 1);
    assert.deepEqual(received, [
      { event: 'message', data: 'first' },
      { event: 'message', data: 'flushed-tail' },
    ]);
    assert.equal(response.body!.locked, false);
  } finally {
    globalThis.TextDecoder = OriginalTextDecoder;
  }
});

test('reader.cancel failures in finally never mask an already-thrown abort or read error', async () => {
  // 1. Abort error must not be masked by a rejecting cancel().
  const abortStream = new Response(new ReadableStream({
    cancel() { return Promise.reject(new Error('cancel explosion')); },
  }));
  const abort = new AbortController();
  const abortIter = readServerEvents(abortStream, abort.signal);
  const pendingAbort = abortIter.next();
  abort.abort(new Error('explicit abort reason'));
  await assert.rejects(pendingAbort, /explicit abort reason/);
  assert.equal(abortStream.body!.locked, false);

  // 2. Transport read error must not be masked by a rejecting cancel().
  const readErrorStream = new Response(new ReadableStream({
    pull(controller) { controller.error(new Error('transport read failure')); },
    cancel() { return Promise.reject(new Error('secondary cancel failure')); },
  }));
  await assert.rejects(async () => {
    for await (const _event of readServerEvents(readErrorStream)) {
      // no-op
    }
  }, /transport read failure/);
  assert.equal(readErrorStream.body!.locked, false);
});
