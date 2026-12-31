import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

const root = mkdtempSync(path.join(os.tmpdir(), 'portal-status-'));
after(() => rmSync(root, { recursive: true, force: true }));
let llamaRunning = true;
let provider = 'llama-cpp';
let operatorConfig: Record<string, unknown> = {};
const model = () => ({ id: 'fixture', provider, model: 'fixture-model', options: { temperature: 0.6 } });
const registry = () => ({ version: 'fixture', models: { fixture: model() }, defaults: { persona: 'fixture' } });
mock.module('../../auth/identity.js', { namedExports: {
  loadPersonaCore: () => ({ identity: { name: 'Fixture' } }), loadDecisionRules: () => ({ trustLevel: 'observe' }),
} });
mock.module('../../memory/memory.js', { namedExports: { listActiveTasks: () => [] } });
mock.module('../../training/adapters.js', { namedExports: { getActiveAdapter: () => null } });
mock.module('../../models/model-resolver.js', { namedExports: { loadModelRegistry: registry, resolveModelForCognitiveMode: model } });
mock.module('../../graph/cognitive-mode.js', { namedExports: { loadCognitiveMode: () => ({ currentMode: 'dual' }) } });
mock.module('../../memory/vector-index.js', { namedExports: { getIndexStatus: async () => ({ exists: false }) } });
mock.module('../../models/llm-backend.js', { namedExports: {
  getBackendStatus: async () => ({ resolvedBackend: 'llama-cpp', health: llamaRunning ? 'healthy' : 'offline' }),
  detectAvailableBackends: async () => ({
    llamaCpp: { configured: true, running: llamaRunning, model: 'fixture-model' },
    ollama: { installed: true, running: true },
  }),
} });
mock.module('../../system/runtime-mode.js', { namedExports: { getRuntimeMode: () => ({ headless: false }) } });
mock.module('../../index.js', { namedExports: { systemPaths: { root, logs: root }, getProfilePaths: () => ({ episodic: root, etc: root }) } });
mock.module('../../settings/config.js', { namedExports: { loadCuriosityConfig: () => ({}), loadOperatorConfig: () => operatorConfig } });
mock.module('../../memory/memory-metrics-cache.js', { namedExports: { getMemoryMetrics: async () => ({ totalMemories: 0, memoriesByType: {} }) } });
let remoteFetchCalls: Array<{ serverUrl: string; auth?: { sessionId: string } }> = [];
let remoteCredsByUser: Record<string, { serverUrl: string; sessionId: string; username?: string } | null> = {};
let remoteHostSafeError: Error | null = null;
mock.module('./remote-server.js', { namedExports: {
  fetchRemoteModels: async (serverUrl: string, auth?: { sessionId: string }) => {
    remoteFetchCalls.push({ serverUrl, auth });
    return { success: true, models: [{ id: 'remote-model-1', model: 'qwen-remote', provider: 'remote-ollama' }] };
  },
  validateRemoteServerUrl: (rawUrl: unknown) => {
    if (typeof rawUrl !== 'string' || !rawUrl.startsWith('http://') && !rawUrl.startsWith('https://')) {
      return { ok: false as const, error: 'Invalid URL' };
    }
    if (rawUrl.includes('169.254.169.254') || rawUrl.includes('fd00:ec2::254') || rawUrl.includes('metadata.google.internal')) {
      return { ok: false as const, error: 'Server URL host is not allowed' };
    }
    return { ok: true as const, origin: new URL(rawUrl).origin };
  },
  assertResolvedRemoteHostSafe: async () => {
    if (remoteHostSafeError) throw remoteHostSafeError;
  },
} });
mock.module('../../models/llm-config.js', { namedExports: {
  loadRemoteServerCredentials: (username: string) => remoteCredsByUser[username] ?? null,
} });
mock.module('../../training/runpod-config.js', { namedExports: { hasRunpodCredentials: () => false } });
mock.module('../../tts/tts.js', { namedExports: { getTTSStatus: async () => ({ provider: 'kokoro', available: true }) } });
mock.module('../../storage/paths.js', { namedExports: { getProfilePaths: () => ({ root }) } });
const { handleGetStatus } = await import('./status.js');
const { handleGetVoiceStatus } = await import('./voice-status.js');

async function status() {
  const response = await handleGetStatus({ method: 'GET', path: '/api/status',
    user: { username: 'fixture', userId: 'fixture', role: 'owner', isAuthenticated: true } });
  assert.equal(response.status, 200);
  return response.data as {
    modelRoles: Record<string, { model: string | null; needsConfig?: boolean; unavailableReason?: string }>;
    systemHealth: { backendAvailability: { llamaCpp: { running: boolean } } };
  };
}

test('status agrees with backend health for running, offline and recovered llama.cpp roles', async () => {
  provider = 'llama-cpp';
  for (const running of [true, false, true]) {
    llamaRunning = running;
    const result = await status();
    assert.equal(result.systemHealth.backendAvailability.llamaCpp.running, running);
    assert.equal(result.modelRoles.persona.model, running ? 'fixture-model' : null);
    assert.equal(result.modelRoles.persona.needsConfig, running ? undefined : true);
  }
});

test('status retains existing Ollama and remote model reporting and excludes retired huggingface provider', async () => {
  for (provider of ['ollama', 'openai']) {
    assert.equal((await status()).modelRoles.persona.model, 'fixture-model');
  }
  provider = 'huggingface';
  const hfStatus = await status();
  assert.equal(hfStatus.modelRoles.persona.model, null);
  assert.equal(hfStatus.modelRoles.persona.needsConfig, true);
  provider = 'llama-cpp';
});

test('status reports bigBrother.enabled when operator config enables it OR any role uses big-brother', async () => {
  try {
    provider = 'llama-cpp';
    operatorConfig = { bigBrotherMode: { enabled: false, provider: 'codex' } };
    let res = await status() as any;
    assert.equal(res.systemHealth.backendAvailability.bigBrother.enabled, false);
    assert.equal(res.systemHealth.backendAvailability.bigBrother.provider, 'codex');

    operatorConfig = { bigBrotherMode: { enabled: true, provider: 'codex' } };
    res = await status() as any;
    assert.equal(res.systemHealth.backendAvailability.bigBrother.enabled, true);

    operatorConfig = { bigBrotherMode: { enabled: false, provider: 'codex' } };
    provider = 'big-brother';
    res = await status() as any;
    assert.equal(res.systemHealth.backendAvailability.bigBrother.enabled, true);
  } finally {
    provider = 'llama-cpp';
    operatorConfig = {};
  }
});


test('status retains real backend facts without publishing placeholder activity or storage counts', async () => {
  const result = await status();
  assert.equal('agentActivity' in result, false);
  assert.equal('storageUsed' in result.systemHealth, false);
});

test('voice status reports the synthesis owner without retired training metrics', async () => {
  const result = await handleGetVoiceStatus({ method: 'GET', path: '/api/voice-status',
    user: { username: 'fixture', userId: 'fixture', role: 'owner', isAuthenticated: true } });
  assert.equal(result.status, 200);
  const data = result.data as { tts: { provider: string; available: boolean }; username: string; training?: unknown };
  assert.equal(data.tts.provider, 'kokoro');
  assert.equal(data.tts.available, true);
  assert.equal(data.username, 'fixture');
  assert.equal('training' in data, false);
});

test('status skips remote-server probing for guest and unauthenticated sessions and requires server provider + per-user creds + host validation', async () => {
  const etcDir = path.join(root, 'etc');
  const backendPath = path.join(etcDir, 'llm-backend.json');
  mkdirSync(etcDir, { recursive: true });
  try {
    // Configure global etc/llm-backend.json with remote.provider === 'server' and a legacy global sessionId
    writeFileSync(backendPath, JSON.stringify({
      activeBackend: 'remote',
      remote: {
        provider: 'server',
        serverUrl: 'http://192.168.1.50:4321',
        credentials: { sessionId: 'global-leaked-session-should-never-be-used' },
      },
    }));
    remoteCredsByUser = {
      ownerUser: { serverUrl: 'http://192.168.1.99:4321', sessionId: 'owner-profile-session-1234' },
      guest: { serverUrl: 'http://192.168.1.50:4321', sessionId: 'guest-should-never-probe' },
    };
    remoteHostSafeError = null;

    // 1. Unauthenticated session never probes and hides serverUrl
    remoteFetchCalls = [];
    const unauthRes = await handleGetStatus({
      method: 'GET',
      path: '/api/status',
      user: { username: 'unauthenticated', userId: 'unauthenticated', role: 'guest', isAuthenticated: false },
    });
    assert.equal(unauthRes.status, 200);
    assert.equal(remoteFetchCalls.length, 0);
    assert.deepEqual(unauthRes.data.systemHealth.backendAvailability.remoteServer, {
      available: false,
      configured: false,
    });

    // 2. Authenticated guest session never probes and hides serverUrl
    remoteFetchCalls = [];
    const guestRes = await handleGetStatus({
      method: 'GET',
      path: '/api/status',
      user: { username: 'guest', userId: 'guest-id', role: 'guest', isAuthenticated: true },
    });
    assert.equal(guestRes.status, 200);
    assert.equal(remoteFetchCalls.length, 0);
    assert.deepEqual(guestRes.data.systemHealth.backendAvailability.remoteServer, {
      available: false,
      configured: false,
    });

    // 3. Authenticated owner uses per-user credentials (never global remote.credentials.sessionId)
    remoteFetchCalls = [];
    const ownerRes = await handleGetStatus({
      method: 'GET',
      path: '/api/status',
      user: { username: 'ownerUser', userId: 'owner-id', role: 'owner', isAuthenticated: true },
    });
    assert.equal(ownerRes.status, 200);
    assert.equal(remoteFetchCalls.length, 1);
    assert.equal(remoteFetchCalls[0].serverUrl, 'http://192.168.1.99:4321');
    assert.deepEqual(remoteFetchCalls[0].auth, { sessionId: 'owner-profile-session-1234' });
    assert.equal(ownerRes.data.systemHealth.backendAvailability.remoteServer.available, true);
    assert.equal(ownerRes.data.systemHealth.backendAvailability.remoteServer.serverUrl, 'http://192.168.1.99:4321');

    // 4. User without profile credentials does NOT receive global remote.credentials.sessionId
    remoteFetchCalls = [];
    const noCredsRes = await handleGetStatus({
      method: 'GET',
      path: '/api/status',
      user: { username: 'otherUser', userId: 'other-id', role: 'standard', isAuthenticated: true },
    });
    assert.equal(noCredsRes.status, 200);
    assert.equal(remoteFetchCalls.length, 1);
    assert.equal(remoteFetchCalls[0].serverUrl, 'http://192.168.1.50:4321');
    assert.equal(remoteFetchCalls[0].auth, undefined);

    // 5. Non-'server' remote provider (e.g. runpod) does NOT trigger remote-server probing
    writeFileSync(backendPath, JSON.stringify({
      activeBackend: 'remote',
      remote: {
        provider: 'runpod',
        serverUrl: 'http://192.168.1.50:4321',
      },
    }));
    remoteFetchCalls = [];
    const runpodRes = await handleGetStatus({
      method: 'GET',
      path: '/api/status',
      user: { username: 'ownerUser', userId: 'owner-id', role: 'owner', isAuthenticated: true },
    });
    assert.equal(runpodRes.status, 200);
    assert.equal(remoteFetchCalls.length, 0);
    assert.deepEqual(runpodRes.data.systemHealth.backendAvailability.remoteServer, {
      available: false,
      configured: false,
    });

    // 6. Disallowed URL fails validateRemoteServerUrl before fetchRemoteModels
    writeFileSync(backendPath, JSON.stringify({
      activeBackend: 'remote',
      remote: {
        provider: 'server',
        serverUrl: 'http://169.254.169.254',
      },
    }));
    remoteCredsByUser = {};
    remoteFetchCalls = [];
    const ssrfRes = await handleGetStatus({
      method: 'GET',
      path: '/api/status',
      user: { username: 'ownerUser', userId: 'owner-id', role: 'owner', isAuthenticated: true },
    });
    assert.equal(ssrfRes.status, 200);
    assert.equal(remoteFetchCalls.length, 0);
    assert.deepEqual(ssrfRes.data.systemHealth.backendAvailability.remoteServer, {
      available: false,
      configured: false,
    });

    // 7. DNS rebinding check failure blocks fetchRemoteModels
    writeFileSync(backendPath, JSON.stringify({
      activeBackend: 'remote',
      remote: {
        provider: 'server',
        serverUrl: 'http://rebind.example:4321',
      },
    }));
    remoteHostSafeError = new Error('Server URL resolves to a disallowed host address');
    remoteFetchCalls = [];
    const rebindRes = await handleGetStatus({
      method: 'GET',
      path: '/api/status',
      user: { username: 'ownerUser', userId: 'owner-id', role: 'owner', isAuthenticated: true },
    });
    assert.equal(rebindRes.status, 200);
    assert.equal(remoteFetchCalls.length, 0);
  } finally {
    remoteHostSafeError = null;
    remoteCredsByUser = {};
    rmSync(backendPath, { force: true });
  }
});
