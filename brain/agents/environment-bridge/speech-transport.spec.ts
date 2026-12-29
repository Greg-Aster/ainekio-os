import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  KIOLEC_FLAG_AFFECT_ACTIVE,
  KIOLEC_FLAG_INNER_MODE,
  claimRobotSpeech,
  decodeKiolec,
  discardRobotSpeech,
  encodeKiolec,
  encodeKiolecBase64,
  kiolecDurationMs,
  stageRobotSpeech,
} from '@metahuman/core';
import {
  dispatchEnvironmentActions,
  enqueueEnvironmentAction,
  prepareEnvironmentCommand,
  recordEnvironmentObservation,
  resetQueueManager,
  setEnvironmentBridgeEnabled,
} from '@metahuman/core';
import { createBridgeActionDispatcher } from './bridge-action-dispatch.js';
import {
  decodeRobotSpeechMessage,
  encodeRobotSpeechMessage,
  ROBOT_SPEECH_MAGIC,
} from './speech-transport.js';

test('robot speech bridge packet carries one complete PCM artifact', () => {
  const pcm = Buffer.alloc(640, 7);
  const packet = encodeRobotSpeechMessage({
    sessionId: 'ainekio-01',
    actionId: 'action-1',
    durationMs: 20,
    artifact: { id: 'speech-1', pcm, durationMs: 20 },
  });
  assert.deepEqual(packet.subarray(0, 8), ROBOT_SPEECH_MAGIC);
  const metadataBytes = packet.readUInt32LE(8);
  const metadata = JSON.parse(packet.toString('utf8', 12, 12 + metadataBytes));
  assert.equal(metadata.type, 'audio.speech');
  assert.equal(metadata.actionId, 'action-1');
  assert.equal(metadata.frameBytes, 640);
  assert.deepEqual(packet.subarray(12 + metadataBytes), pcm);
});

test('robot speech transport preserves a multi-minute reply without clipping', () => {
  const durationMs = 180_000;
  const pcm = Buffer.alloc(durationMs * 32, 7);
  const packet = encodeRobotSpeechMessage({ sessionId: 'robot', actionId: 'long-reply', durationMs,
    artifact: { id: 'speech-long', durationMs, pcm } });
  const metadataBytes = packet.readUInt32LE(8);
  const metadata = JSON.parse(packet.toString('utf8', 12, 12 + metadataBytes));
  assert.equal(metadata.durationMs, durationMs);
  assert.equal(metadata.pcmBytes, pcm.length);
  assert.equal(metadata.text, undefined);
  assert.deepEqual(packet.subarray(12 + metadataBytes), pcm);
});

test('robot speech packet includes optional spoken text for room chat echo', () => {
  const pcm = Buffer.alloc(640, 3);
  const packet = encodeRobotSpeechMessage({
    sessionId: 'ainekio-01',
    actionId: 'action-chat',
    durationMs: 20,
    artifact: { id: 'speech-chat', pcm, durationMs: 20 },
    text: '  Hello from the observatory!  ',
  });
  const metadataBytes = packet.readUInt32LE(8);
  const metadata = JSON.parse(packet.toString('utf8', 12, 12 + metadataBytes));
  assert.equal(metadata.text, 'Hello from the observatory!');
});

test('robot speech metadata trims multi-byte CJK, emoji, and escaped quotes within the 4096-byte UTF-8 envelope without splitting surrogates', () => {
  const pcm = Buffer.alloc(640, 5);
  const complexText = '你好🤖"quote"\\slash '.repeat(400);
  const packet = encodeRobotSpeechMessage({
    sessionId: 'ainekio-01',
    actionId: 'action-unicode',
    durationMs: 20,
    artifact: { id: 'speech-unicode', pcm, durationMs: 20 },
    text: complexText,
  });
  const metadataBytes = packet.readUInt32LE(8);
  assert.ok(metadataBytes <= 4096, `expected <= 4096 UTF-8 bytes, got ${metadataBytes}`);
  const rawMeta = packet.toString('utf8', 12, 12 + metadataBytes);
  const metadata = JSON.parse(rawMeta) as { text?: string };
  assert.equal(typeof metadata.text, 'string');
  assert.ok(metadata.text!.length > 0);
  assert.equal(complexText.startsWith(metadata.text!), true);
  // Ensure no lone UTF-16 surrogates remain after code-point trimming
  assert.equal(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(metadata.text!), false);
  assert.deepEqual(packet.subarray(12 + metadataBytes), pcm);
});

test('robot speech transport rejects oversized base metadata', () => {
  const pcm = Buffer.alloc(640, 1);
  assert.throws(
    () => encodeRobotSpeechMessage({
      sessionId: 's'.repeat(4200),
      actionId: 'action-oversized',
      durationMs: 20,
      artifact: { id: 'speech-oversized', pcm, durationMs: 20 },
    }),
    /exceeds its size limit/,
  );
});

test('robot speech packet encodes coarticulation utteranceId, beatIndex, and chunk envelope fields', () => {
  const pcm = Buffer.alloc(640, 9);
  const packet = encodeRobotSpeechMessage({
    sessionId: 'ainekio-01',
    actionId: 'action-coart-1',
    durationMs: 20,
    artifact: { id: 'speech-coart-1', pcm, durationMs: 20 },
    text: 'Move along!',
    utteranceId: 'exec-123:step:1:beat:1',
    executionId: 'exec-123',
    beatIndex: 1,
    chunkIndex: 0,
    chunkCount: 2,
  });
  const metadataBytes = packet.readUInt32LE(8);
  const metadata = JSON.parse(packet.toString('utf8', 12, 12 + metadataBytes));
  assert.equal(metadata.utteranceId, 'exec-123:step:1:beat:1');
  assert.equal(metadata.executionId, 'exec-123');
  assert.equal(metadata.beatIndex, 1);
  assert.equal(metadata.chunkIndex, 0);
  assert.equal(metadata.chunkCount, 2);
  assert.equal(metadata.text, 'Move along!');
});

test('encodeRobotSpeechMessage frames kiolec_v2 without pcmBytes/frameBytes and rejects corrupt or mismatched KLC2 packets', () => {
  const klc = encodeKiolec('Warm melodic greeting!', {
    flags: KIOLEC_FLAG_AFFECT_ACTIVE,
    rootMidiQ2: 92,
    tempoScaleQ6: 72,
    warmthTiltQ7: 84,
  });
  const durationMs = kiolecDurationMs(klc);
  const packet = encodeRobotSpeechMessage({
    sessionId: 'ainekio-01',
    actionId: 'action-klc-1',
    durationMs,
    artifact: {
      id: `klc2:${encodeKiolecBase64(klc)}`,
      format: 'kiolec_v2',
      pcm: Buffer.alloc(0),
      kiolec: klc,
      durationMs,
    },
    text: 'Warm melodic greeting!',
    utteranceId: 'utt-klc-1',
    executionId: 'exec-klc-1',
    beatIndex: 0,
    chunkIndex: 0,
    chunkCount: 1,
  });

  const parsed = decodeRobotSpeechMessage(packet);
  assert.equal(parsed.metadata.format, 'kiolec_v2');
  assert.equal(parsed.metadata.kiolecBytes, klc.length);
  assert.equal(parsed.metadata.durationMs, durationMs);
  assert.equal('pcmBytes' in parsed.metadata, false, 'kiolec_v2 metadata must omit pcmBytes');
  assert.equal('frameBytes' in parsed.metadata, false, 'kiolec_v2 metadata must omit frameBytes');
  assert.match(parsed.metadata.speechId, /^[a-zA-Z0-9_-]{1,160}$/);
  assert.deepEqual(parsed.payload, klc);
  assert.equal(decodeKiolec(parsed.payload).text, 'Warm melodic greeting!');

  // Reject 0-cell empty KLC2 packet
  const emptyKlc = encodeKiolec('');
  assert.throws(
    () => encodeRobotSpeechMessage({
      sessionId: 'ainekio-01',
      actionId: 'action-empty-klc',
      durationMs: 20,
      artifact: { id: 'speech-klc2-empty', format: 'kiolec_v2', pcm: Buffer.alloc(0), kiolec: emptyKlc, durationMs: 20 },
    }),
    /outside KLC2 bounds|at least one cell/i,
  );

  // Reject duration mismatch
  assert.throws(
    () => encodeRobotSpeechMessage({
      sessionId: 'ainekio-01',
      actionId: 'action-bad-dur',
      durationMs: durationMs + 20,
      artifact: { id: 'speech-klc2-dur', format: 'kiolec_v2', pcm: Buffer.alloc(0), kiolec: klc, durationMs },
    }),
    /duration mismatch/i,
  );

  // Reject corrupt KLC2 magic/bytes
  const corruptKlc = Buffer.from(klc);
  corruptKlc[0] = 0x00;
  assert.throws(
    () => encodeRobotSpeechMessage({
      sessionId: 'ainekio-01',
      actionId: 'action-corrupt-klc',
      durationMs,
      artifact: { id: 'speech-klc2-corrupt', format: 'kiolec_v2', pcm: Buffer.alloc(0), kiolec: corruptKlc, durationMs },
    }),
    /KLC2|magic/i,
  );

  // Reject oversized > 522 B payload
  assert.throws(
    () => encodeRobotSpeechMessage({
      sessionId: 'ainekio-01',
      actionId: 'action-oversize-klc',
      durationMs,
      artifact: { id: 'speech-klc2-big', format: 'kiolec_v2', pcm: Buffer.alloc(0), kiolec: Buffer.alloc(523, 1), durationMs },
    }),
    /outside KLC2 bounds/i,
  );
});

test('cross-process EnvironmentAction -> bridge-action-dispatch claims inline speechKiolecBase64 with empty in-memory cache and zero disk files', async () => {
  const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-bridge-klc2-'));
  const spoolDir = path.join(isolatedRoot, 'speech-spool');
  const prevSpool = process.env.MH_ENVIRONMENT_SPEECH_SPOOL;
  process.env.MH_ENVIRONMENT_SPEECH_SPOOL = spoolDir;
  const originalFetch = globalThis.fetch;

  try {
    resetQueueManager();
    setEnvironmentBridgeEnabled(true);
    recordEnvironmentObservation({
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      sessionId: 'cross-proc-body',
      timestamp: new Date().toISOString(),
      capabilities: { actions: ['speak'] },
      state: { adapterConnected: true, body: { authenticated: true, speakerReady: true } },
    });

    // Reject malformed kiolec_v2 metadata at prepareEnvironmentCommand admission
    assert.throws(
      () => prepareEnvironmentCommand({
        type: 'speak',
        sessionId: 'cross-proc-body',
        speechArtifactId: 'speech-klc2-bad-meta',
        speechDurationMs: 200,
        metadata: { owner: 'tts-out', speechFormat: 'kiolec_v2', speechKiolecBase64: 'not valid base64!!!' },
      }, { allowedActions: ['speak'], source: 'system', username: 'bridge-test-user' }),
      /tts-out renderer action/i,
    );

    const klc = encodeKiolec('Cross-process bridge handoff!', {
      flags: KIOLEC_FLAG_INNER_MODE,
      rootMidiQ2: 84,
      tempoScaleQ6: 56,
      warmthTiltQ7: 48,
    });
    const staged = stageRobotSpeech({
      format: 'kiolec_v2',
      kiolec: klc,
      durationMs: kiolecDurationMs(klc),
    });

    const queued = enqueueEnvironmentAction({
      type: 'speak',
      sessionId: 'cross-proc-body',
      speechArtifactId: staged.id,
      speechDurationMs: staged.durationMs,
      metadata: {
        owner: 'tts-out',
        speechFormat: 'kiolec_v2',
        speechKiolecBase64: staged.kiolecBase64,
        speechText: 'Cross-process bridge handoff!',
        speechUtteranceId: 'utt-cross-1',
        speechExecutionId: 'exec-cross-1',
        speechBeatIndex: 2,
        speechChunkIndex: 0,
        speechChunkCount: 1,
      },
    }, {
      allowedActions: ['speak'],
      source: 'system',
      username: 'bridge-test-user',
    });
    assert.ok(queued.id);

    const dispatched = dispatchEnvironmentActions('cross-proc-body', 5);
    assert.equal(dispatched.length, 1);

    // Simulate separate OS process: clear Core's in-memory staged entry and JSON-clone SSE wire payload
    discardRobotSpeech(staged.id);
    assert.equal(claimRobotSpeech(staged.id), null, 'in-memory entry must be empty in simulated separate process');
    const sseWireAction = JSON.parse(JSON.stringify(dispatched[0])) as Record<string, unknown>;
    assert.equal(
      (sseWireAction.metadata as Record<string, unknown>)?.speechFormat,
      'kiolec_v2',
    );
    assert.equal(
      (sseWireAction.metadata as Record<string, unknown>)?.speechKiolecBase64,
      staged.kiolecBase64,
    );

    const sentPackets: Buffer[] = [];
    const recordedEvents: Array<Record<string, unknown>> = [];
    const deliveryFailures: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_url, init) => {
      deliveryFailures.push(JSON.parse(String(init?.body)));
      return Response.json({ success: true });
    };

    const fakeSocket = {
      readyState: WebSocket.OPEN,
      send(data: Buffer, cb?: (err?: Error) => void) {
        sentPackets.push(Buffer.from(data));
        cb?.();
      },
      close() {},
    } as unknown as WebSocket;

    const diagnostics = {
      startedAt: Date.now(),
      inboundBytes: 0,
      outboundBytes: 0,
      inboundMessages: 0,
      outboundMessages: 0,
      droppedVisualFrames: 0,
    };

    const dispatcher = createBridgeActionDispatcher({
      config: {
        adapterUrl: 'ws://127.0.0.1:8790/environment',
        adapterToken: 'tok',
        coreUrl: 'http://127.0.0.1:4321',
        serviceToken: 'svc',
        graph: 'environment',
      },
      protocolVersion: 1,
      websocket: fakeSocket,
      localAbortSignal: new AbortController().signal,
      shutdownSignal: new AbortController().signal,
      diagnostics: diagnostics as any,
      recordEvent: (ev) => recordedEvents.push(ev as unknown as Record<string, unknown>),
      getSessionId: () => 'cross-proc-body',
      getLatestObservation: () => undefined,
      sendMessage: () => {},
      onFatalError: (err) => { throw err; },
    });

    await dispatcher.sendAction(sseWireAction);
    assert.equal(deliveryFailures.length, 0);
    assert.equal(sentPackets.length, 1);
    assert.equal(fs.existsSync(spoolDir), false, 'zero disk spool directory or .klc/.pcm files touched');

    const decodedWire = decodeRobotSpeechMessage(sentPackets[0]!);
    assert.equal(decodedWire.metadata.format, 'kiolec_v2');
    assert.equal(decodedWire.metadata.kiolecBytes, klc.length);
    assert.equal(decodedWire.metadata.utteranceId, 'utt-cross-1');
    assert.equal(decodedWire.metadata.executionId, 'exec-cross-1');
    assert.equal(decodedWire.metadata.beatIndex, 2);
    assert.deepEqual(decodedWire.payload, klc);
    assert.equal(recordedEvents.length, 1);
    assert.equal(recordedEvents[0]!.bytes, klc.length);

    // Corrupt inline speechKiolecBase64 fails closed at 'prepare' without sending
    await dispatcher.sendAction({
      ...sseWireAction,
      id: 'corrupt-inline-action',
      metadata: {
        ...(sseWireAction.metadata as Record<string, unknown>),
        speechKiolecBase64: 'AAAA',
      },
    });
    assert.equal(sentPackets.length, 1);
    assert.equal(deliveryFailures.length, 1);
    assert.equal(deliveryFailures[0]!.type, 'failed');
    assert.deepEqual((deliveryFailures[0]!.data as any)?.delivery, { stage: 'prepare', outcome: 'not_sent' });
  } finally {
    globalThis.fetch = originalFetch;
    resetQueueManager();
    if (prevSpool === undefined) delete process.env.MH_ENVIRONMENT_SPEECH_SPOOL;
    else process.env.MH_ENVIRONMENT_SPEECH_SPOOL = prevSpool;
    fs.rmSync(isolatedRoot, { recursive: true, force: true });
  }
});

test('AIKSPK01 wire compatibility between TypeScript encodeRobotSpeechMessage and Python parse_speech_audio_message across mixed turns', (t) => {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const ainekioRoot = path.resolve(thisDir, '../../../../Ainekio');
  const pyTransport = path.join(ainekioRoot, 'Master/gateway/environment_adapter/speech_transport.py');
  if (!fs.existsSync(pyTransport)) {
    t.skip('Sibling Ainekio repository is not present in this workspace');
    return;
  }

  const innerKlc = encodeKiolec('Quiet inner thought.', {
    flags: KIOLEC_FLAG_INNER_MODE | KIOLEC_FLAG_AFFECT_ACTIVE,
    rootMidiQ2: 84,
    tempoScaleQ6: 56,
    warmthTiltQ7: 48,
  });
  const replyChunk0 = encodeKiolec('First melodic beat,');
  const replyChunk1 = encodeKiolec('and second melodic beat!');
  const kokoroPcm = Buffer.alloc(1280, 0x11);

  const wireFrames = [
    encodeRobotSpeechMessage({
      sessionId: 'ainekio-01',
      actionId: 'turn-inner-klc',
      durationMs: kiolecDurationMs(innerKlc),
      artifact: {
        id: 'speech-klc2-inner-1',
        format: 'kiolec_v2',
        pcm: Buffer.alloc(0),
        kiolec: innerKlc,
        durationMs: kiolecDurationMs(innerKlc),
      },
      text: 'Quiet inner thought.',
    }),
    encodeRobotSpeechMessage({
      sessionId: 'ainekio-01',
      actionId: 'turn-kokoro-pcm',
      durationMs: 40,
      artifact: {
        id: 'speech-pcm-1',
        format: 'pcm_s16le',
        pcm: kokoroPcm,
        durationMs: 40,
      },
      text: 'Outward Kokoro reply.',
      utteranceId: 'exec-7:step:1:beat:0',
      executionId: 'exec-7',
      beatIndex: 0,
    }),
    encodeRobotSpeechMessage({
      sessionId: 'ainekio-01',
      actionId: 'turn-klc-c0',
      durationMs: kiolecDurationMs(replyChunk0),
      artifact: {
        id: 'speech-klc2-c0',
        format: 'kiolec_v2',
        pcm: Buffer.alloc(0),
        kiolec: replyChunk0,
        durationMs: kiolecDurationMs(replyChunk0),
      },
      text: 'First melodic beat, and second melodic beat!',
      utteranceId: 'exec-8:step:1:beat:0',
      executionId: 'exec-8',
      beatIndex: 0,
      chunkIndex: 0,
      chunkCount: 2,
    }),
    encodeRobotSpeechMessage({
      sessionId: 'ainekio-01',
      actionId: 'turn-klc-c1',
      durationMs: kiolecDurationMs(replyChunk1),
      artifact: {
        id: 'speech-klc2-c1',
        format: 'kiolec_v2',
        pcm: Buffer.alloc(0),
        kiolec: replyChunk1,
        durationMs: kiolecDurationMs(replyChunk1),
      },
      utteranceId: 'exec-8:step:1:beat:0',
      executionId: 'exec-8',
      beatIndex: 0,
      chunkIndex: 1,
      chunkCount: 2,
    }),
  ];

  const pyScript = [
    'import binascii, json, sys',
    'from gateway.environment_adapter.speech_transport import parse_speech_audio_message',
    'frames = [bytes.fromhex(h) for h in json.loads(sys.argv[1])]',
    'parsed = []',
    'for f in frames:',
    '    m = parse_speech_audio_message(f, expected_session_id="ainekio-01")',
    '    parsed.append({',
    '        "action_id": m.action_id,',
    '        "speech_id": m.speech_id,',
    '        "format": m.format,',
    '        "duration_ms": m.duration_ms,',
    '        "pcm_len": len(m.pcm),',
    '        "kiolec_hex": binascii.hexlify(m.kiolec).decode("ascii"),',
    '        "text": m.text,',
    '        "utterance_id": m.utterance_id,',
    '        "execution_id": m.execution_id,',
    '        "beat_index": m.beat_index,',
    '        "chunk_index": m.chunk_index,',
    '        "chunk_count": m.chunk_count,',
    '    })',
    'print(json.dumps(parsed))',
  ].join('\n');

  const rawOut = execFileSync(
    'python3',
    ['-c', pyScript, JSON.stringify(wireFrames.map(f => f.toString('hex')))],
    {
      env: {
        ...process.env,
        PYTHONPATH: [
          path.join(ainekioRoot, 'Master'),
          path.join(ainekioRoot, 'Slave/software'),
          ainekioRoot,
        ].join(':'),
      },
      encoding: 'utf8',
    },
  );
  const parsed = JSON.parse(rawOut.trim()) as Array<Record<string, any>>;
  assert.equal(parsed.length, 4);

  assert.equal(parsed[0]!.action_id, 'turn-inner-klc');
  assert.equal(parsed[0]!.format, 'kiolec_v2');
  assert.equal(parsed[0]!.pcm_len, 0);
  assert.equal(parsed[0]!.kiolec_hex, innerKlc.toString('hex'));
  assert.equal(parsed[0]!.duration_ms, kiolecDurationMs(innerKlc));

  assert.equal(parsed[1]!.action_id, 'turn-kokoro-pcm');
  assert.equal(parsed[1]!.format, 'pcm_s16le');
  assert.equal(parsed[1]!.pcm_len, kokoroPcm.length);
  assert.equal(parsed[1]!.kiolec_hex, '');
  assert.equal(parsed[1]!.utterance_id, 'exec-7:step:1:beat:0');

  assert.equal(parsed[2]!.action_id, 'turn-klc-c0');
  assert.equal(parsed[2]!.format, 'kiolec_v2');
  assert.equal(parsed[2]!.kiolec_hex, replyChunk0.toString('hex'));
  assert.equal(parsed[2]!.chunk_index, 0);
  assert.equal(parsed[2]!.chunk_count, 2);

  assert.equal(parsed[3]!.action_id, 'turn-klc-c1');
  assert.equal(parsed[3]!.format, 'kiolec_v2');
  assert.equal(parsed[3]!.kiolec_hex, replyChunk1.toString('hex'));
  assert.equal(parsed[3]!.chunk_index, 1);
  assert.equal(parsed[3]!.chunk_count, 2);
});
