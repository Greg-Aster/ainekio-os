import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import type { TTSQueueItem } from '../../tts/delivery-queue.js';

const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-tts-routing-'));
process.env.METAHUMAN_ROOT = isolatedRoot;
process.env.MH_ENVIRONMENT_SPEECH_SPOOL = path.join(isolatedRoot, 'speech');

const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { deliverTTSOutput, TTSNode } = await import('./tts.node.js');
const { normalizeRobotSpeechText, prepareRobotSpeechChunks } = await import('../../tts/robot-speech.js');
const { KokoroService } = await import('../../tts/providers/kokoro-service.js');
const { getProfilePaths } = await import('../../storage/path-builder.js');
const {
  recordEnvironmentObservation,
  resolveEnvironmentSessionId,
  setEnvironmentBridgeEnabled,
} = await import('../../environment-interface/store.js');

after(() => {
  eventBus.disconnect();
  fs.rmSync(isolatedRoot, { recursive: true, force: true });
});

const request = {
  username: 'test-user',
  text: 'Hello from the robot.',
  mode: 'conversation' as const,
  source: 'environment-mode',
};

test('local speech keeps using the existing browser queue', async () => {
  let queued = 0;
  let rendered = 0;
  const result = await deliverTTSOutput(request, {
    getSettings: () => ({
      provider: 'kokoro',
      outputTarget: 'local',
      speechDisabled: false,
    }),
    queue: (_username, text, mode, source): TTSQueueItem => {
      queued += 1;
      return { id: 'tts-local', text, mode, source, timestamp: 1 };
    },
    renderRobot: async () => {
      rendered += 1;
      return { actionId: 'unexpected', requestId: 'unexpected', totalChunks: 1 };
    },
  });

  assert.deepEqual(result, {
    accepted: true,
    deliveryId: 'tts-local',
    route: 'local',
    reason: undefined,
  });
  assert.equal(queued, 1);
  assert.equal(rendered, 0);
});

test('the main speech disable state prevents local queue admission', async () => {
  let queued = 0;
  const result = await deliverTTSOutput(request, {
    getSettings: () => ({
      provider: 'kokoro',
      outputTarget: 'local',
      speechDisabled: true,
    }),
    queue: () => {
      queued += 1;
      return null;
    },
  });

  assert.equal(result.accepted, false);
  assert.equal(result.route, 'local');
  assert.match(result.reason || '', /disabled/i);
  assert.equal(queued, 0);
});

test('Environment Mode robot speech bypasses the browser queue exactly once', async () => {
  let queued = 0;
  let rendered = 0;
  const result = await deliverTTSOutput(request, {
    getSettings: () => ({
      provider: 'kokoro',
      outputTarget: 'robot',
      speechDisabled: false,
    }),
    queue: () => {
      queued += 1;
      return null;
    },
    createRequestId: () => 'tts-robot-test',
    renderRobot: async (options) => {
      rendered += 1;
      assert.equal(options.requestId, 'tts-robot-test');
      assert.equal(options.text, request.text);
      return {
        actionId: 'speech-action-1',
        requestId: options.requestId,
        totalChunks: 1,
      };
    },
  });

  assert.deepEqual(result, {
    accepted: true,
    deliveryId: 'speech-action-1',
    route: 'robot',
  });
  assert.equal(queued, 0);
  assert.equal(rendered, 1);
});

test('fast body speech uses the originating robot session through the existing renderer', async () => {
  let rendered = 0;
  const result = await deliverTTSOutput({ ...request, source: 'fast-body-event', sessionId: 'event-body' }, {
    getSettings: () => ({ provider: 'kokoro', outputTarget: 'robot', speechDisabled: false }),
    queue: () => { throw new Error('Body event speech must not enter the browser queue'); },
    renderRobot: async (options) => {
      rendered += 1;
      assert.equal(options.sessionId, 'event-body');
      assert.equal(options.text, request.text);
      return { actionId: 'body-event-speech', requestId: options.requestId, totalChunks: 1 };
    },
  });
  assert.equal(rendered, 1);
  assert.equal(result.accepted, true);
  assert.equal(result.deliveryId, 'body-event-speech');
});

test('the main speech disable state blocks server-owned robot synthesis', async () => {
  let queued = 0;
  let rendered = 0;
  const result = await deliverTTSOutput(request, {
    getSettings: () => ({
      provider: 'kokoro',
      outputTarget: 'robot',
      speechDisabled: true,
    }),
    queue: () => {
      queued += 1;
      return null;
    },
    renderRobot: async () => {
      rendered += 1;
      return { actionId: 'unexpected', requestId: 'unexpected', totalChunks: 1 };
    },
  });

  assert.equal(result.accepted, false);
  assert.equal(result.route, 'robot');
  assert.match(result.reason || '', /disabled/i);
  assert.equal(queued, 0);
  assert.equal(rendered, 0);
});

test('every workflow follows destination changes without a source or dialogue-mode override', async () => {
  for (const source of ['reflector', 'daydreamer', 'environment-mode', 'fast-body-event']) {
    for (const mode of ['inner', 'conversation'] as const) {
      let destination: 'local' | 'robot' = 'robot';
      let disabled = false;
      const deliveries: string[] = [];
      const dependencies = {
        getSettings: () => ({ provider: 'kokoro', outputTarget: destination, speechDisabled: disabled }),
        queue: (_username: string, text: string, deliveredMode: string, deliveredSource?: string): TTSQueueItem => {
          assert.equal(deliveredMode, mode);
          assert.equal(deliveredSource, source);
          deliveries.push('browser');
          return { id: 'browser-speech', text, mode, source, timestamp: 1 };
        },
        renderRobot: async (options: { text: string; requestId: string }) => {
          assert.equal(options.text, request.text);
          deliveries.push('body-control');
          return { actionId: 'robot-speech', requestId: options.requestId, totalChunks: 1 };
        },
      };
      const input = { ...request, source, mode };
      assert.equal((await deliverTTSOutput(input, dependencies)).route, 'robot');
      destination = 'local';
      assert.equal((await deliverTTSOutput(input, dependencies)).route, 'local');
      disabled = true;
      assert.equal((await deliverTTSOutput(input, dependencies)).accepted, false);
      destination = 'robot';
      assert.equal((await deliverTTSOutput(input, dependencies)).accepted, false);
      disabled = false;
      assert.equal((await deliverTTSOutput(input, dependencies)).route, 'robot');
      assert.deepEqual(deliveries, ['body-control', 'browser', 'body-control']);
    }
  }
});

test('a reflection stages speech through the same durable owner as conversation', async () => {
  const effects: any[] = [];
  const execution = {
    occurrenceId: 'reflection-tts',
    dispatch: (effect: unknown) => {
      effects.push(effect);
      return { effectId: 'reflection-delivery' };
    },
  } as NonNullable<Parameters<typeof deliverTTSOutput>[0]['execution']>;
  const result = await deliverTTSOutput({
    ...request, mode: 'inner', source: 'reflector', sessionId: 'origin-body', execution,
  }, {
    getSettings: () => ({ provider: 'kokoro', outputTarget: 'robot', speechDisabled: false }),
    queue: () => { throw new Error('Must not also enqueue browser playback'); },
    renderRobot: async () => { throw new Error('Durable work must own rendering'); },
  });
  assert.deepEqual(result, { accepted: true, route: 'robot', deliveryId: 'reflection-delivery' });
  assert.equal(effects.length, 1);
  assert.equal(effects[0].kind, 'coordinator_work');
  assert.equal(effects[0].payload.handler, 'tts.robot-speech');
  assert.equal(effects[0].payload.input.mode, 'inner');
  assert.equal(effects[0].payload.input.sessionId, 'origin-body');
  assert.equal(effects[0].payload.input.text, request.text);
  assert.equal(effects[0].payload.input.requestId, 'reflection-tts');
});

test('Body Control failure is reported without falling back to browser playback', async () => {
  const result = await deliverTTSOutput({ ...request, mode: 'inner', source: 'reflector' }, {
    getSettings: () => ({ provider: 'kokoro', outputTarget: 'robot', speechDisabled: false }),
    queue: () => { throw new Error('Must not substitute a different destination'); },
    renderRobot: async () => { throw new Error('Body Control disconnected'); },
  });
  assert.equal(result.accepted, false);
  assert.equal(result.route, 'robot');
  assert.equal(result.reason, 'Body Control disconnected');
});

test('server-owned robot speech strips non-speakable model formatting, emojis, and preserves snake_case words', async () => {
  assert.equal(
    normalizeRobotSpeechText('<think>hidden</think> **Hello** _dear_ [friend](https://example.com) 😊🤖!'),
    'Hello dear friend!',
  );
  assert.equal(
    normalizeRobotSpeechText('Check inspect_frame and target_point within 3 meters at 45 degrees 👍🏽.'),
    'Check inspect frame and target point within 3 meters at 45 degrees.',
  );
  assert.equal(normalizeRobotSpeechText('🤖 👍🏽 🇺🇸 1️⃣'), '');

  const emojiOnly = await deliverTTSOutput({
    ...request,
    text: '🤖 👍🏽 🎉',
    mode: 'conversation',
  }, {
    getSettings: () => ({ provider: 'kokoro', outputTarget: 'local', speechDisabled: false }),
    queue: () => { throw new Error('Emoji-only text must not enqueue TTS synthesis'); },
  });
  assert.equal(emojiOnly.accepted, false);
  assert.equal(emojiOnly.reason, 'Speech contains no speakable text');
});

test('Web Chat sessionId resolves to connected Environment Bridge speaker session in deliverTTSOutput and prepareRobotSpeechChunks', async () => {
  const now = new Date().toISOString();
  setEnvironmentBridgeEnabled(true);
  recordEnvironmentObservation({
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'ainekio-01',
    timestamp: now,
    capabilities: { actions: ['speak', 'sendText'] },
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-v2', speakerReady: true },
    },
  });

  const webChatSessionId = '1788301024970-qpj1h3';
  const effects: any[] = [];
  const execution = {
    occurrenceId: 'web-chat-tts',
    dispatch: (effect: unknown) => {
      effects.push(effect);
      return { effectId: 'web-chat-delivery' };
    },
  } as NonNullable<Parameters<typeof deliverTTSOutput>[0]['execution']>;

  const durableResult = await deliverTTSOutput({
    ...request,
    mode: 'conversation',
    sessionId: webChatSessionId,
    execution,
  }, {
    getSettings: () => ({ provider: 'kokoro', outputTarget: 'robot', speechDisabled: false }),
    queue: () => { throw new Error('Must not enqueue browser playback'); },
    renderRobot: async () => { throw new Error('Durable work must own rendering'); },
  });
  assert.deepEqual(durableResult, { accepted: true, route: 'robot', deliveryId: 'web-chat-delivery' });
  assert.equal(effects[0].payload.input.sessionId, 'ainekio-01');
  assert.equal(effects[0].payload.input.mode, 'conversation');

  let directSessionId: string | undefined;
  const directResult = await deliverTTSOutput({
    ...request,
    sessionId: 'conv-1788301024970-abc123',
  }, {
    getSettings: () => ({ provider: 'kokoro', outputTarget: 'robot', speechDisabled: false }),
    queue: () => { throw new Error('Must not enqueue browser playback'); },
    renderRobot: async (options) => {
      directSessionId = options.sessionId;
      return { actionId: 'direct-speech-1', requestId: options.requestId, totalChunks: 1 };
    },
  });
  assert.equal(directResult.accepted, true);
  assert.equal(directSessionId, 'ainekio-01');

  const voiceConfigPath = getProfilePaths('test-user').voiceConfig;
  fs.mkdirSync(path.dirname(voiceConfigPath), { recursive: true });
  fs.writeFileSync(voiceConfigPath, JSON.stringify({
    tts: {
      provider: 'kokoro',
      outputTarget: 'robot',
      speechDisabled: false,
      kokoro: { langCode: 'a', voice: 'af_heart', speed: 1, autoFallbackToPiper: false },
    },
    cache: { enabled: false, directory: path.join(isolatedRoot, 'cache') },
  }));

  const wav = Buffer.alloc(44 + 4800);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24_000, 24); wav.writeUInt32LE(48_000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);

  const synthesis = mock.method(KokoroService.prototype, 'synthesizeStream', async function* () {
    yield { index: 0, total: 1, text: 'Good morning!', audio: wav, isFinal: true, synthesisMs: 0, cacheHit: false };
  });
  try {
    const chunks = [];
    for await (const prepared of prepareRobotSpeechChunks({
      username: 'test-user',
      text: 'Good morning!',
      requestId: 'web-chat-req',
      mode: 'conversation',
      sessionId: webChatSessionId,
    })) {
      chunks.push(prepared);
    }
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0]!.action.sessionId, 'ainekio-01');
    assert.equal(chunks[0]!.action.metadata?.speechMode, 'conversation');
  } finally {
    synthesis.mock.restore();
  }
});

test('Kokoro AbortError rethrows directly without triggering Piper fallback', async () => {
  const { PiperService } = await import('../../tts/providers/piper-service.js');

  let piperCalled = false;
  const cacheConfig = { enabled: false, directory: path.join(isolatedRoot, 'cache'), maxSizeMB: 10 };
  const piper = new PiperService(
    {
      binary: '/nonexistent/piper',
      model: '/nonexistent/model.onnx',
      config: '/nonexistent/model.onnx.json',
      speakingRate: 1,
      outputFormat: 'wav',
    },
    cacheConfig,
  );
  const piperSpy = mock.method(piper, 'synthesize', async () => {
    piperCalled = true;
    return Buffer.alloc(44);
  });

  const kokoro = new KokoroService(
    {
      langCode: 'a',
      voice: 'af_heart',
      speed: 1,
      outputFormat: 'wav',
      useCustomVoicepack: false,
      customVoicepackPath: '',
      autoFallbackToPiper: true,
    },
    cacheConfig,
    piper,
  );

  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  controller.abort(new DOMException('TTS generation aborted', 'AbortError'));
  globalThis.fetch = async () => {
    throw new DOMException('TTS generation aborted', 'AbortError');
  };
  try {
    await assert.rejects(
      () => kokoro.synthesize('Thinking aloud.', { signal: controller.signal, requestId: 'abort-test-1' }),
      { name: 'AbortError' },
    );
    assert.equal(piperCalled, false, 'Aborted Kokoro synthesis must never fall back to Piper');
  } finally {
    globalThis.fetch = originalFetch;
    piperSpy.mock.restore();
  }
});

test('deliverTTSOutput forwards mode and signal to renderRobot', async () => {
  const controller = new AbortController();
  let receivedMode: string | undefined;
  let receivedSignal: AbortSignal | undefined;
  const result = await deliverTTSOutput({
    ...request,
    mode: 'inner',
    signal: controller.signal,
  }, {
    getSettings: () => ({ provider: 'kokoro', outputTarget: 'robot', speechDisabled: false }),
    renderRobot: async (options) => {
      receivedMode = options.mode;
      receivedSignal = options.signal;
      return { actionId: 'robot-inner-1', requestId: options.requestId, totalChunks: 1 };
    },
  });
  assert.equal(result.accepted, true);
  assert.equal(receivedMode, 'inner');
  assert.equal(receivedSignal, controller.signal);
});

test('TTSNode rejects guest users, reports true queued booleans, and does not fall back to generic text when conversation was rejected', async () => {
  const guestResult = await TTSNode.execute({ conversation: 'Hello' }, { username: 'guest' }, {});
  assert.equal(guestResult.queued, false);

  // Configure speechDisabled: true so conversation delivery is rejected
  const voiceConfigPath = getProfilePaths('reject-user').voiceConfig;
  fs.mkdirSync(path.dirname(voiceConfigPath), { recursive: true });
  fs.writeFileSync(voiceConfigPath, JSON.stringify({
    tts: { provider: 'kokoro', outputTarget: 'local', speechDisabled: true },
  }));

  const rejected = await TTSNode.execute(
    { conversation: 'Primary reply.', text: 'Fallback text.' },
    { username: 'reject-user' },
    {},
  );
  assert.equal(rejected.queued, false);
  assert.equal(rejected.conversationQueued, false);
  assert.equal(rejected.innerQueued, false);
  assert.equal(rejected.text, '');
});

test('resolveEnvironmentSessionId rejects stale disconnected sessions when requireConnected is true', () => {
  const staleTimestamp = new Date(Date.now() - 120_000).toISOString();
  recordEnvironmentObservation({
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'stale-robot-session',
    timestamp: staleTimestamp,
    capabilities: { actions: ['speak'] },
    state: { adapterConnected: false },
  });
  assert.equal(
    resolveEnvironmentSessionId('stale-robot-session', { fallbackToConnected: false, requireConnected: true }),
    '',
  );
});

test('formatSpeakableThought delegates to canonical normalizeSpeechText so snake_case tokens become spaced words', async () => {
  await import('../index.js');
  const { formatSpeakableThought } = await import('../environment/embodied-tool-dispatch.node.js');

  const d31aThought = 'Live camera view shows a clock ahead in sector 0 (top_affordance inspect:27016f:4).';
  const normalized = formatSpeakableThought(d31aThought);
  assert.equal(normalized.includes('top affordance'), true);
  assert.equal(normalized.includes('topaffordance'), false);
  assert.equal(normalized, 'Live camera view shows a clock ahead in sector 0 (top affordance inspect:27016f:4).');

  const richThought = '<think>> **Check** _carefully_ inspect_frame and ~~old~~ `mark_inspected_track_id` {"capture_photo":true} [camera](https://example.com) 🤖.</think>';
  assert.equal(
    formatSpeakableThought(richThought),
    'Check carefully inspect frame and old mark inspected track id camera.',
  );

  assert.equal(formatSpeakableThought('🤖 👍🏽'), '');
});

test('TTSNode muted property non-destructively silences innerDialogue and conversation without dispatching effects, while unmuted delivers normally', async () => {
  assert.equal(TTSNode.properties?.muted, false);
  assert.equal(TTSNode.propertySchemas?.muted?.type, 'boolean');
  assert.equal(TTSNode.propertySchemas?.muted?.default, false);

  const localUser = 'muted-local-user';
  const localVoiceConfig = getProfilePaths(localUser).voiceConfig;
  fs.mkdirSync(path.dirname(localVoiceConfig), { recursive: true });
  fs.writeFileSync(localVoiceConfig, JSON.stringify({
    tts: { provider: 'kokoro', outputTarget: 'local', speechDisabled: false },
  }));

  const robotUser = 'muted-robot-user';
  const robotVoiceConfig = getProfilePaths(robotUser).voiceConfig;
  fs.mkdirSync(path.dirname(robotVoiceConfig), { recursive: true });
  fs.writeFileSync(robotVoiceConfig, JSON.stringify({
    tts: { provider: 'kokoro', outputTarget: 'robot', speechDisabled: false },
  }));

  setEnvironmentBridgeEnabled(true);
  recordEnvironmentObservation({
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'muted-robot-session',
    timestamp: new Date().toISOString(),
    capabilities: { actions: ['speak'] },
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-v2', speakerReady: true },
    },
  });

  const makeExec = (effects: any[]) => ({
    occurrenceId: 'occ-muted-test',
    dispatch: (effect: unknown) => {
      effects.push(effect);
      return { effectId: `eff-${effects.length}` };
    },
  });

  for (const [username, expectedKind] of [
    [localUser, 'local_tts'],
    [robotUser, 'coordinator_work'],
  ] as const) {
    for (const inputs of [
      { innerDialogue: 'Internal thought to keep silent.', sessionId: 'muted-robot-session' },
      { conversation: 'Outward reply to keep silent.', sessionId: 'muted-robot-session' },
    ]) {
      const mutedEffects: any[] = [];
      const mutedResult = await TTSNode.execute(
        inputs,
        { username, graphExecution: makeExec(mutedEffects) } as any,
        { source: 'environment-mode-inner', defaultMode: 'inner', muted: true },
      );
      assert.deepEqual(mutedResult, {
        queued: false,
        itemId: '',
        text: '',
        conversationQueued: false,
        innerQueued: false,
        reason: 'TTS node is muted',
      });
      assert.equal(mutedEffects.length, 0, 'Muted TTSNode must dispatch zero local_tts or tts.robot-speech effects');

      for (const unmutedProps of [
        { source: 'environment-mode-inner', defaultMode: 'inner', muted: false },
        { source: 'environment-mode-inner', defaultMode: 'inner' },
      ]) {
        const unmutedEffects: any[] = [];
        const unmutedResult = await TTSNode.execute(
          inputs,
          { username, graphExecution: makeExec(unmutedEffects) } as any,
          unmutedProps,
        );
        assert.equal(unmutedResult.queued, true);
        assert.equal(unmutedEffects.length, 1);
        assert.equal(unmutedEffects[0].kind, expectedKind);
        if (expectedKind === 'coordinator_work') {
          assert.equal(unmutedEffects[0].payload.handler, 'tts.robot-speech');
        }
      }
    }
  }
});

test('durable deliverTTSOutput declines cleanly instead of crashing graph execution when robot speaker is not ready', async () => {
  setEnvironmentBridgeEnabled(true);
  recordEnvironmentObservation({
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'ainekio-01',
    timestamp: new Date().toISOString(),
    capabilities: { actions: ['speak', 'sendText'] },
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-v2', speakerReady: false },
    },
  });
  setEnvironmentBridgeEnabled(false);

  const effects: any[] = [];
  const execution = {
    occurrenceId: 'disconnected-speaker-tts',
    dispatch: (effect: unknown) => {
      effects.push(effect);
      return { effectId: 'unexpected-effect' };
    },
  } as NonNullable<Parameters<typeof deliverTTSOutput>[0]['execution']>;

  const result = await deliverTTSOutput({
    ...request,
    mode: 'conversation',
    sessionId: '1788301024970-qpj1h3',
    execution,
  }, {
    getSettings: () => ({ provider: 'kokoro', outputTarget: 'robot', speechDisabled: false }),
    queue: () => { throw new Error('Must not fall back to browser playback'); },
    renderRobot: async () => { throw new Error('Must not render when speaker is unavailable'); },
  });

  assert.deepEqual(result, {
    accepted: false,
    deliveryId: '',
    route: 'robot',
    reason: 'The Environment Bridge robot speaker is not ready',
  });
  assert.equal(effects.length, 0);
});

test('TTSNode and prepareRobotSpeechChunks route kiolec robot speech with Layer-3 affect, innerMode, markdown sanitization, and zero disk spool files', async () => {
  const { decodeKiolec, decodeKiolecBase64, KIOLEC_FLAG_AFFECT_ACTIVE, KIOLEC_FLAG_INNER_MODE } = await import('../../tts/tts.js');
  const { prepareEnvironmentCommand } = await import('../../environment-interface/store.js');

  setEnvironmentBridgeEnabled(true);
  recordEnvironmentObservation({
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'kiolec-body-01',
    timestamp: new Date().toISOString(),
    capabilities: { actions: ['speak', 'sendText'] },
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-v2', speakerReady: true },
    },
  });

  const kiolecUser = 'kiolec-robot-user';
  const voiceConfigPath = getProfilePaths(kiolecUser).voiceConfig;
  fs.mkdirSync(path.dirname(voiceConfigPath), { recursive: true });
  fs.writeFileSync(voiceConfigPath, JSON.stringify({
    tts: {
      provider: 'kiolec',
      outputTarget: 'robot',
      speechDisabled: false,
      kiolec: { rootMidiQ2: 88, tempoScaleQ6: 64, warmthTiltQ7: 64, affectModulation: true },
    },
    cache: { enabled: false, directory: path.join(isolatedRoot, 'cache') },
  }));

  const effects: any[] = [];
  const execution = {
    occurrenceId: 'kiolec-inner-occ',
    dispatch: (effect: unknown) => {
      effects.push(effect);
      return { effectId: 'kiolec-effect-1' };
    },
  } as NonNullable<Parameters<typeof deliverTTSOutput>[0]['execution']>;

  const delivery = await deliverTTSOutput({
    username: kiolecUser,
    text: '<think>secret reasoning</think> **Quiet** `melodic` thought!',
    mode: 'inner',
    source: 'environment-mode-inner',
    sessionId: 'kiolec-body-01',
    execution,
  }, {
    getAffect: () => ({ valence: 0.4, arousal: 0.6, socialWarmth: 0.8, restlessness: 0.2, cognitiveLoad: 0.3 }),
  });

  assert.deepEqual(delivery, { accepted: true, deliveryId: 'kiolec-effect-1', route: 'robot' });
  assert.equal(effects.length, 1);
  const workInput = effects[0].payload.input;
  assert.equal(workInput.innerMode, true);
  assert.deepEqual(workInput.affect, {
    valence: 0.4,
    arousal: 0.6,
    socialWarmth: 0.8,
    restlessness: 0.2,
    cognitiveLoad: 0.3,
  });

  const spoolDir = process.env.MH_ENVIRONMENT_SPEECH_SPOOL!;
  const beforeFiles = fs.existsSync(spoolDir) ? fs.readdirSync(spoolDir) : [];
  const preparedChunks = [];
  for await (const prepared of prepareRobotSpeechChunks({
    ...workInput,
    username: kiolecUser,
  })) {
    preparedChunks.push(prepared);
  }
  const afterFiles = fs.existsSync(spoolDir) ? fs.readdirSync(spoolDir) : [];
  assert.deepEqual(afterFiles, beforeFiles, 'kiolec robot speech must write zero files to logs/run/environment-speech');
  assert.equal(preparedChunks.length, 1);

  const action = preparedChunks[0]!.action;
  // Passes environment-interface/action-dispatch.ts validation without touching environment-interface
  const command = prepareEnvironmentCommand(action, {
    allowedActions: ['speak'],
    source: 'system',
    username: kiolecUser,
  });
  assert.equal(command.input.type, 'speak');
  assert.equal(action.metadata?.speechFormat, 'kiolec_v2');
  const rawKlc = decodeKiolecBase64(String(action.metadata?.speechKiolecBase64));
  const decoded = decodeKiolec(rawKlc);
  assert.equal(decoded.text, 'Quiet melodic thought!');
  assert.equal(decoded.header.flags, KIOLEC_FLAG_AFFECT_ACTIVE | KIOLEC_FLAG_INNER_MODE);
});

test('split innerProvider (provider=kokoro, innerProvider=kiolec) and all-kiolec (provider=kiolec, innerProvider=same) route conversation vs inner robot speech and preserve muted inner suppression', async () => {
  const {
    KIOLEC_FLAG_INNER_MODE,
    decodeKiolec,
    decodeKiolecBase64,
    resolveEffectiveTTSProvider,
    ttsSettingsRequireExternalDaemon,
  } = await import('../../tts/tts.js');
  const { claimRobotSpeech } = await import('../../tts/robot-audio.js');

  assert.equal(resolveEffectiveTTSProvider({ provider: 'kokoro', innerProvider: 'kiolec' }, 'conversation'), 'kokoro');
  assert.equal(resolveEffectiveTTSProvider({ provider: 'kokoro', innerProvider: 'kiolec' }, 'inner'), 'kiolec');
  assert.equal(resolveEffectiveTTSProvider({ provider: 'kiolec', innerProvider: 'same' }, 'inner'), 'kiolec');
  assert.equal(ttsSettingsRequireExternalDaemon({ provider: 'kokoro', innerProvider: 'kiolec' }, 'kokoro'), true);
  assert.equal(ttsSettingsRequireExternalDaemon({ provider: 'kiolec', innerProvider: 'kokoro' }, 'kokoro'), true);
  assert.equal(ttsSettingsRequireExternalDaemon({ provider: 'kiolec', innerProvider: 'same' }, 'kokoro'), false);

  setEnvironmentBridgeEnabled(true);
  recordEnvironmentObservation({
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'split-mode-body',
    timestamp: new Date().toISOString(),
    capabilities: { actions: ['speak', 'sendText'] },
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-v2', speakerReady: true },
    },
  });

  // 1. Split configuration: conversation -> Kokoro pcm_s16le; unmuted inner -> Kiolec kiolec_v2 (innerMode=true); muted inner -> suppressed
  const splitUser = 'split-mode-robot-user';
  const splitCfgPath = getProfilePaths(splitUser).voiceConfig;
  fs.mkdirSync(path.dirname(splitCfgPath), { recursive: true });
  fs.writeFileSync(splitCfgPath, JSON.stringify({
    tts: {
      provider: 'kokoro',
      innerProvider: 'kiolec',
      outputTarget: 'robot',
      speechDisabled: false,
      kokoro: { langCode: 'a', voice: 'af_heart', speed: 1, autoFallbackToPiper: false },
      kiolec: { rootMidiQ2: 88, tempoScaleQ6: 64, warmthTiltQ7: 64, affectModulation: true },
    },
    cache: { enabled: false, directory: path.join(isolatedRoot, 'cache') },
  }));

  const wav = Buffer.alloc(44 + 960);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24_000, 24); wav.writeUInt32LE(48_000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);

  let kokoroCalls = 0;
  const kokoroSpy = mock.method(KokoroService.prototype, 'synthesizeStream', async function* () {
    kokoroCalls += 1;
    yield { index: 0, total: 1, text: 'Outward spoken reply.', audio: wav, isFinal: true, synthesisMs: 0, cacheHit: false };
  });

  try {
    // Muted inner TTSNode suppresses cleanly with zero effects when speakInnerDialogue is false (default)
    const mutedEffects: any[] = [];
    const mutedRes = await TTSNode.execute(
      { innerDialogue: 'Silent inner thought.', sessionId: 'split-mode-body' },
      {
        username: splitUser,
        graphExecution: { occurrenceId: 'split-muted', dispatch: (e: unknown) => { mutedEffects.push(e); return { effectId: 'x' }; } },
      } as any,
      { source: 'environment-mode-inner', defaultMode: 'inner', muted: true },
    );
    assert.equal(mutedRes.queued, false);
    assert.equal(mutedEffects.length, 0);

    // Enabling speakInnerDialogue: true in voice.json unmutes defaultMode='inner' (muted: true) without editing graph JSON,
    // while keeping muted defaultMode='conversation' nodes muted.
    fs.writeFileSync(splitCfgPath, JSON.stringify({
      tts: {
        provider: 'kokoro',
        innerProvider: 'kiolec',
        speakInnerDialogue: true,
        outputTarget: 'robot',
        speechDisabled: false,
        kokoro: { langCode: 'a', voice: 'af_heart', speed: 1, autoFallbackToPiper: false },
        kiolec: { rootMidiQ2: 100, tempoScaleQ6: 46, warmthTiltQ7: 70, affectModulation: true },
      },
      cache: { enabled: false, directory: path.join(isolatedRoot, 'cache') },
    }));
    const unmutedViaSettingEffects: any[] = [];
    const unmutedViaSettingRes = await TTSNode.execute(
      { innerDialogue: 'Audible via speakInnerDialogue setting!', sessionId: 'split-mode-body' },
      {
        username: splitUser,
        graphExecution: {
          occurrenceId: 'split-setting-unmuted',
          dispatch: (e: unknown) => { unmutedViaSettingEffects.push(e); return { effectId: 'eff-setting-1' }; },
        },
      } as any,
      { source: 'environment-mode-inner', defaultMode: 'inner', muted: true },
    );
    assert.equal(unmutedViaSettingRes.queued, true);
    assert.equal(unmutedViaSettingRes.innerQueued, true);
    assert.equal(unmutedViaSettingEffects.length, 1);
    assert.equal(unmutedViaSettingEffects[0].payload.input.innerMode, true);

    const stillMutedConvRes = await TTSNode.execute(
      { conversation: 'Explicitly muted conversation node.', sessionId: 'split-mode-body' },
      {
        username: splitUser,
        graphExecution: { occurrenceId: 'conv-muted', dispatch: () => ({ effectId: 'x' }) },
      } as any,
      { source: 'environment-mode', defaultMode: 'conversation', muted: true },
    );
    assert.equal(stillMutedConvRes.queued, false, 'speakInnerDialogue must never override muted conversation nodes');

    // Outward conversation -> Kokoro pcm_s16le
    const convChunks = [];
    for await (const chunk of prepareRobotSpeechChunks({
      username: splitUser,
      text: 'Outward spoken reply.',
      requestId: 'split-conv-req',
      mode: 'conversation',
      sessionId: 'split-mode-body',
    })) {
      convChunks.push(chunk);
    }
    assert.equal(kokoroCalls, 1);
    assert.equal(convChunks.length, 1);
    assert.equal(convChunks[0]!.action.metadata?.speechFormat, 'pcm_s16le');
    const claimedPcm = claimRobotSpeech(convChunks[0]!.action.speechArtifactId!);
    assert.equal(claimedPcm?.format, 'pcm_s16le');

    // Unmuted inner -> Kiolec kiolec_v2 (innerMode=true) WITHOUT calling Kokoro
    const innerEffects: any[] = [];
    const innerNodeRes = await TTSNode.execute(
      { innerDialogue: 'Audible melodic inner reflection!', sessionId: 'split-mode-body' },
      {
        username: splitUser,
        graphExecution: { occurrenceId: 'split-inner-occ', dispatch: (e: unknown) => { innerEffects.push(e); return { effectId: 'split-inner-eff' }; } },
      } as any,
      { source: 'environment-mode-inner', defaultMode: 'inner', muted: false },
    );
    assert.equal(innerNodeRes.queued, true);
    assert.equal(innerNodeRes.innerQueued, true);
    assert.equal(innerEffects[0].payload.input.innerMode, true);
    assert.ok(innerEffects[0].payload.input.affect, 'Split innerProvider=kiolec must attach Layer-3 affect scalars for inner mode');

    const innerChunks = [];
    for await (const chunk of prepareRobotSpeechChunks({
      ...innerEffects[0].payload.input,
      username: splitUser,
    })) {
      innerChunks.push(chunk);
    }
    assert.equal(kokoroCalls, 1, 'Inner Kiolec synthesis must not touch Kokoro');
    assert.equal(innerChunks.length, 1);
    assert.equal(innerChunks[0]!.action.metadata?.speechFormat, 'kiolec_v2');
    const innerDecoded = decodeKiolec(decodeKiolecBase64(String(innerChunks[0]!.action.metadata?.speechKiolecBase64)));
    assert.equal(innerDecoded.text, 'Audible melodic inner reflection!');
    assert.notEqual(innerDecoded.header.flags & KIOLEC_FLAG_INNER_MODE, 0);
  } finally {
    kokoroSpy.mock.restore();
  }

  // 2. All-Kiolec configuration: provider=kiolec, innerProvider=same -> both modes dispatch kiolec_v2 with innerMode false vs true
  const allKiolecUser = 'all-kiolec-robot-user';
  const allKiolecCfgPath = getProfilePaths(allKiolecUser).voiceConfig;
  fs.mkdirSync(path.dirname(allKiolecCfgPath), { recursive: true });
  fs.writeFileSync(allKiolecCfgPath, JSON.stringify({
    tts: {
      provider: 'kiolec',
      innerProvider: 'same',
      outputTarget: 'robot',
      speechDisabled: false,
      kiolec: { rootMidiQ2: 88, tempoScaleQ6: 64, warmthTiltQ7: 64, affectModulation: false },
    },
    cache: { enabled: false, directory: path.join(isolatedRoot, 'cache') },
  }));

  const [outwardAllKlc] = await (async () => {
    const out = [];
    for await (const c of prepareRobotSpeechChunks({
      username: allKiolecUser, text: 'Outward Kiolec.', requestId: 'all-klc-conv', mode: 'conversation', sessionId: 'split-mode-body',
    })) out.push(c);
    return out;
  })();
  const [innerAllKlc] = await (async () => {
    const out = [];
    for await (const c of prepareRobotSpeechChunks({
      username: allKiolecUser, text: 'Inner Kiolec.', requestId: 'all-klc-inner', mode: 'inner', sessionId: 'split-mode-body',
    })) out.push(c);
    return out;
  })();
  const outwardHdr = decodeKiolec(decodeKiolecBase64(String(outwardAllKlc!.action.metadata?.speechKiolecBase64))).header;
  const innerHdr = decodeKiolec(decodeKiolecBase64(String(innerAllKlc!.action.metadata?.speechKiolecBase64))).header;
  assert.equal(outwardHdr.flags & KIOLEC_FLAG_INNER_MODE, 0);
  assert.notEqual(innerHdr.flags & KIOLEC_FLAG_INNER_MODE, 0);
});

test('per-feature overrides unmute or mute individual cognitive graph nodes and apply robot mix balance', async () => {
  const { claimRobotSpeech } = await import('../../tts/robot-audio.js');
  const featureUser = 'feature-robot-mix-user';
  const cfgPath = getProfilePaths(featureUser).voiceConfig;
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });

  setEnvironmentBridgeEnabled(true);
  recordEnvironmentObservation({
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'feature-mix-body',
    timestamp: new Date().toISOString(),
    capabilities: { actions: ['speak'] },
    state: { body: { authenticated: true, speakerReady: true, activeFace: 'happy' } },
  });

  // speakInnerDialogue=false globally, dreamer='kiolec' (explicitly unmuted), curiosity='muted', kiolecPercent=50 (attenuated PCM)
  fs.writeFileSync(cfgPath, JSON.stringify({
    tts: {
      provider: 'kokoro',
      innerProvider: 'same',
      speakInnerDialogue: false,
      featureProviders: {
        dreamer: 'kiolec',
        curiosity: 'muted',
      },
      volume: {
        masterPercent: 100,
        robotPercent: 80,
        kokoroPercent: 100,
        kiolecPercent: 50,
        piperPercent: 100,
        innerPercent: 100,
      },
      outputTarget: 'robot',
      speechDisabled: false,
      kiolec: { rootMidiQ2: 100, tempoScaleQ6: 64, warmthTiltQ7: 70, affectModulation: false },
    },
    cache: { enabled: false, directory: path.join(isolatedRoot, 'cache') },
  }));

  // 1. Default-muted dreamer node unmutes because featureProviders.dreamer === 'kiolec'
  const dreamEffects: any[] = [];
  const dreamRes = await TTSNode.execute(
    { innerDialogue: 'Dreaming of cyan floorboards.', sessionId: 'feature-mix-body' },
    {
      username: featureUser,
      graphExecution: { occurrenceId: 'dream-occ', dispatch: (e: unknown) => { dreamEffects.push(e); return { effectId: 'dream-eff' }; } },
    } as any,
    { source: 'dreamer', defaultMode: 'inner', muted: true },
  );
  assert.equal(dreamRes.queued, true);
  assert.equal(dreamEffects.length, 1);
  assert.equal(dreamEffects[0].payload.input.source, 'dreamer');

  // Preparing robot speech chunks for attenuated Kiolec (kiolecPercent=50, robotPercent=80 -> 40%) yields scaled pcm_s16le
  const dreamChunks = [];
  for await (const chunk of prepareRobotSpeechChunks({
    ...dreamEffects[0].payload.input,
    username: featureUser,
  })) {
    dreamChunks.push(chunk);
  }
  assert.equal(dreamChunks.length, 1);
  assert.equal(dreamChunks[0]!.action.metadata?.speechFormat, 'pcm_s16le');
  const claimed = claimRobotSpeech(String(dreamChunks[0]!.action.speechArtifactId));
  assert.ok(claimed && claimed.pcm.length > 0 && claimed.pcm.length % 640 === 0);

  // 2. Default-muted reflector node stays muted because featureProviders.reflector is not overridden and speakInnerDialogue=false
  const reflRes = await TTSNode.execute(
    { innerDialogue: 'Silent reflection.', sessionId: 'feature-mix-body' },
    { username: featureUser } as any,
    { source: 'reflector', defaultMode: 'inner', muted: true },
  );
  assert.equal(reflRes.queued, false);

  // 3. Default-unmuted outward curiosity node is muted because featureProviders.curiosity === 'muted'
  const curRes = await TTSNode.execute(
    { conversation: 'Muted curiosity question?', sessionId: 'feature-mix-body' },
    { username: featureUser } as any,
    { source: 'curiosity', defaultMode: 'conversation', muted: false },
  );
  assert.equal(curRes.queued, false);
});
