import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';
import test, { mock } from 'node:test';
import type { BridgeConfig } from './core.js';

const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-bridge-lifecycle-'));
assert.equal(fs.realpathSync(isolatedRoot), isolatedRoot);
process.env.METAHUMAN_ROOT = isolatedRoot;
fs.mkdirSync(path.join(isolatedRoot, 'etc'), { recursive: true });
fs.writeFileSync(path.join(isolatedRoot, 'etc/services.json'), JSON.stringify({ services: {
  'environment-bridge': { adapterUrl: 'wss://fixture.invalid/environment' },
} }));
globalThis.fetch = async () => { throw new Error('Bridge lifecycle tests prohibit network'); };
mock.method(Socket.prototype, 'connect', function (this: Socket) {
  queueMicrotask(() => this.destroy(Object.assign(new Error('Test transport disabled'), { code: 'ECONNREFUSED' })));
  return this;
});
const publicCore = await import('@metahuman/core');
assert.equal(publicCore.ROOT, isolatedRoot);
publicCore.setAuditEnabled(false);
let scenario = '';
let sent = 0;
let behaviorSettingsResults: Record<string, any>[] = [];
let wireUpdates: Record<string, any>[] = [];
let wireCancellations: Record<string, any>[] = [];
let acknowledgements: Record<string, unknown>[] = [];
let audioResults: Record<string, any>[] = [];
let observationAcks: Record<string, any>[] = [];
let connectMessages: Record<string, any>[] = [];
let finishFixture = () => {};
let audioFinished = () => {};
let observationAcknowledged = () => {};
let fixtureSocket: FakeWebSocket;
let openedUrls: string[] = [];
class FakeWebSocket extends EventEmitter {
  static OPEN = 1;
  readyState = 1;
  constructor(_url: string, options: { maxPayload: number; followRedirects?: boolean }) {
    super();
    openedUrls.push(_url);
    assert.ok(
      options.maxPayload === 64 * 1024 || options.maxPayload === 16 * 1024 * 1024,
      `Expected finite bounded maxPayload (64 KiB watch or 16 MiB control), got ${options.maxPayload}`,
    );
    assert.equal(options.followRedirects, false, 'WebSocket must not follow redirects');
    fixtureSocket = this; queueMicrotask(() => _url.includes('unavailable.invalid') ? this.emit('error', new Error('unavailable')) : this.emit('open'));
  }
  terminate() { this.close(); }
  send(payload: string | Buffer, callback?: (error?: Error) => void) {
    if (Buffer.isBuffer(payload)) {
      sent++;
      callback?.(new Error('Fixture speech socket send failed'));
      return;
    }
    const message = JSON.parse(payload);
    if (message.type === 'bridge.watch') {
      queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'bridge.availability', version: 1, sessionId: 'robot-session', gatewayInstance: 'fixture',
        robotId: scenario === 'computer-speech' ? undefined : 'body-fixture', connected: scenario !== 'computer-speech' })));
    } else if (message.type === 'bridge.connect') {
      connectMessages.push(message);
      queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'bridge.ready', sessionId: 'robot-session',
        ...(scenario === 'computer-speech' ? { observation: { environmentId: 'ainekio', adapter: 'ainekio-gateway',
          sessionId: 'robot-session', timestamp: new Date().toISOString(), capabilities: { actions: ['speak'] },
          state: { adapterConnected: true, body: { authenticated: false, speakerReady: true, speechPlaybackTarget: 'computer' } } } } : {}),
        ...((scenario === 'perception' || scenario === 'audio' || scenario === 'audio-unauthenticated' || scenario.startsWith('update')) ? { observation: { environmentId: 'ainekio', adapter: 'ainekio-gateway',
          sessionId: 'robot-session', timestamp: new Date().toISOString(), capabilities: { actions: ['captureImage'], visual: true, ...(scenario === 'audio-unauthenticated' ? { expressionFeedback: true } : {}) },
          state: { activeMovementUpdates: { version: 1, available: true, gatewayInstance: 'gateway-fixture', robotId: 'body-fixture', epoch: 7, maxValidityMs: 1000 } } } } : {}) }), false));
    } else if (message.type === 'audio.utterance.result') {
      audioResults.push(message);
      audioFinished();
    } else if (message.type === 'environment.observation.ack') {
      observationAcks.push(message);
      observationAcknowledged();
    } else if (message.type === 'behavior.settings.result') {
      behaviorSettingsResults.push(message);
      if (behaviorSettingsResults.length === 4) queueMicrotask(finishFixture);
    } else if (message.type === 'environment.action.update') {
      wireUpdates.push(message);
      if (scenario === 'update-send') throw new Error('Fixture settings send failed');
      if (scenario === 'update-disconnect') { queueMicrotask(() => this.close()); return; }
      if (scenario === 'update-timeout') return;
      const receipt = {
        type: 'environment.action.update.result', version: 1, sessionId: message.sessionId, actionId: message.actionId, revision: message.revision,
        status: scenario === 'update-unknown' || scenario === 'update-late' ? 'outcome_unknown'
          : scenario === 'update-rejected' ? 'rejected' : 'acknowledged',
        timestamp: new Date().toISOString(), message: 'Fixture update result', sequence: 12,
      };
      if (scenario === 'update-wrong-session') receipt.sessionId = 'another-body-session';
      queueMicrotask(() => {
        this.emit('message', JSON.stringify(receipt), false);
        if (scenario === 'update-late') this.emit('message', JSON.stringify({ ...receipt, status: 'acknowledged' }), false);
        if (scenario === 'update-duplicate') this.emit('message', JSON.stringify(receipt), false);
      });
    } else if (message.type === 'environment.cancel') {
      wireCancellations.push(message);
      callback?.();
    } else if (message.type === 'environment.action') {
      sent++;
      if (scenario === 'send') throw new Error('Fixture action socket send failed');
      if (scenario === 'shutdown-continuous-walk' || scenario === 'protocol-error-post-acceptance') {
        queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'environment.feedback', feedback: {
          id: `accepted-${message.action.id}`, actionId: message.action.id, type: 'accepted',
          timestamp: '2026-11-28T10:00:00.000Z', message: 'Adapter saved acceptance',
        } }), false));
      } else if (scenario === 'protocol-error') {
        queueMicrotask(() => this.emit('message', JSON.stringify({
          type: 'environment.protocol_error',
          version: 1,
          actionId: message.action.id,
          message: 'action conflict: conflicting payload for action id',
        }), false));
      } else if (scenario.startsWith('receipt')) {
        queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'environment.feedback', feedback: {
          id: `accepted-${message.action.id}`, actionId: message.action.id, type: 'accepted',
          timestamp: '2026-09-07T20:20:00.000Z', message: 'Adapter saved acceptance',
        } }), false));
      } else queueMicrotask(() => this.close());
    } else if (message.type === 'environment.feedback.ack') {
      acknowledgements.push(message);
      if (
        scenario !== 'perception'
        && scenario !== 'shutdown-continuous-walk'
        && scenario !== 'protocol-error-post-acceptance'
      ) queueMicrotask(finishFixture);
    }
  }
  close() { if (this.readyState !== 3) { this.readyState = 3; this.emit('close'); } }
}
const socketMock = mock.module('ws', { defaultExport: FakeWebSocket });
const coreMock = mock.module('@metahuman/core', { namedExports: {
  ...publicCore,
  transcribeAudio: async () => 'Please wave for me.',
  claimRobotSpeech: () => scenario === 'prepare-missing' ? null
    : { id: 'fixture-speech', pcm: Buffer.alloc(640), durationMs: 20 },
} });
const { consumeActionStream, readConfig, runEnvironmentBridgeAgent } = await import('./core.js');

const config: BridgeConfig = {
  adapterUrl: 'ws://127.0.0.1:8790/environment',
  adapterToken: 'adapter-token',
  coreUrl: 'http://127.0.0.1:4321',
  serviceToken: 'service-token',
  graph: 'environment',
};

test('robotless Body Control reaches Core with computer speaker readiness and one ready bridge stream', async () => {
  const controller = new AbortController();
  const originalFetch = globalThis.fetch;
  const observations: any[] = [];
  const snapshots: any[][] = [];
  scenario = 'computer-speech';
  openedUrls = [];
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/observation') observations.push(JSON.parse(String(options?.body)));
    if (pathname === '/api/environment-bridge/telemetry') {
      const body = JSON.parse(String(options?.body));
      if (body.connections) snapshots.push(body.connections);
    }
    if (pathname === '/api/environment-bridge/stream') return new Response(new ReadableStream<Uint8Array>({ start(stream) {
      options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
      setImmediate(() => controller.abort());
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
    return Response.json({ success: true });
  };
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    await runEnvironmentBridgeAgent(controller.signal, config);
    assert.equal(observations.length, 1);
    assert.deepEqual(observations[0].state.body, { authenticated: false, speakerReady: true, speechPlaybackTarget: 'computer' });
    assert.ok(snapshots.some(states => states[0].adapterConnected && !states[0].connected && states[0].ready));
    assert.equal(openedUrls.length, 2, 'One watcher and one control stream use the selected host');
    assert.equal(snapshots.at(-1)![0].adapterConnected, false, 'Shutdown releases availability');
  } finally { controller.abort(); clearTimeout(timeout); globalThis.fetch = originalFetch; }
});

test('reconnect backlog preserves every observation while independent feedback is acknowledged', async () => {
  const keys = ['MH_ENVIRONMENT_ADAPTER_URL', 'MH_ENVIRONMENT_ADAPTER_TOKEN', 'MH_ENVIRONMENT_BRIDGE_TOKEN', 'MH_ENVIRONMENT_CORE_URL'];
  const previous = keys.map(key => process.env[key]);
  process.env.MH_ENVIRONMENT_ADAPTER_URL = 'wss://fixture.invalid/environment';
  process.env.MH_ENVIRONMENT_ADAPTER_TOKEN = 'fixture-adapter';
  process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'fixture-core';
  process.env.MH_ENVIRONMENT_CORE_URL = 'https://fixture.invalid';
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const delivered: string[] = [];
  const largeVisual = { dataUrl: `data:image/jpeg;base64,${'a'.repeat(600_000)}` };
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let receipt!: () => void;
  const acknowledged = new Promise<void>(resolve => { receipt = resolve; });
  let observationAcks = 0;
  scenario = 'replay';
  acknowledgements = [];
  finishFixture = receipt;
  observationAcknowledged = () => { if (++observationAcks === 256) controller.abort(); };
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') {
      return new Response(new ReadableStream<Uint8Array>({ start(stream) {
        options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
        setImmediate(() => {
          for (let index = 0; index < 256; index++) fixtureSocket.emit('message', JSON.stringify({
            type: 'environment.observation', observation: { id: `replay-${index}`, environmentId: 'ainekio',
              adapter: 'ainekio-gateway', sessionId: 'robot-session', timestamp: new Date().toISOString(), capabilities: { actions: [] },
              ...(index === 34 ? { visual: largeVisual } : {}) },
          }), false);
          fixtureSocket.emit('message', JSON.stringify({ type: 'environment.feedback', feedback: {
            id: 'new-receipt', actionId: 'new-action', type: 'completed', timestamp: new Date().toISOString(), message: 'Done',
          } }), false);
        });
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (pathname === '/api/environment-bridge/observation') {
      const body = JSON.parse(String(options?.body));
      delivered.push(body.id);
      if (body.id === 'replay-34') assert.deepEqual(body.visual, largeVisual, 'Large camera data reaches Core unchanged');
      if (delivered.length === 1) await held;
    } else if (pathname === '/api/environment-bridge/action-result') {
      return Response.json({ success: true, action: { id: 'new-action' } });
    } else assert.equal(pathname, '/api/environment-bridge/telemetry');
    return Response.json({ success: true });
  };
  const timeout = setTimeout(() => { release(); controller.abort(new Error('Replay test timed out')); receipt(); }, 5000);
  let run: Promise<void> | undefined;
  try {
    run = runEnvironmentBridgeAgent(controller.signal);
    await acknowledged;
    assert.equal(fixtureSocket.readyState, FakeWebSocket.OPEN);
    assert.equal(acknowledgements.length, 1);
    assert.equal(acknowledgements[0].feedbackId, 'new-receipt');
    assert.equal(delivered.length, 1, 'Receipt ACK does not wait for the held observation');
    release();
    await run;
    assert.deepEqual(delivered, Array.from({ length: 256 }, (_, index) => `replay-${index}`));
    assert.equal(observationAcks, 256);
  } finally {
    release(); controller.abort(); await run; clearTimeout(timeout);
    globalThis.fetch = originalFetch;
    keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
  }
});

test('speech reaches Core before its camera frame, and late frames remain separate observations', async () => {
  scenario = 'audio';
  const controller = new AbortController();
  const observations: Record<string, any>[] = [];
  const originalFetch = globalThis.fetch;
  let run: Promise<void> | undefined;
  const completed = new Promise<void>(resolve => { audioFinished = resolve; });
  const acknowledged = new Promise<void>(resolve => { observationAcknowledged = resolve; });
  const metadata = Buffer.from(JSON.stringify({ type: 'audio.utterance', version: 1,
    sessionId: 'robot-session', utteranceId: 'audio-fixture', robotId: 'body-fixture', epoch: 7,
    startedAt: '2026-10-08T12:00:00.000Z', endedAt: '2026-10-08T12:00:00.020Z',
    firstCounter: 1, lastCounter: 1, frameCount: 1, missingFrames: 0, durationMs: 20,
    wakeTriggered: true, truncated: false, format: 'wav', sampleRateHz: 16000, channels: 1, bitsPerSample: 16 }));
  const header = Buffer.alloc(12);
  header.write('AIKAUD01'); header.writeUInt32LE(metadata.length, 8);
  const wav = Buffer.alloc(684);
  wav.write('RIFF'); wav.writeUInt32LE(676, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(640, 40);
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') return new Response(new ReadableStream<Uint8Array>({ start(stream) {
      options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
      setImmediate(() => fixtureSocket.emit('message', Buffer.concat([header, metadata, wav]), true));
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
    if (pathname === '/api/environment-bridge/observation') observations.push(JSON.parse(String(options?.body)));
    return Response.json({ success: true });
  };
  const timeout = setTimeout(() => { controller.abort(); audioFinished(); observationAcknowledged(); }, 2000);
  try {
    run = runEnvironmentBridgeAgent(controller.signal, config);
    await completed;
    assert.equal(audioResults.at(-1)?.status, 'completed');
    assert.equal(controller.signal.aborted, false, 'Speech must not wait for the legacy five-second image deadline');
    const transcripts = observations.filter(observation => observation.text?.length);
    assert.equal(transcripts.length, 1, 'Completion acknowledges a transcript already delivered to Core');
    assert.equal(transcripts[0].text[0].text, 'Please wave for me.');
    assert.equal(transcripts[0].visual, undefined);
    assert.equal(transcripts[0].metadata.visualStatus, undefined, 'No image timeout should be fabricated');
    const frame = { ...transcripts[0], id: 'late-frame-observation', text: undefined,
      visual: { id: 'late-frame', timestamp: '2026-10-08T12:00:00.010Z',
        mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=' } };
    fixtureSocket.emit('message', JSON.stringify({ type: 'environment.observation', observation: frame }), false);
    await acknowledged;
    assert.equal(observations.filter(observation => observation.text?.length).length, 1);
    assert.deepEqual(observations.at(-1)?.visual, frame.visual, 'The late frame is delivered independently before its ACK');
  } finally {
    controller.abort(); clearTimeout(timeout); await run;
    globalThis.fetch = originalFetch;
  }
});

test('spoken utterance rejected by Core when no owner is signed in fails explicitly instead of reporting completed', async () => {
  scenario = 'audio-unauthenticated';
  audioResults = [];
  const controller = new AbortController();
  const displayStages: string[] = [];
  let displayFinished = () => {};
  const displayDone = new Promise<void>(resolve => { displayFinished = resolve; });
  const originalFetch = globalThis.fetch;
  let run: Promise<void> | undefined;
  const completed = new Promise<void>(resolve => { audioFinished = resolve; });
  const metadata = Buffer.from(JSON.stringify({ type: 'audio.utterance', version: 1,
    sessionId: 'robot-session', utteranceId: 'audio-unauth-fixture', robotId: 'body-fixture', epoch: 7,
    startedAt: '2026-10-08T12:01:00.000Z', endedAt: '2026-10-08T12:01:00.020Z',
    firstCounter: 1, lastCounter: 1, frameCount: 1, missingFrames: 0, durationMs: 20,
    wakeTriggered: true, truncated: false, format: 'wav', sampleRateHz: 16000, channels: 1, bitsPerSample: 16 }));
  const header = Buffer.alloc(12);
  header.write('AIKAUD01'); header.writeUInt32LE(metadata.length, 8);
  const wav = Buffer.alloc(684);
  wav.write('RIFF'); wav.writeUInt32LE(676, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(640, 40);
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') return new Response(new ReadableStream<Uint8Array>({ start(stream) {
      options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
      setImmediate(() => fixtureSocket.emit('message', Buffer.concat([header, metadata, wav]), true));
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
    if (pathname === '/api/environment-bridge/observation') {
      const payload = JSON.parse(String(options?.body));
      if (payload.text?.length) {
        return Response.json({ success: true, graphQueued: false, reason: 'no_active_authorized_user' });
      }
      return Response.json({ success: true, graphQueued: false, reason: 'state_only_observation' });
    }
    if (pathname === '/api/environment-bridge/telemetry') {
      const payload = JSON.parse(String(options?.body));
      if (payload.displayLifecycle?.stage) {
        displayStages.push(payload.displayLifecycle.stage);
        if (payload.displayLifecycle.stage === 'failed') displayFinished();
      }
    }
    return Response.json({ success: true });
  };
  const timeout = setTimeout(() => { controller.abort(); audioFinished(); displayFinished(); }, 2000);
  try {
    run = runEnvironmentBridgeAgent(controller.signal, config);
    await Promise.all([completed, displayDone]);
    assert.equal(audioResults.length, 1);
    assert.equal(audioResults[0].status, 'failed');
    assert.equal(audioResults[0].message, 'Sign in to MetaHuman as the owner to process spoken input');
    assert.deepEqual(displayStages, ['processing', 'failed']);
  } finally {
    controller.abort(); clearTimeout(timeout); await run;
    globalThis.fetch = originalFetch;
  }
});

test('camera read uses the existing stream independently of physical action dispatch', async () => {
  const originalFetch = globalThis.fetch;
  const read = { type: 'environment.visual.read', version: 1, requestId: 'read-one', sessionId: 'robot-session' };
  const reads: Record<string, unknown>[] = [];
  globalThis.fetch = (async () => new Response(`event: visual-reads\ndata: ${JSON.stringify({ reads: [read] })}\n\n`)) as typeof fetch;
  try {
    await assert.rejects(consumeActionStream(config, 'robot-session', async () => {
      throw new Error('A camera read must not dispatch a physical action');
    }, new AbortController().signal, undefined, request => reads.push(request)), /action stream ended unexpectedly/);
    assert.deepEqual(reads, [read]);
  } finally { globalThis.fetch = originalFetch; }
});

test('unexpected action stream completion fails the bridge connection', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    },
  )) as typeof fetch;

  try {
    await assert.rejects(
      consumeActionStream(
        config,
        'robot-session',
        async () => {},
        new AbortController().signal,
      ),
      /action stream ended unexpectedly/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('action admission crosses a held observation and unrelated face result without reordering its receipts', async () => {
  scenario = 'perception';
  acknowledgements = [];
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const posted: string[] = [];
  const observations: Record<string, any>[] = [];
  let releaseObservation!: () => void;
  let releaseFace!: () => void;
  let releaseAcceptance!: () => void;
  const observationHeld = new Promise<void>(resolve => { releaseObservation = resolve; });
  const faceHeld = new Promise<void>(resolve => { releaseFace = resolve; });
  const acceptanceHeld = new Promise<void>(resolve => { releaseAcceptance = resolve; });
  const emit = (message: Record<string, unknown>) => fixtureSocket.emit('message', JSON.stringify(message), false);
  const feedback = (id: string, actionId: string, type: string) => ({ type: 'environment.feedback', feedback: {
    id, actionId, type, timestamp: new Date().toISOString(), message: 'Simulated receipt',
  } });
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 2000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, 'Control receipt waited behind unrelated bridge processing');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') return new Response(new ReadableStream<Uint8Array>({ start(stream) {
      options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
      posted.push('ready');
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
    const body = JSON.parse(String(options?.body));
    if (pathname === '/api/environment-bridge/observation') {
      observations.push(body);
      if (body.id === 'held-camera') { posted.push(body.id); await observationHeld; }
      if (body.id?.startsWith('wave-observation')) posted.push(body.id);
    } else if (pathname === '/api/environment-bridge/action-result') {
      posted.push(body.id);
      if (body.id === 'face-completed') await faceHeld;
      if (body.id === 'wave-accepted') await acceptanceHeld;
      return Response.json({ success: true, action: { id: body.actionId }, admitted: body.actionId !== 'denied' });
    }
    return Response.json({ success: true });
  };
  const running = runEnvironmentBridgeAgent(controller.signal, config);
  try {
    await until(() => posted.includes('ready'));
    const observation = { environmentId: 'ainekio', adapter: 'ainekio-gateway', sessionId: 'robot-session',
      timestamp: new Date().toISOString(), capabilities: { actions: [] }, id: 'held-camera' };
    emit({ type: 'environment.observation', observation });
    await until(() => posted.includes('held-camera'));
    emit(feedback('face-completed', 'face', 'completed'));
    emit(feedback('wave-accepted', 'wave', 'accepted'));
    emit(feedback('wave-completed', 'wave', 'completed'));
    emit({ type: 'environment.observation', observation: { ...observation,
      id: 'wave-observation', metadata: { actionId: 'wave' } } });
    emit({ type: 'environment.observation', observation: { ...observation,
      id: 'wave-observation-second', metadata: { actionId: 'wave' } } });
    emit(feedback('denied-accepted', 'denied', 'accepted'));
    await until(() => posted.includes('wave-accepted') && posted.includes('face-completed'));
    assert.equal(posted.includes('wave-completed'), false, 'A terminal receipt cannot overtake its own acceptance');
    assert.equal(acknowledgements.some(value => value.feedbackId === 'wave-accepted'), false,
      'Admission cannot be acknowledged before Core commits it');
    await until(() => acknowledgements.some(value => value.feedbackId === 'denied-accepted'));
    assert.equal(acknowledgements.find(value => value.feedbackId === 'denied-accepted')!.admitted, false);
    releaseObservation();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(posted.includes('wave-observation'), false, 'An action observation waits for its own receipts');
    releaseAcceptance();
    await until(() => acknowledgements.some(value => value.feedbackId === 'wave-completed'));
    assert.deepEqual(acknowledgements.filter(value => value.actionId === 'wave').map(value => value.feedbackId),
      ['wave-accepted', 'wave-completed']);
    assert.equal(acknowledgements.find(value => value.feedbackId === 'wave-accepted')!.admitted, true);
    assert.equal(acknowledgements.some(value => value.feedbackId === 'face-completed'), false);
    await until(() => posted.includes('wave-observation-second'));
    assert.deepEqual(observations.filter(value => value.id).map(value => value.id),
      ['held-camera', 'wave-observation', 'wave-observation-second'], 'Observations retain their receive order');
    assert.deepEqual(observations.find(value => value.id === 'wave-observation')!.feedback.map((item: any) => item.id),
      ['wave-completed'], 'Delayed observation retains the feedback associated when it arrived');
    assert.equal(observations.find(value => value.id === 'wave-observation-second')!.feedback, undefined,
      'A receipt is attached once, even when several observations arrive before it finishes');
  } finally {
    releaseObservation(); releaseFace(); releaseAcceptance(); controller.abort(); await running;
    globalThis.fetch = originalFetch;
  }
});

test('disconnects and Core failures abort independent receipt delivery without ACK, and reconnect can replay it', async () => {
  scenario = 'perception';
  const originalFetch = globalThis.fetch;
  const receipt = { id: 'replayed-acceptance', actionId: 'wave', type: 'accepted',
    timestamp: '2026-10-08T12:00:00.000Z', message: 'Simulated saved receipt' };
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 2000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, 'Bridge fixture did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  try {
    for (const outcome of ['disconnect', 'failure', 'replay']) {
      acknowledgements = [];
      const controller = new AbortController();
      const signals: AbortSignal[] = [];
      const received: unknown[] = [];
      let streamReady = false;
      let failReceipt!: () => void;
      globalThis.fetch = async (url, options) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === '/api/environment-bridge/stream') return new Response(new ReadableStream<Uint8Array>({ start(stream) {
          options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
          streamReady = true;
        } }), { headers: { 'Content-Type': 'text/event-stream' } });
        const body = JSON.parse(String(options?.body));
        if (pathname === '/api/environment-bridge/action-result') received.push(body);
        if (outcome !== 'replay' && (body.id === 'held-camera' || pathname === '/api/environment-bridge/action-result')) {
          const signal = options?.signal;
          assert.ok(signal, 'Concurrent deliveries must follow the connection lifetime');
          signals.push(signal);
          return new Promise<Response>((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            if (pathname === '/api/environment-bridge/action-result') {
              failReceipt = () => resolve(new Response('Fixture Core failure', { status: 503 }));
            }
          });
        }
        return Response.json({ success: true, action: { id: receipt.actionId }, admitted: true });
      };
      const running = runEnvironmentBridgeAgent(controller.signal, config);
      try {
        await until(() => streamReady);
        if (outcome !== 'replay') {
          fixtureSocket.emit('message', JSON.stringify({ type: 'environment.observation', observation: {
            environmentId: 'ainekio', adapter: 'ainekio-gateway', sessionId: 'robot-session',
            timestamp: receipt.timestamp, capabilities: { actions: [] }, id: 'held-camera',
          } }), false);
        }
        fixtureSocket.emit('message', JSON.stringify({ type: 'environment.feedback', feedback: receipt }), false);
        await until(() => received.length === 1);
        assert.deepEqual(received, [receipt], 'Replay preserves the original immutable receipt');
        if (outcome === 'replay') {
          await until(() => acknowledgements.length === 1);
          assert.equal(acknowledgements[0].admitted, true);
          assert.equal(acknowledgements[0].feedbackId, receipt.id);
        } else {
          assert.equal(signals.length, 2, 'The observation and control receipt are both in flight');
          if (outcome === 'disconnect') fixtureSocket.close();
          else failReceipt();
          await until(() => signals.every(signal => signal.aborted) && fixtureSocket.readyState === 3);
          assert.deepEqual(acknowledgements, [], 'Failed or interrupted admission cannot authorize movement');
        }
      } finally {
        controller.abort(); await running;
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the Bridge distinguishes ambiguous delivery from preparation that never sent an action', async () => {
  const envKeys = ['MH_ENVIRONMENT_ADAPTER_URL', 'MH_ENVIRONMENT_ADAPTER_TOKEN', 'MH_ENVIRONMENT_BRIDGE_TOKEN', 'MH_ENVIRONMENT_CORE_URL'];
  const previous = envKeys.map(key => process.env[key]);
  process.env.MH_ENVIRONMENT_ADAPTER_URL = 'wss://fixture.invalid/environment';
  process.env.MH_ENVIRONMENT_ADAPTER_TOKEN = 'fixture-adapter';
  process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'fixture-core';
  process.env.MH_ENVIRONMENT_CORE_URL = 'https://fixture.invalid';
  const originalFetch = globalThis.fetch;
  try {
    for (scenario of ['acceptance', 'send', 'speech-send', 'prepare-missing', 'prepare-encode',
      'receipt-allowed', 'receipt-denied', 'receipt-no-authority']) {
      const controller = new AbortController();
      finishFixture = () => controller.abort();
      const feedback: any[] = [];
      acknowledgements = [];
      sent = 0;
      const action = { id: `fixture-${scenario}`, sessionId: 'robot-session',
        type: scenario.startsWith('prepare') || scenario === 'speech-send' ? 'speak' : 'captureImage',
        speechArtifactId: 'fixture-speech', speechDurationMs: scenario === 'prepare-encode' ? -1 : 20 };
      globalThis.fetch = async (url, options) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === '/api/environment-bridge/stream') {
          return new Response(new ReadableStream<Uint8Array>({ start(stream) {
            stream.enqueue(new TextEncoder().encode(`event: actions\ndata: ${JSON.stringify({ actions: [action] })}\n\n`));
            options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
          } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        if (pathname === '/api/environment-bridge/action-result') {
          feedback.push(JSON.parse(String(options?.body)));
          if (scenario.startsWith('receipt')) return new Response(JSON.stringify({
            success: true, action: { id: action.id },
            ...(scenario === 'receipt-no-authority' ? {} : { admitted: scenario === 'receipt-allowed' }),
          }), { status: 200 });
          queueMicrotask(() => controller.abort());
        } else assert.equal(pathname, '/api/environment-bridge/telemetry');
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      };
      const timeout = setTimeout(() => controller.abort(new Error('Fixture did not finish')), 5_000);
      try { await runEnvironmentBridgeAgent(controller.signal); } finally { clearTimeout(timeout); }
      assert.equal(feedback.length, 1, scenario);
      if (scenario.startsWith('receipt')) {
        assert.equal(feedback[0].type, 'accepted');
        assert.equal(acknowledgements.length, 1);
        assert.equal(acknowledgements[0].admitted, scenario === 'receipt-allowed',
          'Historical receipt presence is not permission to start physical work');
        assert.equal(sent, 1);
        continue;
      }
      const preparing = scenario.startsWith('prepare');
      assert.equal(feedback[0].type, preparing ? 'failed' : 'outcome_unknown', scenario);
      assert.equal(feedback[0].actionId, action.id);
      assert.deepEqual(feedback[0].data, { producer: 'environment-bridge', delivery: {
        stage: preparing ? 'prepare' : scenario === 'acceptance' ? 'acceptance' : 'send',
        outcome: preparing ? 'not_sent' : 'unknown',
      } });
      assert.equal(sent, preparing ? 0 : 1, 'Preparation failure must precede transport send');
    }
  } finally {
    globalThis.fetch = originalFetch;
    envKeys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
  }
});

test('recognition and locomotion retain their newest evidence without blocking control receipts', async () => {
  const envKeys = ['MH_ENVIRONMENT_ADAPTER_URL', 'MH_ENVIRONMENT_ADAPTER_TOKEN', 'MH_ENVIRONMENT_BRIDGE_TOKEN', 'MH_ENVIRONMENT_CORE_URL'];
  const previous = envKeys.map(key => process.env[key]);
  process.env.MH_ENVIRONMENT_ADAPTER_URL = 'wss://fixture.invalid/environment';
  process.env.MH_ENVIRONMENT_ADAPTER_TOKEN = 'fixture-adapter';
  process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'fixture-core';
  process.env.MH_ENVIRONMENT_CORE_URL = 'https://fixture.invalid';
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const delivered: number[] = [];
  const measured: number[] = [];
  let releaseFirst: () => void = () => {};
  let firstStarted: () => void = () => {};
  const started = new Promise<void>(resolve => { firstStarted = resolve; });
  let controlReceived: () => void = () => {};
  const receipt = new Promise<void>(resolve => { controlReceived = resolve; });
  const recognition = (frameCounter: number) => {
    const now = Date.now();
    fixtureSocket.emit('message', JSON.stringify({ type: 'environment.telemetry', sessionId: 'robot-session',
      telemetry: { kind: 'vision.recognition', processing: { freshFps: 3, receivedFrames: 20 }, perception: { version: 1, timeBasis: 'gateway_receipt',
        robotId: 'robot', epoch: 1, gatewayInstance: 'fixture', frameCounter,
        observedAt: new Date(now).toISOString(), expiresAt: new Date(now + 1000).toISOString(),
        backend: 'fixture', model: 'fixture', summary: 'table', objects: [], uncertainties: [] } } }), false);
  };
  scenario = 'perception';
  acknowledgements = [];
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') {
      return new Response(new ReadableStream<Uint8Array>({ start(stream) {
        options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
        setImmediate(() => recognition(1));
      } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    const body = JSON.parse(String(options?.body));
    if (pathname === '/api/environment-bridge/telemetry' && body.perception) {
      assert.deepEqual(body.recognitionProcessing, { freshFps: 3, receivedFrames: 20 });
      delivered.push(body.perception.frameCounter);
      if (body.locomotionMeasurement) measured.push(body.locomotionMeasurement.yaw.degrees);
      if (delivered.length === 1) {
        firstStarted();
        await new Promise<void>((resolve, reject) => {
          releaseFirst = resolve;
          options?.signal?.addEventListener('abort', () => reject(new Error('Aborted fixture perception')), { once: true });
        });
      } else queueMicrotask(() => controller.abort());
    } else if (pathname === '/api/environment-bridge/action-result') {
      controlReceived();
      return new Response(JSON.stringify({ success: true, admitted: true }), { status: 200 });
    } else assert.ok(['/api/environment-bridge/telemetry', '/api/environment-bridge/observation'].includes(pathname));
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };
  const timeout = setTimeout(() => controller.abort(new Error('Recognition fixture timed out')), 5000);
  try {
    const run = runEnvironmentBridgeAgent(controller.signal);
    await started;
    recognition(2); recognition(3);
    for (const degrees of [12, 14]) fixtureSocket.emit('message', JSON.stringify({ type: 'environment.telemetry',
      sessionId: 'robot-session', telemetry: { kind: 'robot.status', robot_id: 'body-fixture', epoch: 7,
        locomotionMeasurement: { yaw: { available: true, source: 'body-imu', robotId: 'body-fixture',
          referenceId: 'boot-1', observedAt: new Date().toISOString(), degrees, uncertaintyDegrees: null } } } }), false);
    fixtureSocket.emit('message', JSON.stringify({ type: 'environment.feedback', feedback: {
      id: 'fixture-status', actionId: 'fixture-action', type: 'status',
      timestamp: new Date().toISOString(), message: 'Still active' } }), false);
    await receipt;
    assert.deepEqual(delivered, [1], 'control receipt must arrive while recognition delivery is blocked');
    releaseFirst();
    await run;
    assert.deepEqual(delivered, [1, 3], 'intermediate recognition must not accumulate');
    assert.deepEqual(measured, [14], 'Orientation and image evidence must survive the same coalesced delivery');
  } finally {
    controller.abort(); releaseFirst(); clearTimeout(timeout);
    globalThis.fetch = originalFetch;
    envKeys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
  }
});

test('ongoing updates preserve movement identity and lease while receipts finish only the settings job', async () => {
  const keys = ['MH_ENVIRONMENT_ADAPTER_URL', 'MH_ENVIRONMENT_ADAPTER_TOKEN', 'MH_ENVIRONMENT_BRIDGE_TOKEN', 'MH_ENVIRONMENT_CORE_URL'];
  const previous = keys.map(key => process.env[key]);
  const originalFetch = globalThis.fetch;
  process.env.MH_ENVIRONMENT_ADAPTER_URL = 'wss://fixture.invalid/environment';
  process.env.MH_ENVIRONMENT_ADAPTER_TOKEN = 'fixture-adapter';
  process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'fixture-core';
  process.env.MH_ENVIRONMENT_CORE_URL = 'https://fixture.invalid';
  try {
    for (scenario of ['update-acknowledged', 'update-unknown', 'update-send', 'update-rejected', 'update-disconnect',
      'update-timeout', 'update-wrong-session', 'update-late', 'update-duplicate']) {
      const controller = new AbortController();
      const results: any[] = [];
      wireUpdates = [];
      const action = { id: 'settings-job', type: 'move', sessionId: 'robot-session',
        bodyLease: { owner: 'execution-fixture', generation: 4 },
        movementUpdate: { actionId: 'running-walk', revision: 3, controls: { speed: 60, forward: 80, turn: -25 } } };
      globalThis.fetch = async (url, options) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === '/api/environment-bridge/stream') return new Response(new ReadableStream<Uint8Array>({ start(stream) {
          stream.enqueue(new TextEncoder().encode(`event: actions\ndata: ${JSON.stringify({ actions: [action] })}\n\n`));
          options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
        } }), { headers: { 'Content-Type': 'text/event-stream' } });
        if (pathname === '/api/environment-bridge/action-result') {
          results.push(JSON.parse(String(options?.body)));
          if (scenario !== 'update-late' || results.length === 2) queueMicrotask(() => controller.abort());
        }
        return Response.json({ success: true });
      };
      const timeout = setTimeout(() => controller.abort(new Error('Update fixture timed out')), 10000);
      try { await runEnvironmentBridgeAgent(controller.signal); } finally { clearTimeout(timeout); }
      assert.equal(wireUpdates.length, 1);
      assert.deepEqual(wireUpdates[0], { type: 'environment.action.update', version: 1, sessionId: 'robot-session',
        gatewayInstance: 'gateway-fixture', robotId: 'body-fixture', epoch: 7, actionId: 'running-walk',
        bodyLease: action.bodyLease, revision: 3, validForMs: 1000, controls: action.movementUpdate.controls });
      assert.equal(results.length, scenario === 'update-late' ? 2 : 1);
      assert.equal(results[0].actionId, 'settings-job', 'The original gait cannot complete from a settings receipt');
      assert.equal(results[0].type, ['update-acknowledged', 'update-duplicate'].includes(scenario) ? 'completed'
        : scenario === 'update-rejected' ? 'rejected' : 'outcome_unknown');
      if (scenario === 'update-late') assert.equal(results[1].type, 'completed', 'Late correlated acknowledgement must reconcile the uncertain update');
    }
  } finally {
    globalThis.fetch = originalFetch;
    keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
  }
});

test('Robot control requests use the authenticated Core API and preserve correlation', async () => {
  const kind = 'behavior.settings';
  const field = 'enabled';
  const values = [undefined, false, true, 'invalid'];
  scenario = 'behavior-settings';
  behaviorSettingsResults = [];
  const keys = ['MH_ENVIRONMENT_ADAPTER_URL', 'MH_ENVIRONMENT_ADAPTER_TOKEN', 'MH_ENVIRONMENT_BRIDGE_TOKEN', 'MH_ENVIRONMENT_CORE_URL'];
  const previous = keys.map(key => process.env[key]);
  const originalFetch = globalThis.fetch;
  process.env.MH_ENVIRONMENT_ADAPTER_URL = 'wss://fixture.invalid/environment';
  process.env.MH_ENVIRONMENT_ADAPTER_TOKEN = 'fixture-adapter';
  process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'fixture-core';
  process.env.MH_ENVIRONMENT_CORE_URL = 'https://fixture.invalid';
  const controller = new AbortController();
  finishFixture = () => controller.abort();
  const forwarded: any[] = [];
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') return new Response(new ReadableStream<Uint8Array>({ start(stream) {
      options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
      queueMicrotask(() => {
        for (const [index, target] of values.entries()) {
          fixtureSocket.emit('message', JSON.stringify({ type: kind, requestId: `settings-${index}`, [field]: target }), false);
        }
      });
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
    if (pathname === '/api/environment-bridge/behavior-settings') {
      assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer fixture-core');
      const body = JSON.parse(String(options?.body));
      forwarded.push(body);
      if (body[field] === 'invalid') return Response.json({ error: 'Invalid destination' }, { status: 400 });
      return Response.json({ [field]: body[field] ?? false, username: 'fixture-owner', provider: 'kokoro' });
    }
    return Response.json({ success: true });
  };
  const timeout = setTimeout(() => controller.abort(new Error('Behavior settings test timed out')), 5000);
  try {
    await runEnvironmentBridgeAgent(controller.signal);
    assert.deepEqual(forwarded, values.map(value => value === undefined ? {} : { [field]: value }));
    assert.deepEqual(behaviorSettingsResults.map(result => result.requestId), ['settings-0', 'settings-1', 'settings-2', 'settings-3']);
    assert.deepEqual(behaviorSettingsResults.slice(0, 3).map(result => result[field]), [false, false, true]);
    assert.match(behaviorSettingsResults[3].error, /Invalid destination/);
  } finally {
    controller.abort(); clearTimeout(timeout); globalThis.fetch = originalFetch;
    keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
  }
});

test('behavior.settings resolves promptly while slow inbound observations and audio transcriptions are blocked in flight', async () => {
  scenario = 'audio';
  behaviorSettingsResults = [];
  finishFixture = () => {};
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const deliveredObservations: string[] = [];
  let releaseObservation!: () => void;
  let observationReleased = false;
  const heldObservation = new Promise<void>(resolve => {
    releaseObservation = () => {
      observationReleased = true;
      resolve();
    };
  });
  let observationInFlight = false;
  let audioTranscriptInFlight = false;

  const metadata = Buffer.from(JSON.stringify({
    type: 'audio.utterance', version: 1,
    sessionId: 'robot-session', utteranceId: 'slow-audio-fixture', robotId: 'body-fixture', epoch: 7,
    startedAt: '2026-10-08T12:00:00.000Z', endedAt: '2026-10-08T12:00:00.020Z',
    firstCounter: 1, lastCounter: 1, frameCount: 1, missingFrames: 0, durationMs: 20,
    wakeTriggered: true, truncated: false, format: 'wav', sampleRateHz: 16000, channels: 1, bitsPerSample: 16,
  }));
  const header = Buffer.alloc(12);
  header.write('AIKAUD01'); header.writeUInt32LE(metadata.length, 8);
  const wav = Buffer.alloc(684);
  wav.write('RIFF'); wav.writeUInt32LE(676, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(640, 40);

  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 2000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, 'behavior.settings waited behind blocked inbound observation or audio');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };

  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') {
      return new Response(new ReadableStream<Uint8Array>({
        start(stream) {
          options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
          setImmediate(() => {
            fixtureSocket.emit('message', JSON.stringify({
              type: 'environment.observation',
              observation: {
                id: 'slow-obs-1', environmentId: 'ainekio', adapter: 'ainekio-gateway',
                sessionId: 'robot-session', timestamp: new Date().toISOString(), capabilities: { actions: [] },
              },
            }), false);
            fixtureSocket.emit('message', JSON.stringify({
              type: 'environment.observation',
              observation: {
                id: 'slow-obs-2', environmentId: 'ainekio', adapter: 'ainekio-gateway',
                sessionId: 'robot-session', timestamp: new Date().toISOString(), capabilities: { actions: [] },
              },
            }), false);
            fixtureSocket.emit('message', Buffer.concat([header, metadata, wav]), true);
          });
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (pathname === '/api/environment-bridge/observation') {
      const body = JSON.parse(String(options?.body));
      if (body.id === 'slow-obs-1') {
        observationInFlight = true;
        await heldObservation;
      }
      if (body.text?.length) {
        audioTranscriptInFlight = true;
        await heldObservation;
      }
      if (body.id) deliveredObservations.push(body.id);
      return Response.json({ success: true });
    }
    if (pathname === '/api/environment-bridge/behavior-settings') {
      const body = JSON.parse(String(options?.body));
      return Response.json({ enabled: body.enabled ?? false, username: 'fixture-owner' });
    }
    return Response.json({ success: true });
  };

  const running = runEnvironmentBridgeAgent(controller.signal, config);
  try {
    await until(() => observationInFlight && audioTranscriptInFlight);
    fixtureSocket.emit('message', JSON.stringify({
      type: 'behavior.settings',
      requestId: 'urgent-settings-1',
      enabled: false,
    }), false);

    await until(() => behaviorSettingsResults.length === 1);
    assert.equal(observationReleased, false, 'behavior.settings must complete while slow observation and audio remain blocked');
    assert.equal(deliveredObservations.length, 0, 'Queued inbound observations are still blocked when behavior.settings completes');
    assert.equal(behaviorSettingsResults[0].requestId, 'urgent-settings-1');
    assert.equal(behaviorSettingsResults[0].enabled, false);

    releaseObservation();
    await until(() => deliveredObservations.includes('slow-obs-2'));
  } finally {
    releaseObservation();
    controller.abort();
    await running;
    globalThis.fetch = originalFetch;
  }
});

test('local selection ignores saved remote settings and publishes only the selected endpoint', async () => {
  const controller = new AbortController();
  const originalFetch = globalThis.fetch;
  const snapshots: { endpoint: string }[][] = [];
  openedUrls = [];
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/telemetry') {
      const body = JSON.parse(String(options?.body));
      if (body.connections) snapshots.push(body.connections);
    }
    if (pathname === '/api/environment-bridge/stream') {
      queueMicrotask(() => controller.abort());
      return new Response('');
    }
    return Response.json({ success: true });
  };
  try {
    await runEnvironmentBridgeAgent(controller.signal, {
      ...config, mdnsDiscovery: false, additionalEndpoints: [],
    });
    assert.ok(snapshots.length > 0);
    for (const snapshot of snapshots) assert.deepEqual(snapshot.map(item => item.endpoint), [config.adapterUrl]);
    assert.deepEqual([...new Set(openedUrls)], [config.adapterUrl]);
  } finally { controller.abort(); globalThis.fetch = originalFetch; }
});

test('configured secondary endpoint reconnects across socket drops and stops cleanly on explicit shutdown', async () => {
  const oldFetch = globalThis.fetch;
  const controller = new AbortController();
  let connections = 0;
  let failure: unknown;
  scenario = 'remote-reconnect';
  globalThis.fetch = async (url, options) => {
    if (new URL(String(url)).pathname !== '/api/environment-bridge/stream') return Response.json({ success: true });
    return new Response(new ReadableStream<Uint8Array>({ start(stream) {
      options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
      void (async () => {
        const attempt = ++connections;
        assert.equal(controller.signal.aborted, false);
        if (attempt < 3) {
          fixtureSocket.close();
        } else {
          controller.abort();
        }
      })().catch(error => { failure = error; controller.abort(); });
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const timeout = setTimeout(() => controller.abort(new Error('Secondary endpoint reconnect test timed out')), 10000);
  try {
    openedUrls = [];
    await runEnvironmentBridgeAgent(controller.signal, {
      ...config,
      mdnsDiscovery: false,
      adapterUrl: config.adapterUrl,
      additionalEndpoints: [],
    });
    if (failure) throw failure;
    assert.equal(connections, 3);
    assert.deepEqual([...new Set(openedUrls)], [config.adapterUrl]);
  } finally {
    controller.abort();
    clearTimeout(timeout);
    globalThis.fetch = oldFetch;
  }
});

test('graceful Environment Bridge shutdown sends environment.cancel for active continuous moves and skips completed or finite actions', async () => {
  scenario = 'shutdown-continuous-walk';
  wireCancellations = [];
  acknowledgements = [];
  sent = 0;
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const activeWalk = {
    id: 'continuous-walk-active',
    type: 'move',
    direction: 'forward',
    continuous: true,
    durationMs: 0,
    sessionId: 'robot-session',
    bodyLease: { bodyId: 'robot-session', executionId: 'exec-walk-1', generation: 3 },
    locomotionGoal: { kind: 'distance', direction: 'forward', metres: 2 },
  };
  const completedWalk = {
    id: 'continuous-walk-done',
    type: 'move',
    direction: 'left',
    continuous: true,
    durationMs: 0,
    sessionId: 'robot-session',
    bodyLease: { bodyId: 'robot-session', executionId: 'exec-walk-0', generation: 2 },
    locomotionGoal: { kind: 'relativeTurn', degrees: 45 },
  };
  const finiteCapture = {
    id: 'finite-photo-1',
    type: 'captureImage',
    sessionId: 'robot-session',
    bodyLease: { bodyId: 'robot-session', executionId: 'exec-photo-1', generation: 3 },
  };
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') {
      return new Response(new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(new TextEncoder().encode(
            `event: actions\ndata: ${JSON.stringify({ actions: [completedWalk, finiteCapture, activeWalk] })}\n\n`,
          ));
          options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
        },
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (pathname === '/api/environment-bridge/action-result') {
      const body = JSON.parse(String(options?.body));
      return Response.json({ success: true, action: { id: body.actionId }, admitted: true });
    }
    return Response.json({ success: true });
  };
  const until = async (predicate: () => boolean) => {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, 'Shutdown continuous walk test timed out');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  const running = runEnvironmentBridgeAgent(controller.signal, config);
  try {
    await until(() => acknowledgements.length >= 3);
    // Mark the first continuous walk as completed before shutdown so only the still-active one is cancelled.
    fixtureSocket.emit('message', JSON.stringify({
      type: 'environment.feedback',
      feedback: {
        id: 'completed-continuous-walk-done',
        actionId: completedWalk.id,
        type: 'completed',
        timestamp: '2026-11-28T10:00:01.000Z',
        message: 'Done',
      },
    }), false);
    await until(() => acknowledgements.some(ack => ack.feedbackId === 'completed-continuous-walk-done'));

    controller.abort();
    await running;

    assert.equal(wireCancellations.length, 1, 'Only active continuous move must be cancelled on shutdown');
    assert.equal(wireCancellations[0].type, 'environment.cancel');
    assert.equal(wireCancellations[0].version, 1);
    assert.equal(wireCancellations[0].sessionId, 'robot-session');
    assert.equal(wireCancellations[0].actionId, activeWalk.id);
    assert.deepEqual(wireCancellations[0].bodyLease, activeWalk.bodyLease);
    assert.equal(wireCancellations[0].reason, 'MetaHuman Environment Bridge shutting down');
  } finally {
    controller.abort();
    await running;
    globalThis.fetch = originalFetch;
  }
});

test.after(() => { socketMock.restore(); coreMock.restore(); fs.rmSync(isolatedRoot, { recursive: true, force: true }); });

test('readConfig enforces TLS on public endpoints while allowing private/WireGuard/mDNS ws:// endpoints (H7)', () => {
  const servicesPath = path.join(isolatedRoot, 'etc/services.json');
  const overridesPath = path.join(isolatedRoot, 'etc/environment-bridge.json');
  const savedServices = fs.readFileSync(servicesPath, 'utf8');
  const envKeys = ['MH_ENVIRONMENT_ADAPTER_TOKEN', 'MH_ENVIRONMENT_BRIDGE_TOKEN', 'MH_ENVIRONMENT_CORE_URL'];
  const savedEnv = envKeys.map(k => process.env[k]);
  process.env.MH_ENVIRONMENT_ADAPTER_TOKEN = 'adapter-secret';
  process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'bridge-secret';
  try {
    fs.writeFileSync(servicesPath, JSON.stringify({ services: { 'environment-bridge': { adapterUrl: 'ws://remote.example:8790/environment' } } }));
    process.env.MH_ENVIRONMENT_CORE_URL = 'http://127.0.0.1:4321';
    assert.throws(() => readConfig(), /wss:\/\/ for non-loopback public hosts/);

    fs.writeFileSync(servicesPath, JSON.stringify({ services: { 'environment-bridge': { adapterUrl: 'ws://127.0.0.1:8790/environment' } } }));
    process.env.MH_ENVIRONMENT_CORE_URL = 'http://remote.example:4321';
    assert.throws(() => readConfig(), /https:\/\/ for non-loopback/);

    fs.writeFileSync(overridesPath, JSON.stringify({ additionalEndpoints: ['ws://remote.example:18790/environment'] }));
    process.env.MH_ENVIRONMENT_CORE_URL = 'http://127.0.0.1:4321';
    assert.throws(() => readConfig(), /wss:\/\/ for non-loopback public hosts/);

    fs.writeFileSync(servicesPath, JSON.stringify({ services: { 'environment-bridge': {
      adapterUrl: 'wss://remote.example/environment',
    } } }));
    fs.writeFileSync(overridesPath, JSON.stringify({
      additionalEndpoints: ['ws://10.77.42.3:8790/environment', 'ws://[::1]:18790/environment', 'ws://q6a.local:8790/environment'],
    }));
    process.env.MH_ENVIRONMENT_CORE_URL = 'https://core.example';
    const ok = readConfig();
    assert.equal(ok.adapterUrl, 'wss://remote.example/environment');
    assert.deepEqual(ok.additionalEndpoints, [
      'ws://10.77.42.3:8790/environment',
      'ws://[::1]:18790/environment',
      'ws://q6a.local:8790/environment',
    ]);
    assert.equal(ok.coreUrl, 'https://core.example');
  } finally {
    fs.rmSync(overridesPath, { force: true });
    fs.writeFileSync(servicesPath, savedServices);
    envKeys.forEach((k, i) => { if (savedEnv[i] === undefined) delete process.env[k]; else process.env[k] = savedEnv[i]; });
  }
});

test('consumeActionStream joins multi-line SSE data blocks and caps unbounded incomplete frames (L2)', async () => {
  const originalFetch = globalThis.fetch;
  const receivedActions: Record<string, unknown>[] = [];
  const multiLineBody = 'event: actions\ndata: {"actions":[\n'
    + 'data: {"id":"multi-1","type":"stop"}\n'
    + 'data: ]}\n\n';
  globalThis.fetch = (async () => new Response(multiLineBody, { headers: { 'Content-Type': 'text/event-stream' } })) as typeof fetch;
  try {
    await assert.rejects(
      consumeActionStream(config, 'robot-session', async action => { receivedActions.push(action); }, new AbortController().signal),
      /action stream ended unexpectedly/,
    );
    assert.deepEqual(receivedActions, [{ id: 'multi-1', type: 'stop' }]);

    const huge = 'data: ' + 'x'.repeat(5 * 1024 * 1024);
    globalThis.fetch = (async () => new Response(huge, { headers: { 'Content-Type': 'text/event-stream' } })) as typeof fetch;
    await assert.rejects(
      consumeActionStream(config, 'robot-session', async () => {}, new AbortController().signal),
      /exceeded maximum buffer size/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('concurrent action feedbacks remain correlated per actionId without overwriting each other (M2)', async () => {
  scenario = 'perception';
  acknowledgements = [];
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const observations: Record<string, any>[] = [];
  let streamReady = false;
  const until = async (predicate: () => boolean) => {
    const deadline = Date.now() + 2000;
    while (!conditionCheck(predicate)) {
      assert.ok(Date.now() < deadline, 'Timed out waiting for concurrent feedback correlation');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  const conditionCheck = (fn: () => boolean) => fn();
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') {
      return new Response(new ReadableStream<Uint8Array>({ start(stream) {
        options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
        streamReady = true;
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (pathname === '/api/environment-bridge/observation') {
      observations.push(JSON.parse(String(options?.body)));
    } else if (pathname === '/api/environment-bridge/action-result') {
      const body = JSON.parse(String(options?.body));
      return Response.json({ success: true, action: { id: body.actionId }, admitted: true });
    }
    return Response.json({ success: true });
  };
  const running = runEnvironmentBridgeAgent(controller.signal, config);
  try {
    await until(() => streamReady);
    fixtureSocket.emit('message', JSON.stringify({
      type: 'environment.feedback',
      feedback: { id: 'fb-a', actionId: 'action-a', type: 'completed', timestamp: new Date().toISOString(), message: 'A done' },
    }), false);
    fixtureSocket.emit('message', JSON.stringify({
      type: 'environment.feedback',
      feedback: { id: 'fb-b', actionId: 'action-b', type: 'completed', timestamp: new Date().toISOString(), message: 'B done' },
    }), false);
    fixtureSocket.emit('message', JSON.stringify({
      type: 'environment.observation',
      observation: {
        id: 'obs-a', environmentId: 'ainekio', adapter: 'ainekio-gateway', sessionId: 'robot-session',
        timestamp: new Date().toISOString(), capabilities: { actions: [] }, metadata: { actionId: 'action-a' },
      },
    }), false);
    fixtureSocket.emit('message', JSON.stringify({
      type: 'environment.observation',
      observation: {
        id: 'obs-b', environmentId: 'ainekio', adapter: 'ainekio-gateway', sessionId: 'robot-session',
        timestamp: new Date().toISOString(), capabilities: { actions: [] }, metadata: { actionId: 'action-b' },
      },
    }), false);
    await until(() => observations.some(o => o.id === 'obs-b'));
    const obsA = observations.find(o => o.id === 'obs-a');
    const obsB = observations.find(o => o.id === 'obs-b');
    assert.deepEqual(obsA?.feedback?.map((f: any) => f.id), ['fb-a'], 'Action B feedback must not overwrite Action A pending feedback');
    assert.deepEqual(obsB?.feedback?.map((f: any) => f.id), ['fb-b']);
  } finally {
    controller.abort();
    await running;
    globalThis.fetch = originalFetch;
  }
});

test('environment.observation.ack maps Core acknowledged field independently of graphQueued and sends no ACK on HTTP failure', async () => {
  scenario = 'perception';
  observationAcks = [];
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  let streamReady = false;
  const until = async (predicate: () => boolean) => {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, 'Timed out waiting for observation ACKs');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') {
      return new Response(new ReadableStream<Uint8Array>({ start(stream) {
        options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
        streamReady = true;
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (pathname === '/api/environment-bridge/observation') {
      const body = JSON.parse(String(options?.body));
      if (body.id === 'obs-state-only') {
        return Response.json({
          success: true,
          graphQueued: false,
          acknowledged: true,
          reason: 'state_only_observation',
        });
      }
      if (body.id === 'obs-no-owner') {
        return Response.json({
          success: true,
          graphQueued: false,
          acknowledged: false,
          reason: 'no_active_authorized_user',
        });
      }
      if (body.id === 'obs-http-503') {
        return new Response(JSON.stringify({ error: 'Core temporarily unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return Response.json({ success: true, graphQueued: true, acknowledged: true });
    }
    return Response.json({ success: true });
  };
  const running = runEnvironmentBridgeAgent(controller.signal, config);
  try {
    await until(() => streamReady);
    for (const id of ['obs-state-only', 'obs-no-owner']) {
      fixtureSocket.emit('message', JSON.stringify({
        type: 'environment.observation',
        observation: {
          id,
          environmentId: 'ainekio',
          adapter: 'ainekio-gateway',
          sessionId: 'robot-session',
          timestamp: new Date().toISOString(),
          capabilities: { actions: [] },
        },
      }), false);
    }
    await until(() => observationAcks.length >= 2);
    assert.deepEqual(observationAcks[0], {
      type: 'environment.observation.ack',
      observationId: 'obs-state-only',
      admitted: true,
      reason: 'state_only_observation',
    });
    assert.deepEqual(observationAcks[1], {
      type: 'environment.observation.ack',
      observationId: 'obs-no-owner',
      admitted: false,
      reason: 'no_active_authorized_user',
    });

    // HTTP 503 failure must fail the socket rather than sending a false admitted: true ACK
    const closedPromise = new Promise<void>(resolve => fixtureSocket.once('close', () => resolve()));
    fixtureSocket.emit('message', JSON.stringify({
      type: 'environment.observation',
      observation: {
        id: 'obs-http-503',
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        sessionId: 'robot-session',
        timestamp: new Date().toISOString(),
        capabilities: { actions: [] },
      },
    }), false);
    await closedPromise;
    assert.equal(
      observationAcks.some(ack => ack.observationId === 'obs-http-503'),
      false,
      'HTTP 503 failure must never emit environment.observation.ack',
    );
  } finally {
    controller.abort();
    await running;
    globalThis.fetch = originalFetch;
  }
});

test('bridge.connect identifies the coordinator role and environment.protocol_error clears pending acceptance with a rejected receipt', async () => {
  scenario = 'protocol-error';
  connectMessages = [];
  const controller = new AbortController();
  const originalFetch = globalThis.fetch;
  const actionResults: Record<string, any>[] = [];
  const telemetryBodies: Record<string, any>[] = [];
  const action = { id: 'conflict-action-1', sessionId: 'robot-session', type: 'captureImage' };
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 2000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, 'Bridge protocol_error fixture did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') {
      return new Response(new ReadableStream<Uint8Array>({ start(stream) {
        stream.enqueue(new TextEncoder().encode(`event: actions\ndata: ${JSON.stringify({ actions: [action] })}\n\n`));
        options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    const body = JSON.parse(String(options?.body));
    if (pathname === '/api/environment-bridge/action-result') {
      actionResults.push(body);
    } else if (pathname === '/api/environment-bridge/telemetry') {
      telemetryBodies.push(body);
    }
    return Response.json({ success: true });
  };
  const running = runEnvironmentBridgeAgent(controller.signal, config);
  try {
    await until(() => actionResults.length >= 1);
    assert.equal(connectMessages.length, 1);
    assert.equal(connectMessages[0].clientId, 'environment-bridge');
    assert.equal(connectMessages[0].role, 'coordinator');

    assert.equal(actionResults.length, 1);
    assert.equal(actionResults[0].actionId, 'conflict-action-1');
    assert.equal(actionResults[0].type, 'rejected');
    assert.match(actionResults[0].message, /action conflict/i);
    assert.equal(actionResults[0].data?.protocolError, true);

    // Disconnecting after protocol_error must NOT emit a duplicate outcome_unknown for conflict-action-1.
    fixtureSocket.close();
    await new Promise(resolve => setTimeout(resolve, 30));
    controller.abort();
    await running;

    assert.equal(actionResults.length, 1, 'Cleared awaitingAdapterAcceptance must not report outcome_unknown on disconnect');
    const protocolEvents = telemetryBodies
      .flatMap(body => Array.isArray(body.events) ? body.events : [])
      .filter((event: any) => event.kind === 'protocol.error');
    assert.ok(protocolEvents.length >= 1, 'protocol.error diagnostic event must be surfaced');
    assert.equal(protocolEvents[0].status, 'rejected');
    assert.match(protocolEvents[0].message, /conflict-action-1/);
  } finally {
    controller.abort();
    await running;
    globalThis.fetch = originalFetch;
  }
});

test('environment.protocol_error after accepted records diagnostic event without rejecting in-flight actions or clearing activeContinuousMoves', async () => {
  scenario = 'protocol-error-post-acceptance';
  wireCancellations = [];
  acknowledgements = [];
  const controller = new AbortController();
  const originalFetch = globalThis.fetch;
  const actionResults: Record<string, any>[] = [];
  const telemetryBodies: Record<string, any>[] = [];
  const finishingWalk = {
    id: 'inflight-walk-finishing',
    type: 'move',
    direction: 'forward',
    continuous: true,
    durationMs: 0,
    sessionId: 'robot-session',
    bodyLease: { bodyId: 'robot-session', executionId: 'exec-inflight-1', generation: 5 },
    locomotionGoal: { kind: 'distance', direction: 'forward', metres: 1.5 },
  };
  const activeWalk = {
    id: 'inflight-walk-active',
    type: 'move',
    direction: 'left',
    continuous: true,
    durationMs: 0,
    sessionId: 'robot-session',
    bodyLease: { bodyId: 'robot-session', executionId: 'exec-inflight-2', generation: 6 },
    locomotionGoal: { kind: 'relativeTurn', degrees: 30 },
  };
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 2000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, 'Post-acceptance protocol_error fixture did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') {
      return new Response(new ReadableStream<Uint8Array>({ start(stream) {
        stream.enqueue(new TextEncoder().encode(
          `event: actions\ndata: ${JSON.stringify({ actions: [finishingWalk, activeWalk] })}\n\n`,
        ));
        options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    const body = JSON.parse(String(options?.body));
    if (pathname === '/api/environment-bridge/action-result') {
      actionResults.push(body);
      return Response.json({ success: true, action: { id: body.actionId }, admitted: true });
    }
    if (pathname === '/api/environment-bridge/telemetry') {
      telemetryBodies.push(body);
    }
    return Response.json({ success: true });
  };
  const running = runEnvironmentBridgeAgent(controller.signal, config);
  try {
    await until(() => acknowledgements.length >= 2);

    // Failed environment.cancel on already-accepted in-flight actions emits environment.protocol_error
    for (const actionId of [finishingWalk.id, activeWalk.id]) {
      fixtureSocket.emit('message', JSON.stringify({
        type: 'environment.protocol_error',
        version: 1,
        actionId,
        message: 'stale body lease cannot cancel current owner',
      }), false);
    }

    // Real terminal receipt subsequently arrives for finishingWalk on the same open socket
    fixtureSocket.emit('message', JSON.stringify({
      type: 'environment.feedback',
      feedback: {
        id: 'completed-inflight-walk-finishing',
        actionId: finishingWalk.id,
        type: 'completed',
        timestamp: '2026-11-28T10:05:01.000Z',
        message: 'Reached target distance',
      },
    }), false);
    await until(() => acknowledgements.some(ack => ack.feedbackId === 'completed-inflight-walk-finishing'));

    assert.equal(fixtureSocket.readyState, FakeWebSocket.OPEN, 'Bridge WebSocket must stay alive after post-acceptance protocol_error');
    assert.deepEqual(
      actionResults.map(result => `${result.actionId}:${result.type}`),
      [
        'inflight-walk-finishing:accepted',
        'inflight-walk-active:accepted',
        'inflight-walk-finishing:completed',
      ],
      'Post-acceptance protocol_error must never post a bogus rejected receipt',
    );

    // Wait for the periodic diagnostic telemetry flush while the socket remains open, then verify graceful shutdown still cancels activeWalk
    await until(() => telemetryBodies
      .flatMap(body => Array.isArray(body.events) ? body.events : [])
      .filter((event: any) => event.kind === 'protocol.error').length === 2);

    controller.abort();
    await running;

    assert.equal(wireCancellations.length, 1, 'activeContinuousMoves must remain intact for still-active continuous move');
    assert.equal(wireCancellations[0].actionId, activeWalk.id);
    assert.deepEqual(wireCancellations[0].bodyLease, activeWalk.bodyLease);

    const protocolEvents = telemetryBodies
      .flatMap(body => Array.isArray(body.events) ? body.events : [])
      .filter((event: any) => event.kind === 'protocol.error');
    assert.equal(protocolEvents.length, 2, 'Diagnostic protocol.error events must still be recorded');
    assert.ok(protocolEvents.some((event: any) => event.message.includes('inflight-walk-finishing')));
    assert.ok(protocolEvents.some((event: any) => event.message.includes('inflight-walk-active')));
  } finally {
    controller.abort();
    await running;
    globalThis.fetch = originalFetch;
  }
});

test('environment.protocol_error after completed records diagnostic event, makes zero action-result POSTs, and avoids HTTP 500 disconnect', async () => {
  scenario = 'protocol-error-post-acceptance';
  acknowledgements = [];
  observationAcks = [];
  const controller = new AbortController();
  const originalFetch = globalThis.fetch;
  const actionResults: Record<string, any>[] = [];
  const telemetryBodies: Record<string, any>[] = [];
  let completedRecorded = false;
  let postCompletionResultCalls = 0;
  const action = { id: 'completed-action-1', sessionId: 'robot-session', type: 'captureImage' };
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 2000;
    while (!condition()) {
      assert.ok(Date.now() < deadline, 'Post-completion protocol_error fixture did not settle');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/api/environment-bridge/stream') {
      return new Response(new ReadableStream<Uint8Array>({ start(stream) {
        stream.enqueue(new TextEncoder().encode(`event: actions\ndata: ${JSON.stringify({ actions: [action] })}\n\n`));
        options?.signal?.addEventListener('abort', () => stream.close(), { once: true });
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    }
    const body = JSON.parse(String(options?.body));
    if (pathname === '/api/environment-bridge/action-result') {
      actionResults.push(body);
      if (completedRecorded) {
        postCompletionResultCalls += 1;
        return new Response(
          JSON.stringify({ error: 'ExecutionConflictError: Action is not waiting for a result' }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (body.type === 'completed') completedRecorded = true;
      return Response.json({ success: true, action: { id: body.actionId }, admitted: true });
    }
    if (pathname === '/api/environment-bridge/telemetry') {
      telemetryBodies.push(body);
    }
    if (pathname === '/api/environment-bridge/observation') {
      return Response.json({ success: true, graphQueued: false, acknowledged: true, reason: 'state_only_observation' });
    }
    return Response.json({ success: true });
  };
  const running = runEnvironmentBridgeAgent(controller.signal, config);
  try {
    await until(() => acknowledgements.some(ack => ack.feedbackId === `accepted-${action.id}`));

    fixtureSocket.emit('message', JSON.stringify({
      type: 'environment.feedback',
      feedback: {
        id: `completed-${action.id}`,
        actionId: action.id,
        type: 'completed',
        timestamp: '2026-11-28T10:10:01.000Z',
        message: 'Image captured',
      },
    }), false);
    await until(() => acknowledgements.some(ack => ack.feedbackId === `completed-${action.id}`));

    // Late failed environment.cancel on already-completed action emits environment.protocol_error
    fixtureSocket.emit('message', JSON.stringify({
      type: 'environment.protocol_error',
      version: 1,
      actionId: action.id,
      message: 'cannot cancel terminal action',
    }), false);
    fixtureSocket.emit('message', JSON.stringify({
      type: 'environment.observation',
      observation: {
        id: 'obs-after-completed-protocol-error',
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        sessionId: 'robot-session',
        timestamp: '2026-11-28T10:10:02.000Z',
        capabilities: { actions: [] },
      },
    }), false);

    await until(() => observationAcks.some(ack => ack.observationId === 'obs-after-completed-protocol-error'));
    assert.equal(fixtureSocket.readyState, FakeWebSocket.OPEN, 'Bridge WebSocket must remain open without HTTP 500 teardown');
    assert.equal(postCompletionResultCalls, 0, 'Must make zero /api/environment-bridge/action-result POSTs after completed');
    assert.deepEqual(
      actionResults.map(result => `${result.actionId}:${result.type}`),
      ['completed-action-1:accepted', 'completed-action-1:completed'],
    );

    fixtureSocket.close();
    await until(() => telemetryBodies
      .flatMap(body => Array.isArray(body.events) ? body.events : [])
      .some((event: any) => event.kind === 'protocol.error'));
    controller.abort();
    await running;

    assert.equal(postCompletionResultCalls, 0, 'Disconnect after post-completion protocol_error must also emit zero action-result POSTs');
    const protocolEvents = telemetryBodies
      .flatMap(body => Array.isArray(body.events) ? body.events : [])
      .filter((event: any) => event.kind === 'protocol.error');
    assert.equal(protocolEvents.length, 1, 'Diagnostic protocol.error event must be recorded even after completion');
    assert.equal(protocolEvents[0].status, 'rejected');
    assert.match(protocolEvents[0].message, /completed-action-1: cannot cancel terminal action/);
  } finally {
    controller.abort();
    await running;
    globalThis.fetch = originalFetch;
  }
});
