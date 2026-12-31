import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-tts-config-'));
process.env.METAHUMAN_ROOT = root;
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);
const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { getProfilePaths, registerProfileStorageConfigGetter, systemPaths } = await import('../storage/path-builder.js');
const { initializeEncryption, lockProfile, unlockProfile } = await import('../security/encryption.js');
const { getProfileStorageConfig } = await import('../auth/users.js');
const { storageClient } = await import('../storage/storage-client.js');
const { withUserContext } = await import('../storage/context.js');
const {
  clearTTSCache,
  computeBrowserSpeechGain,
  computeRobotSpeechVolume,
  createTTSService,
  generateSpeech,
  getTTSStatus,
  mixWAVBuffers,
  resolveFeatureTTSRoute,
  ttsSettingsRequireExternalDaemon,
} = await import('./tts.js');
const { PiperService } = await import('./providers/piper-service.js');
const { handleTtsGenerate } = await import('../api/handlers/tts.js');
const { handleTtsStream } = await import('../api/handlers/tts-stream.js');
const { handleGetVoiceSettings, handleSaveVoiceSettings } = await import('../api/handlers/voice-settings.js');
await import('./kiolec.spec.js');
const originalFetch = globalThis.fetch;
const globalFile = path.join(root, 'etc', 'voice.json');
const requests: Array<Record<string, unknown>> = [];

function voiceConfig(voice = 'af_heart', speed = 1) {
  return {
    tts: { provider: 'kokoro', kokoro: {
      langCode: 'a', voice, speed, useCustomVoicepack: false,
      customVoicepackPath: '{PROFILE_DIR}/out/voices/custom.pt',
      autoFallbackToPiper: false, outputFormat: 'wav',
    } },
    cache: { enabled: false, directory: '{PROFILE_DIR}/out/voice-cache', maxSizeMB: 10 },
  };
}

function writeProfile(username: string, config: unknown) {
  const file = getProfilePaths(username).voiceConfig;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config));
  return file;
}

beforeEach(() => {
  fs.rmSync(path.join(root, 'profiles'), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(globalFile), { recursive: true });
  fs.rmSync(globalFile, { force: true });
  requests.length = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/health')) return Response.json({ status: 'ok' });
    if (String(url).endsWith('/synthesize')) {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(Buffer.from('synthetic-audio'));
    }
    throw new Error(`Unexpected request: ${url}`);
  };
});
afterEach(() => { globalThis.fetch = originalFetch; });
after(() => { eventBus.disconnect(); fs.rmSync(root, { recursive: true, force: true }); });

test('batch and streaming use profile settings without a global voice file', async () => {
  const file = writeProfile('fixture', voiceConfig('am_adam', 0.9));
  const before = fs.readFileSync(file, 'utf8');
  const audio = await generateSpeech('Synthetic greeting.', { username: 'fixture' });
  assert.equal(audio.toString(), 'synthetic-audio');
  const chunks = [];
  for await (const chunk of createTTSService('kokoro', 'fixture').synthesizeStream('Synthetic stream.')) chunks.push(chunk);
  assert.equal(chunks.length, 1);
  assert(requests.every(request => request.voice === 'am_adam' && request.speed === 0.9));
  assert.equal(fs.existsSync(globalFile), false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('existing global defaults merge with profile overrides and are reread after edits', async () => {
  fs.writeFileSync(globalFile, JSON.stringify(voiceConfig('af_heart', 1)));
  writeProfile('fixture', { tts: { kokoro: { voice: 'am_adam' } } });
  await generateSpeech('First read.', { username: 'fixture' });
  assert.equal(requests[0].voice, 'am_adam');
  assert.equal(requests[0].speed, 1);
  fs.writeFileSync(globalFile, JSON.stringify(voiceConfig('af_heart', 0.8)));
  writeProfile('fixture', { tts: { kokoro: { voice: 'bf_emma' } } });
  await generateSpeech('Second read.', { username: 'fixture' });
  assert.equal(requests[1].voice, 'bf_emma');
  assert.equal(requests[1].speed, 0.8);
});

test('concurrent profile contexts retain their own voice and cache paths', async () => {
  for (const [username, voice] of [['first', 'am_adam'], ['second', 'bf_emma']]) {
    const config = voiceConfig(voice);
    config.cache.enabled = true;
    writeProfile(username, config);
  }
  await Promise.all(['first', 'second'].map(username => withUserContext(
    { userId: username, username, role: 'owner' },
    () => generateSpeech('Same synthetic text.'),
  )));
  assert.deepEqual(new Set(requests.map(request => request.voice)), new Set(['am_adam', 'bf_emma']));
  for (const username of ['first', 'second']) {
    const cache = path.join(getProfilePaths(username).root, 'out', 'voice-cache');
    assert.equal(fs.readdirSync(cache).filter(file => file.endsWith('.wav')).length, 1);
  }
});

test('malformed profile settings fail visibly instead of using another voice', async () => {
  fs.writeFileSync(globalFile, JSON.stringify(voiceConfig()));
  const file = writeProfile('broken', voiceConfig());
  fs.writeFileSync(file, '{invalid');
  await assert.rejects(generateSpeech('Must not synthesize.', { username: 'broken' }), /voice configuration|JSON/i);
  const response = await handleTtsStream({ method: 'POST', body: { text: 'Must not synthesize.' },
    user: { username: 'broken', isAuthenticated: true, role: 'owner' } } as any);
  assert.equal(response.status, 500);
  assert.match(String(response.error), /voice configuration|JSON/i);
  assert.equal(requests.length, 0);
});

test('absent or incomplete settings report a configuration error before inference', async () => {
  await assert.rejects(generateSpeech('Missing.', { username: 'missing' }), /[Vv]oice configuration/);
  writeProfile('incomplete', { tts: { provider: 'kokoro' } });
  await assert.rejects(generateSpeech('Incomplete.', { username: 'incomplete' }), /[Vv]oice configuration/);
  assert.equal(requests.length, 0);
});

for (const provider of ['kitten', 'gpt-sovits', 'rvc']) {
  test(`retired ${provider} selections report unsupported instead of synthesizing another voice`, async () => {
    writeProfile('retired-provider', voiceConfig());
    await assert.rejects(generateSpeech('Do not substitute this voice.', {
      username: 'retired-provider', provider: provider as any,
    }), new RegExp(`Unsupported TTS provider: ${provider}`));
    const legacy = voiceConfig();
    legacy.tts.provider = provider;
    const stored = writeProfile('retired-provider', legacy);
    const before = fs.readFileSync(stored, 'utf8');
    await assert.rejects(generateSpeech('Do not substitute the configured voice.', {
      username: 'retired-provider',
    }), new RegExp(`Unsupported TTS provider: ${provider}`));
    assert.equal(fs.readFileSync(stored, 'utf8'), before, 'retirement does not rewrite saved profile preferences');
    assert.equal(requests.length, 0);
  });
}

test('explicit username overrides ambient userContext and never shares root voice-cache', async () => {
  const globalCfg = voiceConfig('af_heart', 1);
  globalCfg.cache = { enabled: true, directory: './out/voice-cache', maxSizeMB: 10 };
  fs.writeFileSync(globalFile, JSON.stringify(globalCfg));
  writeProfile('ambient', voiceConfig('am_adam', 1));
  writeProfile('explicit', { tts: { kokoro: { voice: 'bf_emma' } } });

  await withUserContext({ userId: 'ambient', username: 'ambient', role: 'owner' }, async () => {
    await generateSpeech('Explicit overrides ambient.', { username: 'explicit' });
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].voice, 'bf_emma');
  const explicitCache = path.join(getProfilePaths('explicit').root, 'out', 'voice-cache');
  assert.equal(fs.existsSync(explicitCache), true, 'authenticated profile must use its own voice-cache');
  assert.equal(
    fs.readdirSync(explicitCache).filter(f => f.endsWith('.wav')).length,
    1,
  );
  assert.equal(fs.existsSync(path.join(root, 'out', 'voice-cache')), false, 'must not write to shared root voice-cache');
});

test('AES-256 profile voice.json.enc is decrypted when unlocked and fails closed when locked', async t => {
  fs.writeFileSync(globalFile, JSON.stringify(voiceConfig('af_heart', 1)));
  const profileRoot = path.join(root, 'profiles', 'encrypted-alice');
  fs.mkdirSync(profileRoot, { recursive: true });
  const username = `tts-aes-${process.pid}-${Date.now()}`;
  const prevUsersDb = systemPaths.usersDb;
  const usersDb = path.join(root, 'users.json');
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'alice-id',
      username,
      role: 'owner',
      metadata: { profileStorage: { path: profileRoot, type: 'encrypted', encryption: { type: 'aes256' } } },
    }],
  }));
  systemPaths.usersDb = usersDb;
  registerProfileStorageConfigGetter(getProfileStorageConfig);
  initializeEncryption(profileRoot, 'voice-cfg-secret');
  t.after(() => {
    lockProfile(profileRoot);
    systemPaths.usersDb = prevUsersDb;
  });

  const write = storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'voice.json',
    data: JSON.stringify(voiceConfig('bm_george', 1.1)),
    encoding: 'utf8',
  });
  assert.equal(write.success, true);

  await generateSpeech('Unlocked encrypted profile.', { username });
  assert.equal(requests.at(-1)?.voice, 'bm_george');

  lockProfile(profileRoot);
  await assert.rejects(
    () => generateSpeech('Locked encrypted profile.', { username }),
    /locked|voice configuration/i,
  );
  unlockProfile(profileRoot, 'voice-cfg-secret');
});

test('customVoicepackPath is ignored when useCustomVoicepack is false and strictly confined when true', async () => {
  // Without user context (e.g. `mh kokoro test`), useCustomVoicepack: false must succeed
  fs.writeFileSync(globalFile, JSON.stringify(voiceConfig('af_heart', 1)));
  const audio = await generateSpeech('No profile context needed.');
  assert.equal(audio.toString(), 'synthetic-audio');

  // With useCustomVoicepack: true, traversal outside kokoroVoicepacks must be rejected
  const traversalCfg = voiceConfig('af_heart', 1);
  traversalCfg.tts.kokoro.useCustomVoicepack = true;
  traversalCfg.tts.kokoro.customVoicepackPath = '{PROFILE_DIR}/etc/../../outside.pt';
  writeProfile('vp-user', traversalCfg);
  await assert.rejects(
    () => generateSpeech('Traversal blocked.', { username: 'vp-user' }),
    /inside the profile voicepacks directory/i,
  );

  // Non-.pt extension must also be rejected
  const badExtCfg = voiceConfig('af_heart', 1);
  badExtCfg.tts.kokoro.useCustomVoicepack = true;
  badExtCfg.tts.kokoro.customVoicepackPath = '{PROFILE_DIR}/out/voices/kokoro-voicepacks/voice.bin';
  writeProfile('vp-user', badExtCfg);
  await assert.rejects(
    () => generateSpeech('Bad extension blocked.', { username: 'vp-user' }),
    /\.pt/i,
  );

  // Valid contained .pt file succeeds
  const validPack = path.join(getProfilePaths('vp-user').kokoroVoicepacks, 'custom.pt');
  fs.mkdirSync(path.dirname(validPack), { recursive: true });
  fs.writeFileSync(validPack, Buffer.from('pt-fixture'));
  const validCfg = voiceConfig('af_heart', 1);
  validCfg.tts.kokoro.useCustomVoicepack = true;
  validCfg.tts.kokoro.customVoicepackPath = '{PROFILE_DIR}/out/voices/kokoro-voicepacks/custom.pt';
  writeProfile('vp-user', validCfg);
  await generateSpeech('Contained voicepack.', { username: 'vp-user' });
  assert.equal(requests.at(-1)?.custom_voicepack, fs.realpathSync(validPack));
});

test('mixWAVBuffers parses non-44-byte RIFF headers with LIST/INFO metadata chunks accurately', () => {
  function buildWavWithListChunk(samples: number[]): Buffer {
    const fmt = Buffer.alloc(24);
    fmt.write('fmt ', 0, 'ascii');
    fmt.writeUInt32LE(16, 4);
    fmt.writeUInt16LE(1, 8);
    fmt.writeUInt16LE(1, 10);
    fmt.writeUInt32LE(24_000, 12);
    fmt.writeUInt32LE(48_000, 16);
    fmt.writeUInt16LE(2, 20);
    fmt.writeUInt16LE(16, 22);

    const listBody = Buffer.from('INFOINAM\x04\x00\x00\x00test');
    const list = Buffer.alloc(8 + listBody.length);
    list.write('LIST', 0, 'ascii');
    list.writeUInt32LE(listBody.length, 4);
    listBody.copy(list, 8);

    const pcm = Buffer.alloc(samples.length * 2);
    samples.forEach((s, i) => pcm.writeInt16LE(s, i * 2));
    const data = Buffer.alloc(8 + pcm.length);
    data.write('data', 0, 'ascii');
    data.writeUInt32LE(pcm.length, 4);
    pcm.copy(data, 8);

    const payload = Buffer.concat([Buffer.from('WAVE', 'ascii'), fmt, list, data]);
    const riff = Buffer.alloc(8);
    riff.write('RIFF', 0, 'ascii');
    riff.writeUInt32LE(payload.length, 4);
    return Buffer.concat([riff, payload]);
  }

  const a = buildWavWithListChunk([1000, -2000, 3000, 4000]);
  const b = buildWavWithListChunk([500, 1000]);
  const mixed = mixWAVBuffers([a, b]);
  assert.equal(mixed.toString('ascii', 0, 4), 'RIFF');
  assert.equal(mixed.toString('ascii', 36, 40), 'data');
  assert.equal(mixed.readUInt32LE(40), 4);
  assert.equal(mixed.readInt16LE(44), Math.round((1000 + 500) / 2));
  assert.equal(mixed.readInt16LE(46), Math.round((-2000 + 1000) / 2));
});

test('PiperService confines voice models to systemPaths.voiceModels and validates speakingRate', async () => {
  const voiceModelsDir = systemPaths.voiceModels;
  fs.mkdirSync(voiceModelsDir, { recursive: true });
  const fakeBinary = path.join(root, 'fake-piper');
  fs.writeFileSync(fakeBinary, '#!/bin/sh\n', { mode: 0o700 });
  const validModel = path.join(voiceModelsDir, 'en_US-amy-medium.onnx');
  fs.writeFileSync(validModel, 'onnx');

  const piper = new PiperService(
    {
      binary: fakeBinary,
      model: validModel,
      config: `${validModel}.json`,
      speakingRate: 1,
      outputFormat: 'wav',
    },
    { enabled: false, directory: path.join(root, 'piper-cache'), maxSizeMB: 10 },
  );

  await assert.rejects(
    () => piper.synthesize('hello', { voice: '../../etc/passwd' }),
    /Invalid Piper voice model/i,
  );
  await assert.rejects(
    () => piper.synthesize('hello', { speakingRate: 0 }),
    /speakingRate must be a finite positive number/i,
  );
  await assert.rejects(
    () => piper.synthesize('hello', { speakingRate: Number.NaN }),
    /speakingRate must be a finite positive number/i,
  );
});

test('getTTSStatus and clearTTSCache support explicit kokoro provider', async () => {
  const cfg = voiceConfig('af_heart', 1);
  cfg.cache.enabled = true;
  writeProfile('status-user', cfg);
  await generateSpeech('Cache me for clear.', { username: 'status-user' });
  const status = await getTTSStatus('kokoro', 'status-user');
  assert.equal(status.provider, 'kokoro');
  assert.equal(status.cacheFiles, 1);
  clearTTSCache('kokoro', 'status-user');
  const afterClear = await getTTSStatus('kokoro', 'status-user');
  assert.equal(afterClear.cacheFiles, 0);
});

test('kiolec synthesizes 16 kHz WAV in-process across generateSpeech, /api/tts, /api/tts-stream, and /api/voice-settings with zero network calls', async () => {
  const userAuth = { userId: 'kiolec-u1', username: 'kiolec-user', role: 'owner' as const, isAuthenticated: true };
  writeProfile(userAuth.username, {
    tts: {
      provider: 'kiolec',
      outputTarget: 'local',
      kiolec: { rootMidiQ2: 92, tempoScaleQ6: 72, warmthTiltQ7: 80, affectModulation: true },
    },
    cache: { enabled: false, directory: '{PROFILE_DIR}/out/voice-cache', maxSizeMB: 10 },
  });

  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/health')) return Response.json({ status: 'ok' });
    throw new Error(`Kiolec must never invoke external voice daemon fetch: ${url}`);
  };

  const status = await getTTSStatus('kiolec', userAuth.username);
  assert.equal(status.provider, 'kiolec');
  assert.equal(status.available, true);

  const directWav = await generateSpeech('<think>hidden</think> **Hello** from `Kiolec`!', { username: userAuth.username });
  assert.equal(directWav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(directWav.readUInt32LE(24), 16_000);

  const apiRes = await handleTtsGenerate({
    method: 'POST',
    path: '/api/tts',
    body: { text: '<think>reasoning</think> *Warm* melodic voice!', mode: 'inner' },
    user: userAuth,
  } as any);
  assert.equal(apiRes.status, 200);
  assert.equal(apiRes.contentType, 'audio/wav');
  assert.equal(apiRes.binary?.toString('ascii', 0, 4), 'RIFF');

  for (const mode of ['conversation', 'inner']) {
    const preview = (facePreset: string, tractScaleQ6 = 64) => handleTtsGenerate({
      method: 'POST', path: '/api/tts', user: userAuth,
      body: { provider: 'kiolec', text: 'Hey Greg! I heard something.', mode, kiolec: { facePreset, tractScaleQ6 } },
    } as any);
    const happy = await preview('happy');
    const angry = await preview('angry');
    assert.equal(happy.status, 200);
    assert.equal(angry.status, 200);
    assert.notDeepEqual(happy.binary, angry.binary);
    assert.notDeepEqual(happy.binary, (await preview('happy', 80)).binary);
    assert.equal((await preview('unknown')).status, 400);
    assert.equal((await preview('happy', 81)).status, 400);
  }

  // Empty after <think> stripping returns 400 cleanly
  const emptyThinkRes = await handleTtsGenerate({
    method: 'POST',
    path: '/api/tts',
    body: { text: '<think>only hidden thoughts</think> 🤖' },
    user: userAuth,
  } as any);
  assert.equal(emptyThinkRes.status, 400);

  const streamRes = await handleTtsStream({
    method: 'POST',
    path: '/api/tts-stream',
    body: { text: 'First melodic phrase. Second melodic phrase!' },
    user: userAuth,
  } as any);
  assert.equal(streamRes.status, 200);
  const sseEvents: Array<Record<string, any>> = [];
  for await (const frame of streamRes.stream!) {
    if (frame.startsWith('data: ')) sseEvents.push(JSON.parse(frame.slice(6)));
  }
  const audioFrames = sseEvents.filter(e => typeof e.audio_base64 === 'string');
  assert.ok(audioFrames.length >= 1);
  const decodedFirstWav = Buffer.from(audioFrames[0]!.audio_base64, 'base64');
  assert.equal(decodedFirstWav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(decodedFirstWav.readUInt32LE(24), 16_000);
  assert.equal(sseEvents.at(-1)?.event, 'complete');

  const saveRes = await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    body: { provider: 'kiolec', kiolec: { rootMidiQ2: 96, tempoScaleQ6: 80, warmthTiltQ7: 90, tractScaleQ6: 73, affectModulation: false } },
    user: userAuth,
  } as any);
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.data.provider, 'kiolec');

  const getRes = await handleGetVoiceSettings({
    method: 'GET',
    path: '/api/voice-settings',
    user: userAuth,
  } as any);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.data.provider, 'kiolec');
  assert.equal(getRes.data.innerProvider, 'same');
  assert.deepEqual(getRes.data.kiolec, {
    rootMidiQ2: 96,
    tempoScaleQ6: 80,
    warmthTiltQ7: 90,
    tractScaleQ6: 73,
    affectModulation: false,
  });
});

test('innerProvider split routing and unsaved kiolec live-preview tuning work across /api/voice-settings, /api/tts, and /api/tts-stream', async () => {
  const userAuth = { userId: 'split-api-u1', username: 'split-api-user', role: 'owner' as const, isAuthenticated: true };
  // Seed voice-servers.json with kokoro disabled so any unwanted daemon spawn fails visibly
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
  fs.writeFileSync(path.join(root, 'etc', 'voice-servers.json'), JSON.stringify({
    servers: {
      kokoro: { enabled: false, startOnSystemBoot: false, port: 19882, device: 'cpu', langCode: 'a' },
      whisper: { enabled: false, startOnSystemBoot: false, port: 19883, device: 'cpu', model: 'base.en' },
    },
  }));

  writeProfile(userAuth.username, {
    tts: {
      provider: 'kiolec',
      innerProvider: 'same',
      outputTarget: 'local',
      kokoro: { langCode: 'a', voice: 'af_heart', speed: 1, useCustomVoicepack: false, customVoicepackPath: '', autoFallbackToPiper: false, outputFormat: 'wav' },
      kiolec: { rootMidiQ2: 88, tempoScaleQ6: 64, warmthTiltQ7: 64, affectModulation: false },
    },
    cache: { enabled: false, directory: '{PROFILE_DIR}/out/voice-cache', maxSizeMB: 10 },
  });

  // Owner saving all-kiolec (provider=kiolec, innerProvider=same) requires zero external daemon
  const allKiolecSave = await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    body: { provider: 'kiolec', innerProvider: 'same', kiolec: { rootMidiQ2: 88, tempoScaleQ6: 64, warmthTiltQ7: 64, affectModulation: false } },
    user: userAuth,
  } as any);
  assert.equal(allKiolecSave.status, 200);
  assert.equal(allKiolecSave.data.provider, 'kiolec');
  assert.equal(allKiolecSave.data.innerProvider, 'same');

  // Reject invalid innerProvider and out-of-range kiolec tuning values
  assert.equal((await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    body: { innerProvider: 'rvc' },
    user: userAuth,
  } as any)).status, 400);
  assert.equal((await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    body: { kiolec: { rootMidiQ2: 200 } },
    user: userAuth,
  } as any)).status, 400);
  assert.equal((await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    body: { kiolec: { tempoScaleQ6: 12 } },
    user: userAuth,
  } as any)).status, 400);

  // Configure split profile: provider=kokoro, innerProvider=kiolec
  writeProfile(userAuth.username, {
    tts: {
      provider: 'kokoro',
      innerProvider: 'kiolec',
      outputTarget: 'local',
      kokoro: { langCode: 'a', voice: 'af_heart', speed: 1, useCustomVoicepack: false, customVoicepackPath: '', autoFallbackToPiper: false, outputFormat: 'wav' },
      kiolec: { rootMidiQ2: 88, tempoScaleQ6: 64, warmthTiltQ7: 64, affectModulation: false },
    },
    cache: { enabled: false, directory: '{PROFILE_DIR}/out/voice-cache', maxSizeMB: 10 },
  });

  let kokoroSynthesizeCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/health')) return Response.json({ status: 'ok' });
    if (String(url).endsWith('/synthesize')) {
      kokoroSynthesizeCalls += 1;
      return new Response(Buffer.from('KOKORO_CONV_WAV'));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Conversation mode on split profile -> hits Kokoro
  const convRes = await handleTtsGenerate({
    method: 'POST',
    path: '/api/tts',
    body: { text: 'Outward conversation turn.', mode: 'conversation' },
    user: userAuth,
  } as any);
  assert.equal(convRes.status, 200);
  assert.equal(convRes.binary?.toString(), 'KOKORO_CONV_WAV');
  assert.equal(kokoroSynthesizeCalls, 1);

  // Inner mode on split profile -> synthesizes Kiolec WAV in-process with ZERO Kokoro calls
  const innerSlowPreview = await handleTtsGenerate({
    method: 'POST',
    path: '/api/tts',
    body: {
      text: 'Melodic inner thought preview.',
      mode: 'inner',
      kiolec: { tempoScaleQ6: 48, rootMidiQ2: 92, warmthTiltQ7: 76, affectModulation: false },
    },
    user: userAuth,
  } as any);
  assert.equal(innerSlowPreview.status, 200);
  assert.equal(kokoroSynthesizeCalls, 1, 'Inner mode with innerProvider=kiolec must not call Kokoro');
  assert.equal(innerSlowPreview.binary?.toString('ascii', 0, 4), 'RIFF');

  const innerFastPreview = await handleTtsGenerate({
    method: 'POST',
    path: '/api/tts',
    body: {
      text: 'Melodic inner thought preview.',
      mode: 'inner',
      kiolec: { tempoScaleQ6: 120, rootMidiQ2: 92, warmthTiltQ7: 76, affectModulation: false },
    },
    user: userAuth,
  } as any);
  assert.equal(innerFastPreview.status, 200);
  assert.ok(
    innerFastPreview.binary!.length < innerSlowPreview.binary!.length,
    'Unsaved kiolec.tempoScaleQ6 preview override must shorten synthesized WAV duration',
  );

  // Streaming /api/tts-stream with mode='inner' and unsaved kiolec tuning overrides also uses Kiolec without calling Kokoro
  const innerStreamRes = await handleTtsStream({
    method: 'POST',
    path: '/api/tts-stream',
    body: {
      text: 'Streaming inner thought.',
      mode: 'inner',
      kiolec: { rootMidiQ2: 84, tempoScaleQ6: 64, warmthTiltQ7: 50 },
    },
    user: userAuth,
  } as any);
  assert.equal(innerStreamRes.status, 200);
  const streamFrames: Array<Record<string, any>> = [];
  for await (const frame of innerStreamRes.stream!) {
    if (frame.startsWith('data: ')) streamFrames.push(JSON.parse(frame.slice(6)));
  }
  assert.equal(kokoroSynthesizeCalls, 1);
  assert.ok(streamFrames.some(f => typeof f.audio_base64 === 'string'));
  assert.equal(streamFrames.at(-1)?.event, 'complete');

  // Reject invalid kiolec override on /api/tts and /api/tts-stream
  assert.equal((await handleTtsGenerate({
    method: 'POST',
    path: '/api/tts',
    body: { text: 'Bad override', provider: 'kiolec', kiolec: { tempoScaleQ6: 999 } },
    user: userAuth,
  } as any)).status, 400);
  assert.equal((await handleTtsStream({
    method: 'POST',
    path: '/api/tts-stream',
    body: { text: 'Bad override', provider: 'kiolec', kiolec: { warmthTiltQ7: -5 } },
    user: userAuth,
  } as any)).status, 400);
});

test('per-feature voice routing, mix volume balance, validation, and daemon detection work end-to-end', async () => {
  const username = 'feature-mix-user';
  writeProfile(username, voiceConfig('af_heart', 1.0));
  const userAuth = { username, isAuthenticated: true, role: 'user' as const };

  let kokoroCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/health')) return Response.json({ status: 'ok', device: 'cpu' });
    if (String(url).endsWith('/synthesize')) {
      kokoroCalls += 1;
      requests.push(JSON.parse(String(init?.body)));
      return new Response(Buffer.from('KOKORO_FEATURE_WAV'));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Save per-feature routing & Kokoro/Kiolec/Inner volume balance
  const saveRes = await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    user: userAuth,
    body: {
      provider: 'kiolec',
      innerProvider: 'kiolec',
      speakInnerDialogue: false,
      featureProviders: {
        conversation: 'kiolec',
        curiosity: 'kokoro',
        dreamer: 'kiolec',
        reflector: 'muted',
        readAloud: 'kokoro',
      },
      volume: {
        masterPercent: 80,
        robotPercent: 85,
        kokoroPercent: 95,
        kiolecPercent: 60,
        piperPercent: 100,
        innerPercent: 50,
      },
    },
  } as any);
  assert.equal(saveRes.status, 200);

  const getRes = await handleGetVoiceSettings({
    method: 'GET',
    path: '/api/voice-settings',
    user: userAuth,
  } as any);
  assert.equal(getRes.status, 200);
  const loaded = getRes.data as any;
  assert.equal(loaded.provider, 'kiolec');
  assert.deepEqual(loaded.featureProviders, {
    conversation: 'kiolec',
    curiosity: 'kokoro',
    dreamer: 'kiolec',
    reflector: 'muted',
    readAloud: 'kokoro',
  });
  assert.deepEqual(loaded.volume, {
    masterPercent: 80,
    robotPercent: 85,
    kokoroPercent: 95,
    kiolecPercent: 60,
    piperPercent: 100,
    innerPercent: 50,
  });
  assert.equal(loaded.robotVolumePercent, 85);

  // Daemon detection notices Kokoro assigned on secondary features even when provider & innerProvider are kiolec
  assert.equal(
    ttsSettingsRequireExternalDaemon({
      provider: 'kiolec',
      innerProvider: 'kiolec',
      speakInnerDialogue: false,
      featureProviders: loaded.featureProviders,
    }, 'kokoro'),
    true,
  );
  assert.equal(
    ttsSettingsRequireExternalDaemon({
      provider: 'kiolec',
      innerProvider: 'kiolec',
      speakInnerDialogue: false,
      featureProviders: { curiosity: 'kiolec', dreamer: 'muted' },
    }, 'kokoro'),
    false,
  );

  // Selective unmuting & muting across features
  assert.deepEqual(
    resolveFeatureTTSRoute(loaded, { source: 'dreamer', mode: 'inner', nodeDefaultMuted: true }),
    { feature: 'dreamer', muted: false, provider: 'kiolec', explicitSelection: 'kiolec' },
  );
  assert.deepEqual(
    resolveFeatureTTSRoute(loaded, { source: 'reflector', mode: 'inner', nodeDefaultMuted: true }),
    { feature: 'reflector', muted: true, provider: 'kiolec', explicitSelection: 'muted' },
  );
  assert.deepEqual(
    resolveFeatureTTSRoute(loaded, { source: 'train-of-thought', mode: 'inner', nodeDefaultMuted: true }),
    { feature: 'trainOfThought', muted: true, provider: 'kiolec' },
  );

  // /api/tts & /api/tts-stream resolve omitted provider from `source`
  const convAudio = await handleTtsGenerate({
    method: 'POST',
    path: '/api/tts',
    body: { text: 'Kiolec main conversation.', source: 'environment-mode' },
    user: userAuth,
  } as any);
  assert.equal(convAudio.status, 200);
  assert.equal(convAudio.binary?.toString('ascii', 0, 4), 'RIFF');
  assert.equal(kokoroCalls, 0);

  const curiosityAudio = await handleTtsGenerate({
    method: 'POST',
    path: '/api/tts',
    body: { text: 'Kokoro outward curiosity question?', source: 'curiosity' },
    user: userAuth,
  } as any);
  assert.equal(curiosityAudio.status, 200);
  assert.equal(curiosityAudio.binary?.toString(), 'KOKORO_FEATURE_WAV');
  assert.equal(kokoroCalls, 1);

  const readAloudStream = await handleTtsStream({
    method: 'POST',
    path: '/api/tts-stream',
    body: { text: 'Reading architecture docs aloud.', source: 'architecture-map' },
    user: userAuth,
  } as any);
  assert.equal(readAloudStream.status, 200);
  for await (const _ of readAloudStream.stream!) { /* consume */ }
  assert.equal(kokoroCalls, 2);

  // Browser & robot mix gain computation
  assert.ok(Math.abs(computeBrowserSpeechGain(loaded.volume, 'kokoro', 'conversation', 'curiosity') - (0.8 * 0.95)) < 1e-6);
  assert.ok(Math.abs(computeBrowserSpeechGain(loaded.volume, 'kiolec', 'inner', 'dreamer') - (0.8 * 0.6 * 0.5)) < 1e-6);
  assert.deepEqual(
    computeRobotSpeechVolume({ volume: loaded.volume }, 'kiolec', 'conversation', 'environment-mode'),
    { robotVolumePercent: Math.round(85 * 0.6), kiolecForcePcmForVolume: true },
  );
  assert.deepEqual(
    computeRobotSpeechVolume({ volume: { ...loaded.volume, kiolecPercent: 100, innerPercent: 100 } }, 'kiolec', 'conversation'),
    { robotVolumePercent: undefined, kiolecForcePcmForVolume: false },
  );

  // Reject invalid featureProviders or out-of-range volume values
  assert.equal((await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    user: userAuth,
    body: { featureProviders: { unknownFeature: 'kokoro' } },
  } as any)).status, 400);
  assert.equal((await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    user: userAuth,
    body: { volume: { kiolecPercent: 5 } },
  } as any)).status, 400);
  assert.equal((await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    user: userAuth,
    body: { volume: { masterPercent: 120 } },
  } as any)).status, 400);
});
