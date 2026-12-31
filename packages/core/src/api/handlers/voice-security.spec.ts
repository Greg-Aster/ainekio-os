import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import type { UnifiedRequest } from '../types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-voice-security-'));
process.env.METAHUMAN_ROOT = root;

const { setAuditEnabled } = await import('../../system/audit.js');
setAuditEnabled(false);
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();

const { ROOT, getProfilePaths } = await import('../../storage/path-builder.js');
assert.equal(ROOT, root);
const { createUser, updateUserMetadata } = await import('../../auth/users.js');
const { initializeEncryption, lockProfile } = await import('../../security/encryption.js');
const { createSession, updateSessionMetadata } = await import('../../auth/sessions.js');
const { withUserContext } = await import('../../storage/context.js');
const { routeRequest } = await import('../router.js');
const { handleKokoroServer, handleWhisperServer } = await import('./tts-service-routes.js');
const { handleStt } = await import('./stt.js');
const { handleTtsGenerate } = await import('./tts.js');
const { handleTtsStream } = await import('./tts-stream.js');
const { handleGetVoiceSettings, handleSaveVoiceSettings } = await import('./voice-settings.js');
const { handleGetVoiceStatus } = await import('./voice-status.js');
const { handleGetVoiceModels } = await import('./voice-models.js');

const ownerUser = createUser('voice-sec-owner', 'fixture-password', 'owner');
const standardUser = createUser('voice-sec-std', 'fixture-password', 'standard');
const guestUser = createUser('guest', '', 'guest');

const ownerAuth = { userId: ownerUser.id, username: ownerUser.username, role: 'owner' as const, isAuthenticated: true };
const stdAuth = { userId: standardUser.id, username: standardUser.username, role: 'standard' as const, isAuthenticated: true };
const guestAuth = { userId: guestUser.id, username: 'guest', role: 'guest' as const, isAuthenticated: true };
const unauth = { userId: 'unauthenticated', username: 'unauthenticated', role: 'guest' as const, isAuthenticated: false };

const originalFetch = globalThis.fetch;

function writeVoiceServersConfig(overrides?: Record<string, any>) {
  const etcDir = path.join(root, 'etc');
  fs.mkdirSync(etcDir, { recursive: true });
  const doc = {
    servers: {
      kokoro: {
        enabled: true,
        startOnSystemBoot: false,
        port: 19882,
        device: 'cpu',
        langCode: 'a',
        ...(overrides?.kokoro ?? {}),
      },
      whisper: {
        enabled: true,
        startOnSystemBoot: false,
        port: 19883,
        device: 'cpu',
        model: 'base.en',
        computeType: 'int8',
        ...(overrides?.whisper ?? {}),
      },
    },
  };
  fs.writeFileSync(path.join(etcDir, 'voice-servers.json'), JSON.stringify(doc, null, 2));
}

beforeEach(() => {
  writeVoiceServersConfig();
  globalThis.fetch = async () => {
    throw new Error('Network disabled by default in voice-security.spec.ts');
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

after(() => {
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

test('voice service control endpoints enforce fail-closed auth, owner-only POST, non-owner GET redaction, and sanitized 500s', async () => {
  for (const handler of [handleKokoroServer, handleWhisperServer]) {
    // Missing req.user must fail closed with 401
    const missingUserRes = await handler({ method: 'GET', path: '/api/kokoro-server' } as unknown as UnifiedRequest);
    assert.equal(missingUserRes.status, 401);

    // Unauthenticated user must fail with 401
    const unauthRes = await handler({ method: 'GET', path: '/api/kokoro-server', user: unauth });
    assert.equal(unauthRes.status, 401);

    // Non-owner POST (standard and guest) must fail with 403 for every action
    for (const actor of [stdAuth, guestAuth]) {
      for (const action of ['start', 'stop', 'set-target']) {
        const res = await handler({
          method: 'POST',
          path: '/api/kokoro-server',
          body: { action, target: 'local' },
          user: actor,
        });
        assert.equal(res.status, 403, `Expected 403 for ${actor.role} POST action=${action}`);
      }
    }
  }

  // Router also enforces owner guard on POST /api/kokoro-server and POST /api/whisper-server
  for (const endpoint of ['/api/kokoro-server', '/api/whisper-server']) {
    for (const actor of [stdAuth, guestAuth]) {
      const res = await routeRequest({
        method: 'POST',
        path: endpoint,
        body: { action: 'start' },
        user: actor,
      });
      assert.equal(res.status, 403, `Router must block ${actor.role} POST ${endpoint}`);
    }
  }

  // Non-owner GET strips pid, url, remoteUrl, and raw health internals while preserving safe status
  const runDir = path.join(root, 'logs', 'run');
  fs.mkdirSync(runDir, { recursive: true });
  const kokoroPidPath = path.join(runDir, 'kokoro-server.pid');
  fs.writeFileSync(kokoroPidPath, `${process.pid}\n`);
  writeVoiceServersConfig({
    kokoro: { target: 'local', remoteUrl: 'http://10.0.0.42:9882', device: 'cuda' },
  });
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/health')) {
      return Response.json({
        status: 'ready',
        device: 'cuda',
        internal_host_path: '/var/secret/kokoro/model.onnx',
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  try {
    const ownerGet = await handleKokoroServer({ method: 'GET', path: '/api/kokoro-server', user: ownerAuth });
    assert.equal(ownerGet.status, 200);
    assert.equal(ownerGet.data.url, 'http://127.0.0.1:19882');
    assert.equal(ownerGet.data.remoteUrl, 'http://10.0.0.42:9882');
    assert.equal(ownerGet.data.health?.internal_host_path, '/var/secret/kokoro/model.onnx');

    for (const actor of [stdAuth, guestAuth]) {
      const nonOwnerGet = await handleKokoroServer({ method: 'GET', path: '/api/kokoro-server', user: actor });
      assert.equal(nonOwnerGet.status, 200);
      assert.equal(nonOwnerGet.data.running, true);
      assert.equal(nonOwnerGet.data.healthy, true);
      assert.equal(nonOwnerGet.data.readiness, 'ready');
      assert.equal(nonOwnerGet.data.target, 'local');
      assert.equal(nonOwnerGet.data.device, 'cuda');
      assert.equal('pid' in nonOwnerGet.data, false);
      assert.equal('url' in nonOwnerGet.data, false);
      assert.equal('remoteUrl' in nonOwnerGet.data, false);
      assert.equal('health' in nonOwnerGet.data, false);
      const serialized = JSON.stringify(nonOwnerGet.data);
      assert.equal(serialized.includes('10.0.0.42'), false);
      assert.equal(serialized.includes('127.0.0.1'), false);
      assert.equal(serialized.includes('/var/secret'), false);
    }
  } finally {
    fs.rmSync(kokoroPidPath, { force: true });
  }

  // stopVoiceService returning { success: false } (unmanaged running process) -> HTTP 500 with sanitized error
  const stopUnmanaged = await handleKokoroServer({
    method: 'POST',
    path: '/api/kokoro-server',
    body: { action: 'stop' },
    user: ownerAuth,
  });
  assert.equal(stopUnmanaged.status, 500);
  assert.equal(stopUnmanaged.data.success, false);
  assert.equal(typeof stopUnmanaged.data.error, 'string');
  assert.equal(stopUnmanaged.data.error.includes(root), false);

  // Caught errors (e.g. disabled or missing files) are sanitized without leaking host/log paths
  writeVoiceServersConfig({ kokoro: { enabled: false } });
  globalThis.fetch = async () => { throw new Error('offline'); };
  const startFailed = await handleKokoroServer({
    method: 'POST',
    path: '/api/kokoro-server',
    body: { action: 'start' },
    user: ownerAuth,
  });
  assert.equal(startFailed.status, 500);
  assert.equal(startFailed.data.success, false);
  assert.equal(startFailed.data.error.includes(root), false);
  assert.equal(startFailed.data.error.includes('etc/voice-servers.json'), false);
});

test('/api/stt enforces audio format allowlist, rejects path traversal, and sanitizes 500 errors', async () => {
  const unauthRes = await handleStt({
    method: 'POST',
    path: '/api/stt',
    rawBody: Buffer.from('audio'),
    user: unauth,
  });
  assert.equal(unauthRes.status, 401);

  for (const badFormat of ['../../etc/passwd', '../evil', 'wav/../../x', 'wav\\x', 'ogg', 'flac', 'wav;id']) {
    const res = await handleStt({
      method: 'POST',
      path: '/api/stt',
      query: { format: badFormat },
      rawBody: Buffer.from('audio-bytes'),
      user: ownerAuth,
    });
    assert.equal(res.status, 400, `Expected 400 for invalid format=${badFormat}`);
  }

  // Empty body returns 400
  const emptyRes = await handleStt({
    method: 'POST',
    path: '/api/stt',
    query: { format: 'wav' },
    rawBody: Buffer.alloc(0),
    user: ownerAuth,
  });
  assert.equal(emptyRes.status, 400);

  // Underlying error is sanitized (does not leak host path etc/voice.json)
  fs.rmSync(path.join(root, 'etc', 'voice.json'), { force: true });
  const errRes = await handleStt({
    method: 'POST',
    path: '/api/stt',
    query: { format: 'webm' },
    rawBody: Buffer.from('audio-bytes'),
    user: ownerAuth,
  });
  assert.equal(errRes.status, 500);
  assert.equal(errRes.error, 'Speech transcription failed');
  assert.equal(errRes.error.includes(root), false);
});

test('/api/tts validates logical voice IDs, positive rates, private cache headers, and removes handleTtsStatus', async () => {
  const ttsModule = await import('./tts.js');
  assert.equal('handleTtsStatus' in ttsModule, false);

  assert.equal((await handleTtsGenerate({
    method: 'POST',
    path: '/api/tts',
    body: { text: 'hello' },
    user: unauth,
  })).status, 401);

  for (const badVoice of ['/etc/passwd', '/tmp/model.onnx', '../secret', 'a/b', 'a\\b', 'voice..id', '', 123]) {
    assert.equal((await handleTtsGenerate({
      method: 'POST',
      path: '/api/tts',
      body: { text: 'hello', voiceId: badVoice },
      user: ownerAuth,
    })).status, 400, `Expected 400 for voiceId=${String(badVoice)}`);

    assert.equal((await handleTtsGenerate({
      method: 'POST',
      path: '/api/tts',
      body: { text: 'hello', model: badVoice },
      user: ownerAuth,
    })).status, 400, `Expected 400 for model=${String(badVoice)}`);

    assert.equal((await handleTtsGenerate({
      method: 'POST',
      path: '/api/tts',
      body: { text: 'hello', models: ['en_US-amy-medium', badVoice] },
      user: ownerAuth,
    })).status, 400, `Expected 400 for models entry=${String(badVoice)}`);
  }

  for (const badRate of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 'fast']) {
    assert.equal((await handleTtsGenerate({
      method: 'POST',
      path: '/api/tts',
      body: { text: 'hello', speakingRate: badRate },
      user: ownerAuth,
    })).status, 400, `Expected 400 for speakingRate=${String(badRate)}`);

    assert.equal((await handleTtsGenerate({
      method: 'POST',
      path: '/api/tts',
      body: { text: 'hello', speed: badRate },
      user: ownerAuth,
    })).status, 400, `Expected 400 for speed=${String(badRate)}`);
  }

  // Successful synthesis returns private, no-store cache headers and uses user's profile config
  const voiceConfigPath = getProfilePaths(ownerAuth.username).voiceConfig;
  fs.mkdirSync(path.dirname(voiceConfigPath), { recursive: true });
  fs.writeFileSync(voiceConfigPath, JSON.stringify({
    tts: {
      provider: 'kokoro',
      kokoro: {
        langCode: 'a',
        voice: 'af_heart',
        speed: 1.0,
        useCustomVoicepack: false,
        customVoicepackPath: '{PROFILE_DIR}/out/voices/kokoro-voicepacks/default.pt',
        autoFallbackToPiper: false,
        outputFormat: 'wav',
      },
    },
    cache: { enabled: false, directory: '{PROFILE_DIR}/out/voice-cache', maxSizeMB: 10 },
  }));

  const fakeWav = Buffer.from('RIFF_SYNTH_OK');
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/health')) return Response.json({ status: 'ok' });
    if (String(url).endsWith('/synthesize')) return new Response(fakeWav);
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const okRes = await handleTtsGenerate({
    method: 'POST',
    path: '/api/tts',
    body: { text: 'Hello world', provider: 'kokoro', voiceId: 'af_bella', speakingRate: 1.1 },
    user: ownerAuth,
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers?.['Cache-Control'], 'private, no-store');
  assert.deepEqual(okRes.binary, fakeWav);

  // Upstream synthesis error is sanitized (never leaks host URL / error details)
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/health')) return Response.json({ status: 'ok' });
    if (String(url).endsWith('/synthesize')) return new Response('/secret/host/traceback.py', { status: 500 });
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const failRes = await handleTtsGenerate({
    method: 'POST',
    path: '/api/tts',
    body: { text: 'Trigger error', provider: 'kokoro' },
    user: ownerAuth,
  });
  assert.equal(failRes.status, 500);
  assert.equal(failRes.error, 'Speech generation failed');
  assert.equal(failRes.error.includes('/secret/host'), false);
});

test('/api/tts-stream resolves omitted provider from user voice.json, validates inputs, and sanitizes SSE errors', async () => {
  assert.equal((await handleTtsStream({
    method: 'POST',
    path: '/api/tts-stream',
    body: { text: 'hello' },
    user: unauth,
  })).status, 401);

  // Reject path traversal and invalid speed
  assert.equal((await handleTtsStream({
    method: 'POST',
    path: '/api/tts-stream',
    body: { text: 'hello', voice: '../secret' },
    user: ownerAuth,
  })).status, 400);
  assert.equal((await handleTtsStream({
    method: 'POST',
    path: '/api/tts-stream',
    body: { text: 'hello', speed: -2 },
    user: ownerAuth,
  })).status, 400);

  // When profile specifies provider='piper' and request omits provider, handler must NOT default to kokoro
  const piperVoicePath = getProfilePaths(stdAuth.username).voiceConfig;
  fs.mkdirSync(path.dirname(piperVoicePath), { recursive: true });
  fs.writeFileSync(piperVoicePath, JSON.stringify({
    tts: {
      provider: 'piper',
      piper: {
        binary: path.join(root, 'bin', 'piper', 'missing-piper'),
        model: path.join(root, 'out', 'voices', 'en_US-amy-medium.onnx'),
        config: '',
        speakingRate: 1.0,
        outputFormat: 'wav',
      },
    },
    cache: { enabled: false, directory: '{PROFILE_DIR}/out/voice-cache', maxSizeMB: 10 },
  }));

  let kokoroCalled = false;
  globalThis.fetch = async (url) => {
    if (String(url).includes(':19882')) {
      kokoroCalled = true;
    }
    throw new Error('Kokoro must not be called for a piper profile');
  };

  const piperStreamRes = await handleTtsStream({
    method: 'POST',
    path: '/api/tts-stream',
    body: { text: 'Hello from piper profile.' },
    user: stdAuth,
  });
  assert.equal(piperStreamRes.status, 200);
  assert.ok(piperStreamRes.stream);

  const events: Array<Record<string, any>> = [];
  for await (const frame of piperStreamRes.stream!) {
    if (frame.startsWith('data: ')) {
      events.push(JSON.parse(frame.slice(6)));
    }
  }
  assert.equal(kokoroCalled, false, 'omitted provider must resolve from user voice.json instead of hardcoding kokoro');
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'error');
  assert.equal(events[0].error, 'Speech synthesis failed', 'SSE errors must not leak missing binary host paths');
  assert.equal(JSON.stringify(events).includes(root), false);
});

test('/api/voice-settings enforces guest read-only, AES-256 storage, voicepack containment, owner-gated daemon spawn, and zero path leaks', async () => {
  // Prepare sample Piper voice model + Kokoro VOICES.md
  const voicesDir = path.join(root, 'out', 'voices');
  fs.mkdirSync(voicesDir, { recursive: true });
  fs.writeFileSync(path.join(voicesDir, 'en_US-amy-medium.onnx'), 'dummy-onnx');
  fs.writeFileSync(path.join(voicesDir, 'en_US-amy-medium.onnx.json'), '{}');

  const kokoroDir = path.join(root, 'external', 'kokoro');
  fs.mkdirSync(kokoroDir, { recursive: true });
  fs.writeFileSync(path.join(kokoroDir, 'VOICES.md'), '- `af_heart` - American English, Female, High\n');

  // 1. Guest GET returns read-only defaults WITHOUT creating profiles/guest on disk; Guest POST -> 403
  const guestDir = path.join(root, 'profiles', 'guest');
  fs.rmSync(guestDir, { recursive: true, force: true });
  const guestGet = await handleGetVoiceSettings({ method: 'GET', path: '/api/voice-settings', user: guestAuth });
  assert.equal(guestGet.status, 200);
  assert.equal(fs.existsSync(guestDir), false, 'GET /api/voice-settings for guest must not create profiles/guest');
  assert.equal(guestGet.data.systemVoiceControl.canConfigureDevices, false);

  const guestPost = await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    body: { provider: 'kokoro' },
    user: guestAuth,
  });
  assert.equal(guestPost.status, 403);
  assert.equal(fs.existsSync(guestDir), false);

  // 2. Custom voicepack containment: reject customVoicepackPath, traversal, nonexistent, and escaping symlinks; accept contained .pt
  const ownerRoot = getProfilePaths(ownerAuth.username).root;
  const voicepacksDir = path.join(ownerRoot, 'out', 'voices', 'kokoro-voicepacks');
  fs.mkdirSync(voicepacksDir, { recursive: true });
  fs.writeFileSync(path.join(voicepacksDir, 'custom_ok.pt'), 'tensor');
  const outsideSecret = path.join(root, 'outside-secret.pt');
  fs.writeFileSync(outsideSecret, 'secret-tensor');
  fs.symlinkSync(outsideSecret, path.join(voicepacksDir, 'escaped_link.pt'));

  assert.equal((await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    body: { kokoro: { customVoicepackPath: outsideSecret } },
    user: ownerAuth,
  })).status, 400);

  for (const badVoice of ['custom_../outside-secret', 'custom_a/b', 'custom_missing', 'custom_escaped_link']) {
    assert.equal((await handleSaveVoiceSettings({
      method: 'POST',
      path: '/api/voice-settings',
      body: { kokoro: { voice: badVoice } },
      user: ownerAuth,
    })).status, 400, `Expected 400 for kokoro.voice=${badVoice}`);
  }

  const goodVoicepackSave = await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    body: { provider: 'piper', piper: { currentVoice: 'en_US-amy-medium' }, kokoro: { voice: 'custom_custom_ok' } },
    user: ownerAuth,
  });
  assert.equal(goodVoicepackSave.status, 200);

  // Reject Piper path traversal
  assert.equal((await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    body: { piper: { currentVoice: '../../etc/passwd' } },
    user: ownerAuth,
  })).status, 400);

  // 3. GET /api/voice-settings must expose ZERO raw host paths and ZERO dead fields
  const ownerGet = await handleGetVoiceSettings({ method: 'GET', path: '/api/voice-settings', user: ownerAuth });
  assert.equal(ownerGet.status, 200);
  const serialized = JSON.stringify(ownerGet.data);
  assert.equal(serialized.includes(root), false, 'GET /api/voice-settings must not leak METAHUMAN_ROOT');
  assert.equal(serialized.includes('modelPath'), false);
  assert.equal(serialized.includes('configPath'), false);
  assert.equal(serialized.includes('voicepackPath'), false);
  assert.equal(serialized.includes('kokoroDir'), false);
  assert.equal(serialized.includes('serverUrl'), false);
  assert.equal(serialized.includes('ttsServerStatus'), false);
  assert.equal(serialized.includes('wakeWord'), false);
  assert.equal(serialized.toLowerCase().includes('hey greg'), false);
  assert.equal('autoStart' in ownerGet.data.stt, false);
  assert.equal(ownerGet.data.piper.currentVoice, 'en_US-amy-medium');
  assert.equal(ownerGet.data.piper.voiceId, 'en_US-amy-medium');
  assert.equal(ownerGet.data.kokoro.voice, 'custom_custom_ok');
  assert.equal(ownerGet.data.kokoro.voices.some((v: any) => v.id === 'custom_escaped_link'), false);
  assert.equal(ownerGet.data.kokoro.voices.some((v: any) => v.id === 'custom_custom_ok' && v.isCustom === true), true);

  // 4. Non-owner switching provider to kokoro saves preference WITHOUT trying to spawn kokoro daemon
  writeVoiceServersConfig({ kokoro: { enabled: false } });
  const stdSwitch = await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    body: { provider: 'kokoro' },
    user: stdAuth,
  });
  assert.equal(stdSwitch.status, 200, 'standard user switching to kokoro must not trigger owner-only daemon start');
  assert.equal(stdSwitch.data.provider, 'kokoro');

  // 5. AES-256 encrypted profile reads/writes via storageClient and fails closed with 423 when locked
  const aesUser = createUser('voice-aes-settings-user', 'fixture-password', 'standard');
  const aesRoot = path.join(root, 'profiles', aesUser.username);
  fs.mkdirSync(aesRoot, { recursive: true });
  updateUserMetadata(aesUser.id, {
    profileStorage: { path: aesRoot, type: 'encrypted', encryption: { type: 'aes256', useLoginPassword: true } },
  });
  initializeEncryption(aesRoot, 'fixture-password');
  const aesAuth = { userId: aesUser.id, username: aesUser.username, role: 'standard' as const, isAuthenticated: true };
  try {
    const encSave = await handleSaveVoiceSettings({
      method: 'POST',
      path: '/api/voice-settings',
      body: { outputTarget: 'robot', speechDisabled: true, stt: { language: 'fr', useServer: false } },
      user: aesAuth,
    });
    assert.equal(encSave.status, 200);
    assert.equal(fs.existsSync(path.join(aesRoot, 'etc', 'voice.json.enc')), true);
    assert.equal(fs.existsSync(path.join(aesRoot, 'etc', 'voice.json')), false);

    const encGet = await handleGetVoiceSettings({ method: 'GET', path: '/api/voice-settings', user: aesAuth });
    assert.equal(encGet.status, 200);
    assert.equal(encGet.data.outputTarget, 'robot');
    assert.equal(encGet.data.speechDisabled, true);
    assert.equal(encGet.data.stt.language, 'fr');
    assert.equal(encGet.data.stt.useServer, false);
  } finally {
    lockProfile(aesRoot);
  }

  assert.equal((await handleGetVoiceSettings({ method: 'GET', path: '/api/voice-settings', user: aesAuth })).status, 423);
  assert.equal((await handleSaveVoiceSettings({
    method: 'POST',
    path: '/api/voice-settings',
    body: { speechDisabled: false },
    user: aesAuth,
  })).status, 423);
  assert.equal((await handleTtsStream({
    method: 'POST',
    path: '/api/tts-stream',
    body: { text: 'Locked profile' },
    user: aesAuth,
  })).status, 423);
});

test('/api/voice-status strips host paths/URLs and /api/voice-models returns logical voice IDs while keeping mutant-super-intelligence dual voice', async () => {
  const voicesDir = path.join(root, 'out', 'voices');
  fs.mkdirSync(voicesDir, { recursive: true });
  fs.writeFileSync(path.join(voicesDir, 'en_US-amy-medium.onnx'), 'dummy-onnx');

  // Legacy etc/voice.json with raw host path -> /api/voice-models must still return logical voice ID
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
  fs.writeFileSync(path.join(root, 'etc', 'voice.json'), JSON.stringify({
    tts: {
      provider: 'piper',
      piper: {
        binary: path.join(root, 'bin', 'piper', 'piper'),
        model: path.join(voicesDir, 'en_US-lessac-medium.onnx'),
        config: path.join(voicesDir, 'en_US-lessac-medium.onnx.json'),
        speakingRate: 1.0,
        outputFormat: 'wav',
      },
    },
    cache: { enabled: false, directory: '{PROFILE_DIR}/out/voice-cache', maxSizeMB: 10 },
  }));

  const regularModels = await handleGetVoiceModels({
    method: 'GET',
    path: '/api/voice-models',
    user: ownerAuth,
  });
  assert.equal(regularModels.status, 200);
  assert.deepEqual(regularModels.data, {
    models: ['en_US-lessac-medium'],
    multiVoice: false,
  });

  // Guest mutant-super-intelligence session returns logical dual voice IDs without host paths
  const mutantSession = createSession(guestUser.id, 'guest');
  updateSessionMetadata(mutantSession.id, {
    sourceProfile: 'mutant-super-intelligence',
    mergedProfiles: ['alpha', 'beta'],
  });
  const mutantModels = await handleGetVoiceModels({
    method: 'GET',
    path: '/api/voice-models',
    sessionId: mutantSession.id,
    user: guestAuth,
  });
  assert.equal(mutantModels.status, 200);
  assert.deepEqual(mutantModels.data, {
    models: ['en_US-amy-medium', 'en_US-amy-medium'],
    multiVoice: true,
    mergedProfiles: ['alpha', 'beta'],
  });
  assert.equal(JSON.stringify(mutantModels.data).includes(root), false);

  // /api/voice-status strips modelPath and serverUrl from real getTTSStatus() output
  const voiceStatusRes = await withUserContext(ownerAuth, () => handleGetVoiceStatus({
    method: 'GET',
    path: '/api/voice-status',
    user: ownerAuth,
  }));
  assert.equal(voiceStatusRes.status, 200);
  assert.equal(voiceStatusRes.data.tts.provider, 'piper');
  assert.equal('modelPath' in voiceStatusRes.data.tts, false);
  assert.equal('serverUrl' in voiceStatusRes.data.tts, false);
  assert.equal(JSON.stringify(voiceStatusRes.data).includes(root), false);
});
