import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import type { UnifiedRequest } from '../types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-model-backend-sec-'));
process.env.METAHUMAN_ROOT = root;
const prevGoogleKey = process.env.GOOGLE_API_KEY;
const prevGeminiKey = process.env.GEMINI_API_KEY;
const prevRunpodKey = process.env.RUNPOD_API_KEY;
delete process.env.GOOGLE_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.RUNPOD_API_KEY;

// Create stub llama-cpp-services launcher that records invocations
fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
const launcherLog = path.join(root, 'llama-launcher.log');
fs.writeFileSync(
  path.join(root, 'bin', 'llama-cpp-services'),
  `#!/bin/sh\necho "$@" >> "${launcherLog}"\nexit 0\n`,
  { mode: 0o755 },
);

const { setAuditEnabled } = await import('../../system/audit.js');
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
setAuditEnabled(false);
eventBus.disconnect();

// Mock terminal client for Big Brother session stop verification
let bbSessionState: {
  sessionOpen: boolean;
  processRunning: boolean;
  provider?: string;
  phase: string;
  error?: string;
  id?: string;
} = { sessionOpen: false, processRunning: false, phase: 'stopped' };
let bbStopCalls = 0;

const terminalClient = await import('../../terminal/client.js');
mock.module(new URL('../../terminal/client.ts', import.meta.url).href, {
  namedExports: {
    ...terminalClient,
    getBigBrotherSessionState: async () => bbSessionState,
    stopBigBrotherSession: async () => {
      bbStopCalls += 1;
      bbSessionState = { sessionOpen: false, processRunning: false, phase: 'stopped' };
    },
  },
});

const { createUser, updateUserMetadata } = await import('../../auth/users.js');
const { initializeEncryption, lockProfile, unlockProfile } = await import('../../security/encryption.js');
const { getProfilePaths } = await import('../../storage/paths.js');
const { saveUserCredentials } = await import('../../models/llm-config.js');
const { migrateModelRegistry, parseModelRegistry } = await import('../../models/model-resolver.js');
const { loadBackendConfig, saveBackendConfig } = await import('../../models/llm-backend.js');
const { routeRequest } = await import('../router.js');
const { handleLlmChat } = await import('./llm-proxy.js');
const {
  handleGetModelRegistry,
  handleAssignModelRole,
  handleUpdateModelSettings,
} = await import('./model-registry.js');
const { handleGetLlmBackendConfig, handleSetLlmBackendConfig } = await import('./llm-backend-config.js');
const { handleGetLlmBackendStatus } = await import('./llm-backend-status.js');
const { handleOllamaControl } = await import('./llm-backend-ollama.js');
const { handleGetEmbeddingsConfig, handleUpdateEmbeddingsConfig } = await import('./embeddings.js');
const { handleGetGpuStatus } = await import('./gpu-status.js');
const { handleGetGpuInfo } = await import('./gpu-info.js');
const { handleGetTrainingModels } = await import('./training-models.js');
const { handleGetRunpodConfig } = await import('./runpod-config.js');
const { handleValidateRunpodKey } = await import('./runpod-validate.js');
const { handleGetBigBrotherConfig, handleSetBigBrotherConfig } = await import('./big-brother-config.js');
const { handleBigBrotherStatus, handleBigBrotherControl } = await import('./big-brother-terminal.js');

after(() => {
  eventBus.disconnect();
  if (prevGoogleKey !== undefined) process.env.GOOGLE_API_KEY = prevGoogleKey;
  if (prevGeminiKey !== undefined) process.env.GEMINI_API_KEY = prevGeminiKey;
  if (prevRunpodKey !== undefined) process.env.RUNPOD_API_KEY = prevRunpodKey;
  fs.rmSync(root, { recursive: true, force: true });
});

const ownerUser = createUser('sec-owner', 'owner-pass-123', 'owner');
const stdUser = createUser('sec-standard', 'std-pass-123', 'standard');
const guestUser = createUser('guest', '', 'guest');

const unauth = { userId: '', username: '', role: 'guest' as const, isAuthenticated: false };
const guest = { userId: guestUser.id, username: 'guest', role: 'guest' as const, isAuthenticated: true };
const standard = { userId: stdUser.id, username: stdUser.username, role: 'standard' as const, isAuthenticated: true };
const owner = { userId: ownerUser.id, username: ownerUser.username, role: 'owner' as const, isAuthenticated: true };

function makeReq(
  method: UnifiedRequest['method'],
  routePath: string,
  user: UnifiedRequest['user'],
  body?: unknown,
  query?: Record<string, string>,
): UnifiedRequest {
  return { method, path: routePath, user, body, query };
}

test('direct handlers and router enforce fail-closed 401/403 RBAC across all model, backend, GPU, RunPod, and Big Brother endpoints', async () => {
  const ownerOnlyChecks: Array<{
    label: string;
    method: UnifiedRequest['method'];
    path: string;
    direct: (user: UnifiedRequest['user']) => Promise<{ status: number }>;
  }> = [
    { label: 'POST /api/llm/chat', method: 'POST', path: '/api/llm/chat', direct: u => handleLlmChat(makeReq('POST', '/api/llm/chat', u, { messages: [{ role: 'user', content: 'hi' }] })) },
    { label: 'GET /api/system/gpu-info', method: 'GET', path: '/api/system/gpu-info', direct: u => handleGetGpuInfo(makeReq('GET', '/api/system/gpu-info', u)) },
    { label: 'GET /api/training-models', method: 'GET', path: '/api/training-models', direct: u => handleGetTrainingModels(makeReq('GET', '/api/training-models', u)) },
    { label: 'GET /api/gpu-status', method: 'GET', path: '/api/gpu-status', direct: u => handleGetGpuStatus(makeReq('GET', '/api/gpu-status', u)) },
    { label: 'GET /api/big-brother-config', method: 'GET', path: '/api/big-brother-config', direct: u => handleGetBigBrotherConfig(makeReq('GET', '/api/big-brother-config', u)) },
    { label: 'POST /api/big-brother-config', method: 'POST', path: '/api/big-brother-config', direct: u => handleSetBigBrotherConfig(makeReq('POST', '/api/big-brother-config', u, { enabled: false })) },
    { label: 'GET /api/big-brother-status', method: 'GET', path: '/api/big-brother-status', direct: u => handleBigBrotherStatus(makeReq('GET', '/api/big-brother-status', u)) },
    { label: 'POST /api/big-brother-status', method: 'POST', path: '/api/big-brother-status', direct: u => handleBigBrotherControl(makeReq('POST', '/api/big-brother-status', u, { action: 'stop' })) },
    { label: 'GET /api/llm-backend/config', method: 'GET', path: '/api/llm-backend/config', direct: u => handleGetLlmBackendConfig(makeReq('GET', '/api/llm-backend/config', u)) },
    { label: 'PUT /api/llm-backend/config', method: 'PUT', path: '/api/llm-backend/config', direct: u => handleSetLlmBackendConfig(makeReq('PUT', '/api/llm-backend/config', u, { activeBackend: 'ollama' })) },
    { label: 'POST /api/llm-backend/ollama', method: 'POST', path: '/api/llm-backend/ollama', direct: u => handleOllamaControl(makeReq('POST', '/api/llm-backend/ollama', u, { action: 'stop' })) },
    { label: 'GET /api/runpod/config', method: 'GET', path: '/api/runpod/config', direct: u => handleGetRunpodConfig(makeReq('GET', '/api/runpod/config', u)) },
    { label: 'POST /api/runpod/validate', method: 'POST', path: '/api/runpod/validate', direct: u => handleValidateRunpodKey(makeReq('POST', '/api/runpod/validate', u, { apiKey: 'test' })) },
    { label: 'POST /api/embeddings', method: 'POST', path: '/api/embeddings', direct: u => handleUpdateEmbeddingsConfig(makeReq('POST', '/api/embeddings', u, { indexContentMode: 'user' })) },
  ];

  for (const item of ownerOnlyChecks) {
    assert.equal((await item.direct(unauth)).status, 401, `direct ${item.label} unauth`);
    assert.equal((await item.direct(guest)).status, 403, `direct ${item.label} guest`);
    assert.equal((await item.direct(standard)).status, 403, `direct ${item.label} standard`);
    assert.equal((await routeRequest(makeReq(item.method, item.path, unauth, {}))).status, 401, `router ${item.label} unauth`);
    assert.equal((await routeRequest(makeReq(item.method, item.path, guest, {}))).status, 403, `router ${item.label} guest`);
    assert.equal((await routeRequest(makeReq(item.method, item.path, standard, {}))).status, 403, `router ${item.label} standard`);
  }

  // gpu-status must fail closed even if called without req.user
  assert.equal((await handleGetGpuStatus({} as UnifiedRequest)).status, 401);

  // Guest blocked from /api/model-registry (GET/POST/PUT), /api/llm-backend/status, and /api/embeddings GET
  const guestModelsPath = path.join(getProfilePaths('guest').etc, 'models.json');
  assert.equal((await handleGetModelRegistry(makeReq('GET', '/api/model-registry', unauth))).status, 401);
  assert.equal((await handleGetModelRegistry(makeReq('GET', '/api/model-registry', guest))).status, 403);
  assert.equal((await handleAssignModelRole(makeReq('POST', '/api/model-registry', guest, { role: 'persona', modelId: 'default.persona' }))).status, 403);
  assert.equal((await handleUpdateModelSettings(makeReq('PUT', '/api/model-registry', guest, { modelId: 'default.persona', capabilities: ['text'] }))).status, 403);
  assert.equal(fs.existsSync(guestModelsPath), false, 'Guest access must never create profiles/guest/etc/models.json');

  assert.equal((await handleGetLlmBackendStatus(makeReq('GET', '/api/llm-backend/status', unauth))).status, 401);
  assert.equal((await handleGetLlmBackendStatus(makeReq('GET', '/api/llm-backend/status', guest))).status, 403);
  assert.equal((await handleGetEmbeddingsConfig(makeReq('GET', '/api/embeddings', unauth))).status, 401);
  assert.equal((await handleGetEmbeddingsConfig(makeReq('GET', '/api/embeddings', guest))).status, 403);

  // Retired /api/model-info returns 404
  assert.equal((await routeRequest(makeReq('GET', '/api/model-info', owner))).status, 404);
});

test('llm-backend/config strips credentials, blocks mass assignment and SSRF, and ollama control removes unload action', async () => {
  const backendFile = path.join(root, 'etc', 'llm-backend.json');
  fs.writeFileSync(backendFile, JSON.stringify({
    activeBackend: 'ollama',
    preferredLocalBackend: 'ollama',
    llamaCpp: {
      endpoint: 'http://127.0.0.1:8080',
      model: 'local-qwen',
      contextWindow: 4096,
      maxTokens: -1,
      temperature: 0.7,
      topP: 0.9,
      enableThinking: false,
      capabilities: ['text'],
    },
    ollama: {
      endpoint: 'http://127.0.0.1:11434',
      autoStart: false,
      defaultModel: 'qwen3.5:9b',
      contextWindow: 8192,
      maxTokens: 2048,
      temperature: 0.7,
      topP: 0.9,
      topK: 40,
      minP: 0,
      repeatPenalty: 1.1,
      seed: null,
      keepAlive: '5m',
      enableThinking: false,
    },
    remote: {
      provider: 'server',
      serverUrl: 'http://127.0.0.1:4321',
      model: 'remote-qwen',
      credentials: { username: 'secret-user', sessionId: 'secret-session-token' },
    },
  }, null, 2));
  loadBackendConfig(true);

  const getRes = await handleGetLlmBackendConfig(makeReq('GET', '/api/llm-backend/config', owner));
  assert.equal(getRes.status, 200);
  assert.equal('credentials' in (getRes.data.remote || {}), false, 'GET /api/llm-backend/config must strip remote.credentials');

  // Reject invalid shapes, invalid preferredLocalBackend, non-boolean autoStart, and SSRF URLs
  for (const badBody of [
    null,
    ['not-an-object'],
    { ollama: ['array'] },
    { llamaCpp: 'not-object' },
    { remote: null },
    { preferredLocalBackend: 'invalid' },
    { ollama: { autoStart: 'yes' } },
    { ollama: { endpoint: 'http://169.254.169.254' } },
    { ollama: { endpoint: 'http://[fe80::1]:11434' } },
    { ollama: { endpoint: 'http://0.0.0.0:11434' } },
    { ollama: { endpoint: 'http://user:pass@127.0.0.1:11434' } },
    { ollama: { endpoint: 'http://127.0.0.1:11434?x=1' } },
    { ollama: { endpoint: 'http://127.0.0.1:11434/api' } },
    { llamaCpp: { endpoint: 'http://169.254.169.254:8080' } },
    { remote: { provider: 'server', serverUrl: 'http://169.254.169.254' } },
    { remote: { provider: 'invalid-provider' } },
  ]) {
    const res = await handleSetLlmBackendConfig(makeReq('PUT', '/api/llm-backend/config', owner, badBody));
    assert.equal(res.status, 400, `Expected 400 for body=${JSON.stringify(badBody)}`);
  }

  // Whitelisted patch ignores mass-assigned fields and remote.credentials
  const putRes = await handleSetLlmBackendConfig(makeReq('PUT', '/api/llm-backend/config', owner, {
    activeBackend: 'auto',
    preferredLocalBackend: 'llama-cpp',
    injectedTopLevel: 'evil',
    ollama: { autoStart: true, injectedOllama: 'evil' },
    remote: { provider: 'server', serverUrl: 'http://127.0.0.1:4321', credentials: { sessionId: 'injected' } },
  }));
  assert.equal(putRes.status, 200);
  assert.equal('credentials' in (putRes.data.config.remote || {}), false);
  const persisted = JSON.parse(fs.readFileSync(backendFile, 'utf8'));
  assert.equal('injectedTopLevel' in persisted, false);
  assert.equal('injectedOllama' in persisted.ollama, false);
  assert.equal('credentials' in (persisted.remote || {}), false, 'PUT must never persist remote.credentials');

  // Removed unload action returns 400
  const unloadRes = await handleOllamaControl(makeReq('POST', '/api/llm-backend/ollama', owner, { action: 'unload' }));
  assert.equal(unloadRes.status, 400);
});

test('llm-backend/status redacts host paths for all callers and redacts internal endpoints for non-owners', async () => {
  const stdStatus = await handleGetLlmBackendStatus(makeReq('GET', '/api/llm-backend/status', standard));
  assert.equal(stdStatus.status, 200);
  assert.equal('sharedArtifacts' in (stdStatus.data.available || {}), false, 'sharedArtifacts must be returned once at top level');
  assert.equal('endpoint' in (stdStatus.data.active || {}), false);
  assert.equal('endpoint' in (stdStatus.data.config.llamaCpp || {}), false);
  assert.equal('endpoint' in (stdStatus.data.config.ollama || {}), false);
  assert.equal('serverUrl' in (stdStatus.data.config.remote || {}), false);
  for (const artifact of stdStatus.data.sharedArtifacts || []) {
    assert.equal('path' in artifact, false);
    assert.equal('manifestPath' in artifact, false);
  }

  const ownerStatus = await handleGetLlmBackendStatus(makeReq('GET', '/api/llm-backend/status', owner));
  assert.equal(ownerStatus.status, 200);
  assert.equal(typeof ownerStatus.data.config.ollama.endpoint, 'string');
  assert.equal(typeof ownerStatus.data.config.llamaCpp.endpoint, 'string');
  for (const artifact of ownerStatus.data.sharedArtifacts || []) {
    assert.equal('path' in artifact, false);
    assert.equal('manifestPath' in artifact, false);
  }
});

test('retired legacy /api/ollama/loras routes return 404', async () => {
  const getRes = await routeRequest(makeReq('GET', '/api/ollama/loras', owner, undefined, { model: 'llama3.2:3b' }));
  assert.equal(getRes.status, 404);

  const putRes = await routeRequest(makeReq('PUT', '/api/ollama/loras', owner, {
    adapterName: 'does-not-exist',
    baseModel: 'llama3.2:3b',
  }));
  assert.equal(putRes.status, 404);
});

test('RunPod config redacts plaintext apiKey and RunPod validate uses Bearer header, redirect:error, and key-safe 500s', async () => {
  const runpodPath = path.join(getProfilePaths(owner.username).etc, 'runpod.json');
  fs.mkdirSync(path.dirname(runpodPath), { recursive: true });
  fs.writeFileSync(runpodPath, JSON.stringify({
    apiKey: 'rpa_SUPER_SECRET_KEY_6789',
    templateId: 'tpl-123',
    gpuType: 'NVIDIA RTX 4090',
  }));

  const cfgRes = await handleGetRunpodConfig(makeReq('GET', '/api/runpod/config', owner));
  assert.equal(cfgRes.status, 200);
  assert.equal('apiKey' in cfgRes.data, false, 'GET /api/runpod/config must NEVER return plaintext apiKey');
  assert.equal(cfgRes.data.configured, true);
  assert.equal(cfgRes.data.hasApiKey, true);
  assert.equal(cfgRes.data.apiKeyPreview, '••••6789');
  assert.equal(cfgRes.data.templateId, 'tpl-123');
  assert.equal(cfgRes.data.gpuType, 'NVIDIA RTX 4090');

  // Header CRLF injection rejected
  assert.equal((await handleValidateRunpodKey(makeReq('POST', '/api/runpod/validate', owner, { apiKey: 'abc\r\nX-Injected: 1' }))).status, 400);

  const prevFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  let throwSecretError = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedInit = init;
    if (throwSecretError) {
      throw new Error('Upstream error leaking rpa_SUPER_SECRET_KEY_6789');
    }
    return Response.json({ data: { myself: { id: 'rp-user-1', email: 'owner@example.invalid' } } });
  }) as typeof fetch;

  try {
    const okRes = await handleValidateRunpodKey(makeReq('POST', '/api/runpod/validate', owner, {
      apiKey: 'rpa_SUPER_SECRET_KEY_6789',
    }));
    assert.equal(okRes.status, 200);
    assert.equal(okRes.data.valid, true);
    assert.equal(capturedUrl, 'https://api.runpod.io/graphql');
    assert.equal(capturedUrl.includes('api_key='), false, 'API key must never be placed in query string');
    assert.equal(capturedInit?.redirect, 'error');
    assert.ok(capturedInit?.signal instanceof AbortSignal);
    const headers = capturedInit?.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer rpa_SUPER_SECRET_KEY_6789');

    throwSecretError = true;
    const errRes = await handleValidateRunpodKey(makeReq('POST', '/api/runpod/validate', owner, {
      apiKey: 'rpa_SUPER_SECRET_KEY_6789',
    }));
    assert.equal(errRes.status, 500);
    assert.equal(errRes.error?.includes('rpa_SUPER_SECRET_KEY_6789'), false, '500 error must never leak RunPod API key');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('Big Brother config validates every field and unconditionally stops open sessions when disabled', async () => {
  for (const badBody of [
    null,
    ['bad'],
    { provider: 'unknown' },
    { model: '-dangerous-flag' },
    { model: 'bad\nmodel' },
    { model: 'has space' },
    { model: 123 },
    { reasoningEffort: 'ludicrous' },
    { reasoningEffort: 42 },
    { enabled: 'true' },
    { delegateAll: 1 },
    { maxRetries: -1 },
    { maxRetries: 1.5 },
  ]) {
    const res = await handleSetBigBrotherConfig(makeReq('POST', '/api/big-brother-config', owner, badBody));
    assert.equal(res.status, 400, `Expected 400 for body=${JSON.stringify(badBody)}`);
  }

  // Provide fixture backend default model via etc/tool-executor.json (no hardcoded model IDs in runtime code)
  fs.writeFileSync(path.join(root, 'etc', 'tool-executor.json'), JSON.stringify({
    backends: {
      codex: { modelId: 'fixture-codex-default' },
    },
  }));

  // First ensure enabled is already false in saved operator.json
  const initRes = await handleSetBigBrotherConfig(makeReq('POST', '/api/big-brother-config', owner, {
    enabled: false,
    provider: 'codex',
    model: '',
    reasoningEffort: '',
  }));
  assert.equal(initRes.status, 200);
  assert.equal(initRes.data.config.model, 'fixture-codex-default', 'Empty model resets to configured provider default');
  assert.equal(initRes.data.config.reasoningEffort, undefined);

  // Even when previousEnabled is already false, sending enabled: false MUST stop an open session
  bbSessionState = { sessionOpen: true, processRunning: true, provider: 'codex', phase: 'running', id: 'sess-1' };
  const beforeStops = bbStopCalls;
  const disableAgain = await handleSetBigBrotherConfig(makeReq('POST', '/api/big-brother-config', owner, { enabled: false }));
  assert.equal(disableAgain.status, 200);
  assert.equal(bbStopCalls, beforeStops + 1, 'enabled: false must stop any active/open Big Brother session even when previousEnabled was false');
});

test('model-registry enforces AES-256 lock (423), read-only fallback, Gemini provider match, H5 collapsed-model save, path stripping, default resolution, and non-owner limits', async () => {
  // 1. Setup standard user registry with a persisted default alias and a llama-cpp adapter with raw host paths
  const stdModelsPath = path.join(getProfilePaths(standard.username).etc, 'models.json');
  fs.mkdirSync(path.dirname(stdModelsPath), { recursive: true });
  const stdRegistry = migrateModelRegistry(parseModelRegistry({
    version: '1.0.0',
    description: 'Standard fixture registry',
    defaults: { persona: 'default.persona', orchestrator: 'default.orchestrator' },
    cognitiveModeMappings: {
      dual: { persona: 'dual.only' },
    },
    models: {
      'default.orchestrator': {
        provider: 'ollama',
        model: 'qwen3.5:9b',
        roles: ['orchestrator'],
        capabilities: ['text'],
        description: 'Persisted orchestrator',
        adapters: [],
        options: {},
      },
      'default.persona': {
        provider: 'ollama',
        model: 'qwen3.5:9b',
        roles: ['persona'],
        capabilities: ['text'],
        description: 'Persisted persona',
        adapters: [],
        options: {},
      },
      'dual.only': {
        provider: 'ollama',
        model: 'dual-model:latest',
        roles: ['persona'],
        capabilities: ['text'],
        description: 'Dual-only model',
        adapters: [],
        options: {},
      },
      'adapted.local': {
        provider: 'llama-cpp',
        model: 'shared-2b',
        roles: [],
        capabilities: ['text'],
        description: 'Adapted model',
        adapters: ['/home/host-user/secret/adapters/task.gguf'],
        options: {
          endpoint: 'http://127.0.0.1:8085',
          lora: [{ path: '/home/host-user/secret/adapters/task.gguf', scale: 1 }],
        },
        metadata: {
          artifactPath: '/home/host-user/secret/adapters/task.gguf',
          evaluationReport: '/home/host-user/secret/eval/report.json',
          baseArtifact: '/home/host-user/secret/base.gguf',
          trainingProvenance: '/home/host-user/secret/prov.json',
          promotionDecision: { currentReport: '/home/host-user/secret/current.json', ownerApproval: null },
        },
      },
    },
  })).registry;
  fs.writeFileSync(stdModelsPath, JSON.stringify(stdRegistry, null, 2));

  // Save ONLY an OpenAI key for standard user (NO Gemini key!) — must NOT trigger cross-provider Gemini discovery
  saveUserCredentials(standard.username, { openai: { apiKey: 'sk-openai-only' } });

  // Configure llama.cpp in backend config with a model NOT in registry.models
  saveBackendConfig({
    activeBackend: 'llama-cpp',
    llamaCpp: {
      endpoint: 'http://127.0.0.1:8080',
      model: 'unregistered-llama-model',
      contextWindow: 4096,
      maxTokens: -1,
      temperature: 0.7,
      topP: 0.9,
      enableThinking: false,
      capabilities: ['text'],
    },
  });

  const getRes = await handleGetModelRegistry(makeReq('GET', '/api/model-registry', standard));
  assert.equal(getRes.status, 200);
  const data = getRes.data;

  // Dead sharedArtifacts removed
  assert.equal('sharedArtifacts' in data, false);

  // Gemini must NOT be advertised when only OpenAI credentials exist
  assert.equal(data.availableModels.some((m: any) => m.provider === 'gemini'), false);

  // Synthesized llamaConfig entry not in registry.models must be 'runtime-discovery' (H5 fix)
  const synthesizedLlama = data.availableModels.find((m: any) => m.id === 'llama-cpp.unregistered-llama-model');
  assert.ok(synthesizedLlama);
  assert.equal(synthesizedLlama.source, 'runtime-discovery');

  // Persisted collapsed entry keeps a persisted user-registry ID (not overwritten by runtime ID)
  const collapsedOllama = data.availableModels.find((m: any) => m.provider === 'ollama' && m.model === 'qwen3.5:9b');
  assert.ok(collapsedOllama);
  assert.equal(collapsedOllama.source, 'user-registry');
  assert.equal(collapsedOllama.id, 'default.orchestrator');

  // H5: PUT /api/model-registry succeeds BOTH with persisted ID and with collapsed provider-native alias
  const putDirect = await handleUpdateModelSettings(makeReq('PUT', '/api/model-registry', standard, {
    modelId: collapsedOllama.id,
    capabilities: ['text', 'image'],
    options: { contextWindow: 16384, enableThinking: true },
  }));
  assert.equal(putDirect.status, 200);

  const putCollapsedAlias = await handleUpdateModelSettings(makeReq('PUT', '/api/model-registry', standard, {
    modelId: 'ollama.qwen3.5:9b',
    options: { contextWindow: 24576 },
  }));
  assert.equal(putCollapsedAlias.status, 200);
  const updatedDisk = JSON.parse(fs.readFileSync(stdModelsPath, 'utf8'));
  assert.equal(updatedDisk.models['default.orchestrator'].options.contextWindow, 24576);
  assert.equal(updatedDisk.models['default.persona'].options.contextWindow, 24576);

  // GET without cognitiveMode resolves against registry.defaults, NOT 'dual' cognitiveModeMappings
  assert.equal(data.resolvedRoles.persona.id, 'default.persona');
  assert.notEqual(data.resolvedRoles.persona.id, 'dual.only');

  // Raw host filesystem paths stripped from GET response
  const adapted = data.availableModels.find((m: any) => m.id === 'adapted.local');
  assert.ok(adapted);
  assert.deepEqual(adapted.adapters, ['task.gguf']);
  assert.deepEqual(adapted.options.lora, [{ path: 'task.gguf', scale: 1 }]);
  assert.equal(adapted.metadata.artifactPath, undefined);
  assert.equal(adapted.metadata.evaluationReport, undefined);
  assert.equal(adapted.metadata.baseArtifact, undefined);
  assert.equal(adapted.metadata.trainingProvenance, undefined);
  assert.equal(adapted.metadata.promotionDecision?.currentReport, undefined);
  assert.equal(JSON.stringify(data).includes('/home/host-user/secret'), false);

  // Dead globalSettings write path removed
  assert.equal((await handleUpdateModelSettings(makeReq('PUT', '/api/model-registry', owner, {
    globalSettings: { includePersonaSummary: true },
  }))).status, 400);

  // Non-owner cannot assign Big Brother models or launch host llama-cpp services
  assert.equal((await handleAssignModelRole(makeReq('POST', '/api/model-registry', standard, {
    role: 'persona',
    modelId: 'big-brother.configured',
  }))).status, 403);
  assert.equal((await handleAssignModelRole(makeReq('POST', '/api/model-registry', standard, {
    role: 'persona',
    modelId: 'big-brother.codex',
  }))).status, 403);

  fs.rmSync(launcherLog, { force: true });
  const stdAssign = await handleAssignModelRole(makeReq('POST', '/api/model-registry', standard, {
    role: 'persona',
    modelId: 'adapted.local',
  }));
  assert.equal(stdAssign.status, 200);
  assert.equal(fs.existsSync(launcherLog), false, 'Non-owner role assignment must not trigger host service starts');

  // Auto-registration validation rejects empty/invalid IDs and unverified ollama models
  for (const badModelId of [
    'ollama.',
    'ollama.   ',
    'ollama.nonexistent-model:latest',
    'gemini.',
    'gemini.bad model!',
    'remote-server:',
    'remote-server:remote-ollama-',
    'remote-server:invalid-prefix-foo',
  ]) {
    const res = await handleAssignModelRole(makeReq('POST', '/api/model-registry', owner, {
      role: 'persona',
      modelId: badModelId,
    }));
    assert.equal(res.status, 400, `Expected 400 for auto-register modelId=${badModelId}`);
  }

  // 2. AES-256 encrypted profile uses storageClient and returns 423 when locked
  const encUser = createUser('sec-aes-user', 'aes-pass-123', 'standard');
  const encRoot = path.join(root, 'profiles', encUser.username);
  fs.mkdirSync(encRoot, { recursive: true });
  updateUserMetadata(encUser.id, {
    profileStorage: { path: encRoot, type: 'encrypted', encryption: { type: 'aes256', useLoginPassword: true } },
  });
  initializeEncryption(encRoot, 'aes-pass-123');
  const encAuth = { userId: encUser.id, username: encUser.username, role: 'standard' as const, isAuthenticated: true };
  try {
    const unlockedGet = await handleGetModelRegistry(makeReq('GET', '/api/model-registry', encAuth));
    assert.equal(unlockedGet.status, 200);
    assert.equal(fs.existsSync(path.join(encRoot, 'etc', 'models.json.enc')), true, 'AES-256 profile must store models.json.enc');
    assert.equal(fs.existsSync(path.join(encRoot, 'etc', 'models.json')), false, 'AES-256 profile must not leave plaintext models.json');

    lockProfile(encRoot);
    assert.equal((await handleGetModelRegistry(makeReq('GET', '/api/model-registry', encAuth))).status, 423);
    assert.equal((await handleAssignModelRole(makeReq('POST', '/api/model-registry', encAuth, { role: 'persona', modelId: 'default.persona' }))).status, 423);
    assert.equal((await handleUpdateModelSettings(makeReq('PUT', '/api/model-registry', encAuth, { modelId: 'default.persona', capabilities: ['text'] }))).status, 423);

    unlockProfile(encRoot, 'aes-pass-123');
    assert.equal((await handleGetModelRegistry(makeReq('GET', '/api/model-registry', encAuth))).status, 200);
  } finally {
    lockProfile(encRoot);
  }

  // 3. Read-only fallback storage blocks writes cleanly
  const fallbackUser = createUser('sec-fallback-user', 'fb-pass-123', 'standard');
  updateUserMetadata(fallbackUser.id, {
    profileStorage: {
      path: path.join(root, 'missing-external-mount', 'profile'),
      type: 'external',
      fallbackBehavior: 'readonly',
    },
  });
  const fbAuth = { userId: fallbackUser.id, username: fallbackUser.username, role: 'standard' as const, isAuthenticated: true };
  const fbGet = await handleGetModelRegistry(makeReq('GET', '/api/model-registry', fbAuth));
  assert.equal(fbGet.status, 403, 'Read-only fallback must block initial registry write');
});

test('gpu-status uses async execFile honoring req.signal, guards zero/NA VRAM against NaN/Infinity, and sanitizes 500s', async () => {
  const fakeBinDir = path.join(root, 'fake-nvidia-bin');
  fs.mkdirSync(fakeBinDir, { recursive: true });
  const fakeNvidiaSmi = path.join(fakeBinDir, 'nvidia-smi');
  const prevPath = process.env.PATH || '';

  const writeStub = (script: string) => {
    fs.writeFileSync(fakeNvidiaSmi, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  };

  process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath}`;
  try {
    // 1. Zero / [N/A] total VRAM never produces NaN, Infinity, or null
    writeStub(`
case "$1" in
  --query-gpu=*) echo "0, ZeroVRAM GPU, 0, 0, 0, [N/A], [N/A]" ;;
  --query-compute-apps=*) echo "" ;;
esac
`);
    const zeroRes = await handleGetGpuStatus(makeReq('GET', '/api/gpu-status', owner));
    assert.equal(zeroRes.status, 200);
    assert.equal(zeroRes.data.gpus.length, 1);
    assert.equal(zeroRes.data.gpus[0].memory.usedPercent, 0);
    assert.equal(zeroRes.data.gpus[0].memory.freePercent, 0);
    assert.equal(Number.isFinite(zeroRes.data.gpus[0].memory.usedPercent), true);
    assert.equal(Number.isFinite(zeroRes.data.gpus[0].memory.freePercent), true);
    assert.equal(zeroRes.data.gpus[0].utilization.gpu, 0);
    assert.equal(zeroRes.data.gpus[0].utilization.memory, 0);

    // 2. Normal measured output calculates integer percentages cleanly
    writeStub(`
case "$1" in
  --query-gpu=*) echo "0, Test RTX, 24576, 12288, 12288, 65, 42" ;;
  --query-compute-apps=*) echo "4242, llama-server, 12000 MiB" ;;
esac
`);
    const okRes = await handleGetGpuStatus(makeReq('GET', '/api/gpu-status', owner));
    assert.equal(okRes.status, 200);
    assert.equal(okRes.data.gpus[0].memory.usedPercent, 50);
    assert.equal(okRes.data.gpus[0].memory.freePercent, 50);
    assert.deepEqual(okRes.data.processes, [{ pid: 4242, name: 'llama-server', memory: 12000 }]);

    // 3. Failure output is sanitized (no raw stderr / host paths in HTTP 500)
    writeStub(`echo "SECRET_NVIDIA_ERR /var/private/driver" >&2; exit 1`);
    const failRes = await handleGetGpuStatus(makeReq('GET', '/api/gpu-status', owner));
    assert.equal(failRes.status, 500);
    assert.equal(failRes.error, 'Failed to query GPU status');
    assert.equal(failRes.error?.includes('SECRET_NVIDIA_ERR'), false);

    // 4. Aborted req.signal cancels async execFile cleanly
    const controller = new AbortController();
    controller.abort();
    const abortedRes = await handleGetGpuStatus({
      ...makeReq('GET', '/api/gpu-status', owner),
      signal: controller.signal,
    });
    assert.equal(abortedRes.status, 500);
    assert.equal(abortedRes.error, 'Failed to query GPU status');
  } finally {
    process.env.PATH = prevPath;
  }
});

test('POST /api/llm/chat via router returns 503 when resolvedBackend is remote or offline', async () => {
  // Configured for remote -> resolvedBackend === 'remote' -> must return 503 (never 500)
  saveBackendConfig({
    activeBackend: 'remote',
    remote: { provider: 'server', serverUrl: 'http://127.0.0.1:4321', model: 'remote-qwen' },
  });
  const remoteRes = await routeRequest(makeReq('POST', '/api/llm/chat', owner, {
    messages: [{ role: 'user', content: 'hello' }],
  }));
  assert.equal(remoteRes.status, 503);

  // Configured for unreachable local llama-cpp -> resolvedBackend === 'offline' -> must return 503 (never 500)
  saveBackendConfig({
    activeBackend: 'llama-cpp',
    llamaCpp: {
      endpoint: 'http://127.0.0.1:1',
      model: 'offline-model',
      contextWindow: 4096,
      maxTokens: -1,
      temperature: 0.7,
      topP: 0.9,
      enableThinking: false,
      capabilities: ['text'],
    },
  });
  const offlineRes = await routeRequest(makeReq('POST', '/api/llm/chat', owner, {
    messages: [{ role: 'user', content: 'hello' }],
  }));
  assert.equal(offlineRes.status, 503);
});
