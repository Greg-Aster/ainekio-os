import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-playback-duplex-'));
process.env.METAHUMAN_ROOT = root;
process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'fixture-duplex-token';

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();

const { handleTtsQueueDelivery } = await import('../api/handlers/tts-queue-stream.js');
const {
  handleEnvironmentBridgeObservation,
  handleEnvironmentBridgeStream,
} = await import('../api/handlers/environment-bridge.js');
const { getTTSQueueState, interruptTTSQueue } = await import('./delivery-queue.js');
const {
  getLocalTTSPlaybackSnapshot,
  resetLocalTTSPlaybackStateForTests,
} = await import('./local-playback-state.js');
const { getQueueManager } = await import('../queue/index.js');
const { setEnvironmentBridgeEnabled } = await import('../environment-interface/index.js');

after(() => {
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

function makeMicObservation(params: {
  id: string;
  sessionId: string;
  startedAtIso: string;
  endedAtIso: string;
  postedAtIso: string;
  transcript: string;
  channel?: string;
  perceptionEvent?: string;
}) {
  const durationMs = Math.max(20, Date.parse(params.endedAtIso) - Date.parse(params.startedAtIso));
  const audioMeta = {
    utteranceId: `utt-${params.id}`,
    robotId: 'ainekio-p4-e6ebe5',
    epoch: 1,
    startedAt: params.startedAtIso,
    endedAt: params.endedAtIso,
    durationMs,
    frameCount: Math.round(durationMs / 20),
    missingFrames: 0,
    wakeTriggered: false,
    truncated: false,
  };
  return {
    id: params.id,
    sessionId: params.sessionId,
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    timestamp: params.postedAtIso,
    capabilities: { actions: ['stop'] },
    metadata: {
      perceptionEvent: params.perceptionEvent ?? 'audio_utterance',
      audioUtteranceId: audioMeta.utteranceId,
    },
    text: [{
      id: `text-${params.id}`,
      source: 'player',
      text: params.transcript,
      timestamp: params.postedAtIso,
      channel: params.channel ?? 'microphone',
      metadata: audioMeta,
    }],
    state: {
      body: { robotId: 'ainekio-p4-e6ebe5', authenticated: true },
      ...(params.perceptionEvent === 'none' ? {} : { lastAudioUtterance: audioMeta }),
    },
  };
}

test('browser TTS playback_state suppresses echoed robot-mic utterances (including delayed STT arrival) while preserving genuine barge-in', async () => {
  resetLocalTTSPlaybackStateForTests();
  const username = 'duplex-owner';
  const sessionId = 'duplex-session-1';
  const ownerUser = { userId: username, username, role: 'owner' as const, isAuthenticated: true };

  const baseMs = Date.now() - 10_000;
  const playStartIso = new Date(baseMs).toISOString();
  const playEndIso = new Date(baseMs + 3_000).toISOString();

  // 1. Report browser Web Audio playback started via POST /api/tts-queue-delivery
  const startRes = await handleTtsQueueDelivery({
    method: 'POST',
    path: '/api/tts-queue-delivery',
    user: ownerUser,
    body: { action: 'playback_state', active: true, timestamp: playStartIso, requestId: 'tts-req-1' },
  } as any);
  assert.equal(startRes.status, 200);
  assert.equal((startRes.data as any).state, 'playing');
  assert.equal(getLocalTTSPlaybackSnapshot(username).active, true);

  // 2. Echoed utterance captured while browser is actively speaking -> dropped before beginTTSUserTurn or enqueue!
  const genBefore = getTTSQueueState(username).generation;
  const tasksBefore = getQueueManager().getAllTasks().length;
  const activeEchoRes = await handleEnvironmentBridgeObservation({
    body: makeMicObservation({
      id: 'obs-echo-active',
      sessionId,
      startedAtIso: new Date(baseMs + 200).toISOString(),
      endedAtIso: new Date(baseMs + 2_100).toISOString(),
      postedAtIso: new Date(baseMs + 2_600).toISOString(),
      transcript: 'However, looking at my current state...',
    }),
    headers: { authorization: 'Bearer fixture-duplex-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => username);
  assert.equal(activeEchoRes.status, 200);
  assert.equal((activeEchoRes.data as any).graphQueued, false);
  assert.equal((activeEchoRes.data as any).suppressed, true);
  assert.equal((activeEchoRes.data as any).reason, 'local_tts_echo');
  assert.equal(getTTSQueueState(username).generation, genBefore, 'Echoed browser speech must not self-interrupt TTS queue generation');
  assert.equal(getQueueManager().getAllTasks().length, tasksBefore, 'Echoed browser speech must not enqueue environment.observation');

  // 3. Browser Web Audio finishes at baseMs + 3_000; Whisper finishes transcribing an utterance captured inside [start, end + reverbTail] 4 seconds LATER
  const stopRes = await handleTtsQueueDelivery({
    method: 'POST',
    path: '/api/tts-queue-delivery',
    user: ownerUser,
    body: { action: 'playback_state', active: false, timestamp: playEndIso, requestId: 'tts-req-1' },
  } as any);
  assert.equal(stopRes.status, 200);
  assert.equal((stopRes.data as any).state, 'stopped');
  assert.equal(getLocalTTSPlaybackSnapshot(username).active, false);

  const delayedSttEchoRes = await handleEnvironmentBridgeObservation({
    body: makeMicObservation({
      id: 'obs-echo-delayed-stt',
      sessionId,
      startedAtIso: new Date(baseMs + 1_200).toISOString(),
      endedAtIso: new Date(baseMs + 3_500).toISOString(), // Within +650ms reverb tail of playEndIso (+3_000)
      postedAtIso: new Date(baseMs + 7_500).toISOString(), // Arrives 4.5s after playback ended due to Whisper latency
      transcript: 'camera ready for it so I did not catch what you said',
    }),
    headers: { authorization: 'Bearer fixture-duplex-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => username);
  assert.equal(delayedSttEchoRes.status, 200);
  assert.equal((delayedSttEchoRes.data as any).graphQueued, false);
  assert.equal((delayedSttEchoRes.data as any).suppressed, true);
  assert.equal((delayedSttEchoRes.data as any).reason, 'local_tts_echo');
  assert.equal(getQueueManager().getAllTasks().length, tasksBefore);

  // 4. Genuine human barge-in extending >= 900ms past playback end + reverb tail IS admitted at critical priority and DOES advance TTS generation
  const bargeInRes = await handleEnvironmentBridgeObservation({
    body: makeMicObservation({
      id: 'obs-genuine-barge-in',
      sessionId,
      startedAtIso: new Date(baseMs + 2_500).toISOString(),
      endedAtIso: new Date(baseMs + 5_200).toISOString(), // Extends 1550ms past playEnd (+3000) + tail (+650)
      postedAtIso: new Date(baseMs + 5_800).toISOString(),
      transcript: 'Hey stop talking and listen to me please',
    }),
    headers: { authorization: 'Bearer fixture-duplex-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => username);
  assert.equal(bargeInRes.status, 200);
  assert.equal((bargeInRes.data as any).graphQueued, true);
  const bargeTask = getQueueManager().getTask((bargeInRes.data as any).workId);
  assert.equal(bargeTask?.priority, 'critical');
  assert.ok(getTTSQueueState(username).generation > genBefore, 'Genuine human barge-in must advance TTS generation');

  // 5. Server-side interruptTTSQueue automatically clears any active local playback lease
  await handleTtsQueueDelivery({
    method: 'POST',
    path: '/api/tts-queue-delivery',
    user: ownerUser,
    body: { action: 'playback_state', active: true, timestamp: new Date().toISOString() },
  } as any);
  assert.equal(getLocalTTSPlaybackSnapshot(username).active, true);
  interruptTTSQueue(username, 'manual-stop', { advanceGeneration: true });
  assert.equal(getLocalTTSPlaybackSnapshot(username).active, false);
});

test('Environment Bridge SSE stream emits external-speech transitions and consumeActionStream forwards them', async () => {
  resetLocalTTSPlaybackStateForTests();
  setEnvironmentBridgeEnabled(true);
  const username = 'stream-duplex-owner';
  const sessionId = 'stream-duplex-session';
  const abortController = new AbortController();

  const streamRes = await handleEnvironmentBridgeStream({
    method: 'GET',
    path: '/api/environment-bridge/stream',
    query: { sessionId, limit: '8' },
    headers: { authorization: 'Bearer fixture-duplex-token' },
    signal: abortController.signal,
  } as any);
  assert.equal(streamRes.status, 200);
  assert.ok(streamRes.stream, 'Expected SSE async generator');

  const iterator = streamRes.stream![Symbol.asyncIterator]();
  const connectedChunk = await iterator.next();
  assert.match(String(connectedChunk.value), /event: connected/);

  // Trigger active: true and active: false playback transitions
  const ownerUser = { userId: username, username, role: 'owner' as const, isAuthenticated: true };
  const tStart = new Date().toISOString();
  await handleTtsQueueDelivery({
    method: 'POST',
    path: '/api/tts-queue-delivery',
    user: ownerUser,
    body: { action: 'playback_state', active: true, timestamp: tStart },
  } as any);
  const activeChunk = await iterator.next();
  assert.match(String(activeChunk.value), /event: external-speech/);

  const tStop = new Date(Date.now() + 1_250).toISOString();
  await handleTtsQueueDelivery({
    method: 'POST',
    path: '/api/tts-queue-delivery',
    user: ownerUser,
    body: { action: 'playback_state', active: false, timestamp: tStop },
  } as any);
  const inactiveChunk = await iterator.next();
  assert.match(String(inactiveChunk.value), /event: external-speech/);
  abortController.abort();

  const parseSseData = (rawChunk: string) => {
    const line = rawChunk.split('\n').find(entry => entry.startsWith('data:'));
    assert.ok(line, `Expected data line in SSE chunk: ${rawChunk}`);
    return JSON.parse(line!.slice('data:'.length).trim());
  };
  const activePayload = parseSseData(String(activeChunk.value));
  const inactivePayload = parseSseData(String(inactiveChunk.value));
  assert.equal(activePayload.sessionId, sessionId);
  assert.equal(activePayload.active, true);
  assert.equal(activePayload.source, 'browser-tts');
  assert.equal(inactivePayload.sessionId, sessionId);
  assert.equal(inactivePayload.active, false);
  assert.equal(typeof inactivePayload.durationMs, 'number');
});
