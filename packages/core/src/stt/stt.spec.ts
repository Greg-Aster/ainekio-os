import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as childProcess from 'node:child_process';
import { after, beforeEach, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-stt-'));
process.env.METAHUMAN_ROOT = root;
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);
const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const sessions = await import('../auth/sessions.js');
let activeUser: { username: string } | null = { username: 'robot' };
mock.module('../auth/sessions.js', { namedExports: { ...sessions, getCurrentlyActiveUser: () => activeUser } });
const { withUserContext } = await import('../storage/context.js');
const { getProfilePaths, registerProfileStorageConfigGetter, systemPaths } = await import('../storage/path-builder.js');
const { initializeEncryption, lockProfile, unlockProfile } = await import('../security/encryption.js');
const { getProfileStorageConfig } = await import('../auth/users.js');
const { storageClient } = await import('../storage/storage-client.js');
let spawnFixture = (..._args: any[]): any => { throw new Error('Unexpected subprocess in STT fixture'); };
mock.module('node:child_process', { namedExports: {
  ...childProcess, spawn: (...args: any[]) => spawnFixture(...args),
} });
const voiceServices = await import('../tts/voice-service-manager.js');
let ensureFixture = async (..._args: any[]): Promise<any> => { throw new Error('Unexpected service startup in STT fixture'); };
let whisperServiceConfigOverride: Record<string, unknown> | null = null;
mock.module('../tts/voice-service-manager.js', { namedExports: {
  ...voiceServices,
  getVoiceServiceConfig: (id: any) => (
    id === 'whisper' && whisperServiceConfigOverride
      ? { ...voiceServices.getVoiceServiceConfig('whisper'), ...whisperServiceConfigOverride }
      : voiceServices.getVoiceServiceConfig(id)
  ),
  ensureVoiceServiceRunning: (...args: any[]) => ensureFixture(...args),
  getVoiceServiceStatus: async () => { throw new Error('Unexpected duplicate readiness polling'); },
} });
const { getSTTStatus, transcribeAudio, transcribeConversationalTurn } = await import('./stt.js');
const { WhisperService } = await import('./providers/whisper-service.js');
const originalFetch = globalThis.fetch;
const requests: FormData[] = [];
const requestUrls: string[] = [];
const requestRedirects: Array<string | undefined> = [];
fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
fs.writeFileSync(path.join(root, 'etc', 'voice.json'), JSON.stringify({ stt: { provider: 'whisper', whisper: {
  language: 'en',
  server: { useServer: true, autoStart: false },
} } }));

function name(username: string, value: string) {
  const file = getProfilePaths(username).personaCore;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ identity: { name: value } }));
}

beforeEach(() => {
  activeUser = { username: 'robot' };
  whisperServiceConfigOverride = null;
  name('robot', 'Ainekio');
  requests.length = 0;
  requestUrls.length = 0;
  requestRedirects.length = 0;
  globalThis.fetch = async (url, init) => {
    requestRedirects.push(init?.redirect);
    if (String(url).endsWith('/health')) return Response.json({ status: 'ready' });
    requestUrls.push(String(url));
    assert.equal(new URL(String(url)).pathname, '/transcribe');
    requests.push(init!.body as FormData);
    return Response.json({ text: 'And next year.', language: 'en', language_probability: 1 });
  };
});
after(() => {
  globalThis.fetch = originalFetch;
  mock.restoreAll();
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

test('robot microphone STT supplies the active persona name without rewriting recognized words', async () => {
  const audio = Buffer.from('fixture audio bytes');
  assert.equal(await transcribeAudio(audio), 'And next year.');
  assert.equal(requests[0].get('hotwords'), 'Ainekio');
  assert.deepEqual(Buffer.from(await (requests[0].get('file') as File).arrayBuffer()), audio);
});

test('authenticated profile wins over the background profile and name edits apply on the next request', async () => {
  name('other', 'Other Robot');
  await withUserContext({ userId: 'other', username: 'other', role: 'owner' }, async () => {
    await transcribeAudio(Buffer.from('audio'));
    name('other', 'Renamed Robot');
    await transcribeAudio(Buffer.from('audio'));
  });
  await transcribeAudio(Buffer.from('audio'));
  assert.deepEqual(requests.map(request => request.get('hotwords')), ['Other Robot', 'Renamed Robot', 'Ainekio']);
});

test('transcription without an active identity supplies no invented name', async () => {
  activeUser = null;
  assert.equal(await transcribeAudio(Buffer.from('audio')), 'And next year.');
  assert.equal(requests[0].has('hotwords'), false);
});

test('guest, anonymous, and missing persona core omit hotwords instead of throwing or leaking background owner', async () => {
  assert.equal(await transcribeAudio(Buffer.from('audio'), 'wav', { username: 'guest' }), 'And next year.');
  assert.equal(requests[0].has('hotwords'), false);

  assert.equal(await transcribeAudio(Buffer.from('audio'), 'wav', { username: 'anonymous' }), 'And next year.');
  assert.equal(requests[1].has('hotwords'), false);

  assert.equal(await transcribeAudio(Buffer.from('audio'), 'wav', { username: 'no-persona-user' }), 'And next year.');
  assert.equal(requests[2].has('hotwords'), false);
});

test('profile voice.json overrides global language freshly per request and AES-256 profiles fail closed when locked', async t => {
  const profileFile = getProfilePaths('lang-user').voiceConfig;
  fs.mkdirSync(path.dirname(profileFile), { recursive: true });
  fs.writeFileSync(profileFile, JSON.stringify({ stt: { whisper: { language: 'fr&inject=1' } } }));
  await transcribeAudio(Buffer.from('audio'), 'wav', { username: 'lang-user' });
  assert.match(requestUrls[0], /\?language=fr%26inject%3D1$/);
  assert.ok(requestRedirects.length > 0 && requestRedirects.every(r => r === 'error'));

  // Edit profile language and verify immediate refresh without process restart
  fs.writeFileSync(profileFile, JSON.stringify({ stt: { whisper: { language: 'de' } } }));
  await transcribeAudio(Buffer.from('audio'), 'wav', { username: 'lang-user' });
  assert.match(requestUrls[1], /\?language=de$/);

  // Encrypted AES-256 profile reads voice.json.enc when unlocked and fails closed when locked
  const aesRoot = path.join(root, 'profiles', 'stt-aes-alice');
  fs.mkdirSync(aesRoot, { recursive: true });
  const aesUser = `stt-aes-${process.pid}-${Date.now()}`;
  const prevUsersDb = systemPaths.usersDb;
  const usersDb = path.join(root, 'stt-users.json');
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'stt-alice-id',
      username: aesUser,
      role: 'owner',
      metadata: { profileStorage: { path: aesRoot, type: 'encrypted', encryption: { type: 'aes256' } } },
    }],
  }));
  systemPaths.usersDb = usersDb;
  registerProfileStorageConfigGetter(getProfileStorageConfig);
  initializeEncryption(aesRoot, 'stt-secret-pass');
  t.after(() => {
    lockProfile(aesRoot);
    systemPaths.usersDb = prevUsersDb;
  });

  const saved = storageClient.writeSync({
    username: aesUser,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'voice.json',
    data: JSON.stringify({ stt: { whisper: { language: 'ja' } } }),
    encoding: 'utf8',
  });
  assert.equal(saved.success, true);

  await transcribeAudio(Buffer.from('audio'), 'wav', { username: aesUser });
  assert.match(requestUrls[2], /\?language=ja$/);

  lockProfile(aesRoot);
  await assert.rejects(
    () => transcribeAudio(Buffer.from('audio'), 'wav', { username: aesUser }),
    /locked/i,
  );
  unlockProfile(aesRoot, 'stt-secret-pass');
});

test('machine-level Whisper config comes from voice-service-manager and omitted server defaults to server+autoStart', async () => {
  whisperServiceConfigOverride = { model: 'small.en', device: 'cuda', computeType: 'float16' };
  const status = await getSTTStatus('robot');
  assert.equal(status.model, 'small.en');
  assert.equal(status.device, 'cuda');
  assert.equal(status.computeType, 'float16');

  // Omitted server object on WhisperService must default to useServer: true, autoStart: true
  const service = new WhisperService({ model: 'small.en', device: 'cpu', computeType: 'int8', language: 'en' });
  assert.equal(await service.transcribe(Buffer.from('audio')), 'And next year.');
});

test('WhisperService enforces runtime audioFormat allowlist to block path traversal', async () => {
  const service = cliService();
  await assert.rejects(
    () => service.transcribe(Buffer.from('audio'), '../escape.wav' as any),
    /Unsupported audio format/,
  );
});

function cliService() {
  const python = path.join(root, 'venv', 'bin', 'python3');
  fs.mkdirSync(path.dirname(python), { recursive: true });
  // Exists for production configuration checks, but cannot execute a model.
  fs.writeFileSync(python, 'non-executable CLI fixture', { mode: 0o600 });
  return new WhisperService({ model: 'fixture', device: 'cpu', computeType: 'int8', language: 'en',
    server: { useServer: false, autoStart: false } });
}

function cliChild() {
  const killed: string[] = [];
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killedSignals: killed,
    kill: (sig?: string) => { killed.push(sig ?? 'SIGTERM'); return true; },
  });
  return child;
}

test('concurrent CLI requests transcribe their own audio and remove only their temporary files', async context => {
  const service = cliService();
  context.mock.method(Date, 'now', () => 123456);
  const jobs: { file: string; child: ReturnType<typeof cliChild> }[] = [];
  spawnFixture = (_python, args) => {
    const file = args[5];
    assert.ok(file);
    const child = cliChild(); jobs.push({ file, child }); return child;
  };
  try {
    const first = service.transcribe(Buffer.from('first utterance'), 'wav');
    const second = service.transcribe(Buffer.from('second utterance'), 'wav');
    assert.equal(jobs.length, 2);
    const contents = jobs.map(job => fs.readFileSync(job.file, 'utf8'));
    jobs.forEach((job, index) => {
      job.child.stdout.emit('data', Buffer.from(JSON.stringify({ text: contents[index], language: 'en', language_probability: 1 })));
      job.child.emit('close', 0);
    });
    assert.deepEqual(await Promise.all([first, second]), ['first utterance', 'second utterance']);
    assert.ok(jobs.every(job => !fs.existsSync(job.file)), 'Each request cleans its own file after child completion');
  } finally {
    spawnFixture = () => { throw new Error('Unexpected subprocess in STT fixture'); };
  }
});

test('CLI failures retain Unicode diagnostics split across pipe chunks', async () => {
  const service = cliService();
  const diagnostic = 'Unable to read /audio/你好-café-🤖.wav';
  spawnFixture = () => {
    const child = cliChild();
    queueMicrotask(() => {
      for (const byte of Buffer.from(diagnostic)) child.stderr.write(Buffer.from([byte]));
      child.stderr.end();
      child.stdout.end();
      child.emit('close', 1);
    });
    return child;
  };
  try {
    await assert.rejects(service.transcribe(Buffer.from('audio')), {
      message: `Whisper process exited with code 1: ${diagnostic}`,
    });
  } finally {
    spawnFixture = () => { throw new Error('Unexpected subprocess in STT fixture'); };
  }
});

test('CLI write failure removes its partial audio without launching transcription', async context => {
  const service = cliService();
  const write = fs.writeFileSync;
  const failure = new Error('Fixture storage write failed');
  let partial = '';
  context.mock.method(fs, 'writeFileSync', (file: any, data: any, options: any) => {
    if (String(file).includes('stt_')) {
      partial = String(file); write(file, Buffer.from('partial')); throw failure;
    }
    return write(file, data, options);
  });
  let spawned = false;
  spawnFixture = () => { spawned = true; throw new Error('A failed write cannot start a child'); };
  try {
    await assert.rejects(service.transcribe(Buffer.from('private utterance'), 'wav'), error => error === failure);
    assert.ok(partial);
    assert.equal(spawned, false);
    assert.equal(fs.existsSync(partial), false, 'A failed write must not retain partial private audio');
    assert.equal(fs.existsSync(path.dirname(partial)), false, 'Temp directory must also be removed');
  } finally {
    if (partial && fs.existsSync(partial)) fs.unlinkSync(partial);
    spawnFixture = () => { throw new Error('Unexpected subprocess in STT fixture'); };
  }
});


test('CLI configuration remains data when model paths and language contain Python syntax', async () => {
  cliService();
  const model = "models/robot's \\voice\nbase";
  const language = "en'); raise RuntimeError('config must remain data";
  const hotwords = "Ainekio's name\nquoted \"speech\"";
  const service = new WhisperService({ model, device: 'cuda', computeType: 'int8', language,
    server: { useServer: false, autoStart: false } });
  let file = '';
  spawnFixture = (_python, args) => {
    assert.equal(args[0], '-c');
    assert.equal(args[1].includes(model), false, 'Model configuration must not become executable source');
    assert.equal(args[1].includes(language), false, 'Language configuration must not become executable source');
    assert.deepEqual(args.slice(2, 5), [model, 'cuda', 'float16']);
    file = args[5];
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, 'utf8'), 'own audio');
    assert.deepEqual(args.slice(6), [language, hotwords]);
    const child = cliChild();
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ text: 'complete transcript', language: 'en', language_probability: 1 })));
      child.emit('close', 0);
    });
    return child;
  };
  try {
    assert.equal(await service.transcribe(Buffer.from('own audio'), 'wav', hotwords), 'complete transcript');
    assert.equal(fs.existsSync(file), false);
  } finally {
    spawnFixture = () => { throw new Error('Unexpected subprocess in STT fixture'); };
  }
});

test('CLI transcription kills child process and cleans temp dir when AbortSignal aborts', async () => {
  const service = cliService();
  const controller = new AbortController();
  let childRef: ReturnType<typeof cliChild> | undefined;
  let tempFile = '';
  spawnFixture = (_python, args) => {
    tempFile = args[5];
    childRef = cliChild();
    return childRef;
  };
  try {
    const promise = service.transcribe(Buffer.from('abort me'), 'wav', undefined, { signal: controller.signal });
    await new Promise<void>(resolve => setImmediate(resolve));
    controller.abort();
    await assert.rejects(promise, { name: 'AbortError' });
    assert.deepEqual(childRef?.killedSignals, ['SIGTERM']);
    assert.equal(fs.existsSync(tempFile), false);
  } finally {
    spawnFixture = () => { throw new Error('Unexpected subprocess in STT fixture'); };
  }
});


test('health deadline covers the response body and releases a stalled probe', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let signal: AbortSignal | undefined;
  let release: (() => void) | undefined;
  globalThis.fetch = async (_url, init) => {
    signal = init!.signal as AbortSignal;
    return { ok: true, json: () => new Promise((_resolve, reject) => {
      release = () => reject(new Error('Fixture cleanup'));
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
    }) } as Response;
  };
  const service = new WhisperService({ model: 'fixture', device: 'cpu', computeType: 'int8', language: 'en',
    server: { useServer: true, autoStart: false } });
  const status = service.getStatus();
  await new Promise<void>(resolve => setImmediate(resolve));
  try {
    context.mock.timers.tick(2000);
    assert.equal(signal!.aborted, true, 'The existing health deadline must remain active until JSON completes');
    assert.equal((await status).serverAvailable, false);
  } finally {
    release?.();
    await status;
  }
});


test('failed health probes release their deadline timer', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let signal: AbortSignal | undefined;
  globalThis.fetch = async (_url, init) => {
    signal = init!.signal as AbortSignal;
    throw new Error('Fixture connection refused');
  };
  const service = new WhisperService({ model: 'fixture', device: 'cpu', computeType: 'int8', language: 'en',
    server: { useServer: true, autoStart: false } });
  assert.equal((await service.getStatus()).serverAvailable, false);
  context.mock.timers.tick(2000);
  assert.equal(signal!.aborted, false, 'A completed failed probe must not retain a timer');
});


test('auto-start uses the readiness result from the service owner and forwards AbortSignal', async () => {
  let healthChecks = 0;
  let starts = 0;
  let forwardedSignal: AbortSignal | undefined;
  const controller = new AbortController();
  globalThis.fetch = async url => {
    if (String(url).endsWith('/health')) {
      healthChecks++;
      return Response.json({ status: 'loading' });
    }
    assert.equal(new URL(String(url)).pathname, '/transcribe');
    return Response.json({ text: 'Ready through the service owner.', language: 'en', language_probability: 1 });
  };
  ensureFixture = async (id, options) => {
    assert.equal(id, 'whisper');
    forwardedSignal = options?.signal;
    starts++;
    return { healthy: true, readiness: 'ready', health: { status: 'ready' } };
  };
  try {
    const service = new WhisperService({ model: 'fixture', device: 'cpu', computeType: 'int8', language: 'en',
      server: { useServer: true, autoStart: true } });
    assert.equal(
      await service.transcribe(Buffer.from('fixture'), 'wav', undefined, { signal: controller.signal }),
      'Ready through the service owner.',
    );
    assert.equal(starts, 1);
    assert.equal(healthChecks, 1);
    assert.equal(forwardedSignal, controller.signal);
  } finally {
    ensureFixture = async () => { throw new Error('Unexpected service startup in STT fixture'); };
  }
});

test('transcribeConversationalTurn forwards check_turn=true and reports incomplete vs complete turns', async () => {
  let turnCompleteFlag = false;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/health')) return Response.json({ status: 'ready', smart_turn_ready: true });
    requests.push(init!.body as FormData);
    return Response.json({
      text: turnCompleteFlag ? 'Walk forward.' : '',
      language: 'en',
      language_probability: 1,
      turn_complete: turnCompleteFlag,
      turn_probability: turnCompleteFlag ? 0.91 : 0.19,
    });
  };

  const incomplete = await transcribeConversationalTurn(Buffer.from('audio-1'), 'wav', { checkTurn: true });
  assert.equal(requests[0].get('check_turn'), 'true');
  assert.deepEqual(incomplete, { transcript: '', turnComplete: false, turnProbability: 0.19 });

  turnCompleteFlag = true;
  const complete = await transcribeConversationalTurn(Buffer.from('audio-2'), 'wav', { checkTurn: true });
  assert.equal(requests[1].get('check_turn'), 'true');
  assert.deepEqual(complete, { transcript: 'Walk forward.', turnComplete: true, turnProbability: 0.91 });
});
