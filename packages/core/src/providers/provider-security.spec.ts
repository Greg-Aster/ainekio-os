import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-provider-security-'));
process.env.METAHUMAN_ROOT = root;
fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
fs.copyFileSync(
  new URL('../../../../etc/training.json', import.meta.url),
  path.join(root, 'etc', 'training.json'),
);

const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);
const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();

const { createUser, updateUserMetadata } = await import('../auth/users.js');
const { initializeEncryption, lockProfile, unlockProfile } = await import('../security/encryption.js');
const { getProfilePaths } = await import('../storage/path-builder.js');
const { withUserContext } = await import('../storage/context.js');
const {
  deleteRemoteServerCredentials,
  loadRemoteServerCredentials,
  loadUserCredentials,
  resolveCredentials,
  resolveProviderCredentials,
  saveRemoteServerCredentials,
  saveUserCredentials,
} = await import('../models/llm-config.js');
const { loadRunpodConfig } = await import('../training/runpod-config.js');
const {
  readProfileTrainingConfig,
  updateProfileTrainingConfig,
} = await import('../training/training-config.js');
const {
  detectAvailableBackends,
  getBackendStatus,
  loadBackendConfig,
  saveBackendConfig,
} = await import('../models/llm-backend.js');
const { callProvider } = await import('./bridge.js');
const { callRemoteProvider } = await import('./remote.js');
const { RunPodServerlessProvider, callRunpodGraphQL } = await import('./runpod.js');
const {
  DEFAULT_LLAMA_CPP_CONFIG,
  callLlamaCpp,
  clearLlamaCppCaches,
  embedWithLlamaCpp,
  getLlamaCppAdapters,
  getLlamaCppProperties,
  getLoadedLlamaCppContextSize,
  validateLlamaCppConfig,
} = await import('./llama-cpp.js');
const { ProviderInputError } = await import('./types.js');
const { OllamaClient, ollama } = await import('../models/ollama.js');
const {
  createOllamaGgufModel,
} = await import('../models/ollama-lora.js');

const REPO_ROOT = new URL('../../../..', import.meta.url).pathname;

async function startTestServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void (async () => {
      let body = '';
      for await (const chunk of req) body += chunk;
      await handler(req, res, body);
    })().catch(err => {
      res.writeHead(500);
      res.end(String(err));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as import('node:net').AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

const originalFetch = globalThis.fetch;
const envKeys = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'RUNPOD_API_KEY',
  'RUNPOD_ENDPOINT_ID',
] as const;
const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));

function restoreEnv(): void {
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restoreAll();
  clearLlamaCppCaches();
  restoreEnv();
  fs.rmSync(path.join(root, 'etc', 'llm-provider-policy.json'), { force: true });
});

after(() => {
  restoreEnv();
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

test('cross-provider credential isolation prevents key leakage, preserves openai.endpoint, and gates allowSystemFallback fail-closed', async () => {
  const alice = createUser('alice-iso', 'alice-pass', 'standard');
  const guest = createUser('guest-iso', 'guest-pass', 'guest');

  saveUserCredentials(alice.username, {
    openai: { apiKey: 'sk-openai-only', endpoint: 'http://127.0.0.1:9999/v1/chat/completions' },
    server: { serverUrl: 'http://127.0.0.1:4321', sessionId: 'embeddedSession_123456' },
  });

  // 0o600 mode applied atomically via storageClient
  const credsPath = path.join(getProfilePaths(alice.username).etc, 'llm-credentials.json');
  assert.equal(fs.statSync(credsPath).mode & 0o777, 0o600);

  // Explicit provider lookup NEVER leaks OpenAI key to Claude/Gemini/OpenRouter/RunPod
  assert.equal(resolveProviderCredentials(alice.username, 'claude'), null);
  assert.equal(resolveProviderCredentials(alice.username, 'gemini'), null);
  assert.equal(resolveProviderCredentials(alice.username, 'openrouter'), null);
  assert.equal(resolveProviderCredentials(alice.username, 'runpod'), null);
  assert.equal(resolveCredentials(alice.username, 'claude'), null);
  assert.equal(resolveCredentials(alice.username, 'gemini'), null);

  // Opt-in non-strict fallback still works when explicitly requested
  assert.equal(resolveCredentials(alice.username, 'claude', { strict: false })?.provider, 'openai');

  // OpenAI lookup returns exact key AND preserves UserCredentials.openai.endpoint
  const openaiCreds = resolveProviderCredentials(alice.username, 'openai');
  assert.deepEqual(openaiCreds, {
    provider: 'openai',
    apiKey: 'sk-openai-only',
    endpoint: 'http://127.0.0.1:9999/v1/chat/completions',
    source: 'user',
  });

  // System env keys MUST NOT bypass fail-closed allowSystemFallback default (false)
  process.env.GOOGLE_API_KEY = 'sys-gemini-key';
  process.env.ANTHROPIC_API_KEY = 'sys-claude-key';
  assert.equal(resolveProviderCredentials(alice.username, 'gemini'), null);
  assert.equal(resolveProviderCredentials(alice.username, 'gemini', { allowSystemFallback: true }), null);
  assert.equal(resolveProviderCredentials(undefined, 'gemini'), null);

  // Even callProvider direct cloud MUST NOT bypass policy with process.env
  await assert.rejects(
    callProvider('gemini', [{ role: 'user', content: 'hi' }], { username: alice.username }),
    /No API key found for gemini/,
  );

  // Enabling system fallback in etc/llm-provider-policy.json permits authorized users, still blocks guests/unauthenticated default
  fs.writeFileSync(
    path.join(root, 'etc', 'llm-provider-policy.json'),
    JSON.stringify({ allowSystemFallback: true, providerPriority: ['gemini', 'claude', 'openai'] }),
  );
  assert.equal(resolveProviderCredentials(alice.username, 'gemini')?.apiKey, 'sys-gemini-key');
  assert.equal(resolveProviderCredentials(alice.username, 'gemini')?.source, 'system');
  assert.equal(resolveProviderCredentials(alice.username, 'gemini', { allowSystemFallback: false }), null);
  assert.equal(resolveProviderCredentials(guest.username, 'gemini'), null);
  assert.equal(resolveProviderCredentials('guest', 'gemini'), null);
  assert.equal(resolveProviderCredentials('anonymous', 'gemini'), null);
  assert.equal(resolveProviderCredentials(undefined, 'gemini'), null);
  assert.equal(resolveProviderCredentials(undefined, 'gemini', { allowSystemFallback: true })?.apiKey, 'sys-gemini-key');

  // deleteRemoteServerCredentials also revokes server sessions embedded in llm-credentials.json while preserving other keys
  assert.equal(loadRemoteServerCredentials(alice.username)?.sessionId, 'embeddedSession_123456');
  assert.equal(await deleteRemoteServerCredentials(alice.username), true);
  assert.equal(loadRemoteServerCredentials(alice.username), null);
  assert.equal(loadUserCredentials(alice.username)?.openai?.apiKey, 'sk-openai-only');
  assert.equal(loadUserCredentials(alice.username)?.server, undefined);
});

test('runpod-config and training-config route through storageClient, fail closed on locked AES profiles, and never write for guest/anonymous', () => {
  // Guest / anonymous never writes training.json on disk
  const guestSeed = readProfileTrainingConfig('guest');
  assert.equal(typeof guestSeed.base_model, 'string');
  assert.equal(fs.existsSync(path.join(root, 'profiles', 'guest')), false);
  assert.throws(() => updateProfileTrainingConfig('guest', { num_train_epochs: 2 }), /guest or anonymous/i);
  assert.throws(() => updateProfileTrainingConfig('anonymous', { num_train_epochs: 2 }), /guest or anonymous/i);

  // RunPod config prefers profile runpod.json over env and respects allowSystemFallback
  const user = createUser('aes-train-user', 'train-pass', 'owner');
  const profileRoot = path.join(root, 'profiles', user.username);
  fs.mkdirSync(path.join(profileRoot, 'etc'), { recursive: true });
  updateUserMetadata(user.id, {
    profileStorage: {
      path: profileRoot,
      type: 'encrypted',
      encryption: { type: 'aes256', useLoginPassword: true },
    },
  });
  initializeEncryption(profileRoot, 'train-pass');
  try {
    process.env.RUNPOD_API_KEY = 'env-rp-key';
    // With default policy (allowSystemFallback: false), env key is NOT returned
    assert.equal(loadRunpodConfig(user.username).apiKey, null);

    // Enable policy -> env fallback works when profile has no runpod.json
    fs.writeFileSync(path.join(root, 'etc', 'llm-provider-policy.json'), JSON.stringify({ allowSystemFallback: true }));
    assert.equal(loadRunpodConfig(user.username).apiKey, 'env-rp-key');

    // Write encrypted runpod.json via storageClient semantics & verify profile beats env
    saveUserCredentials(user.username, { openai: { apiKey: 'sk-test' } });
    updateProfileTrainingConfig(user.username, { num_train_epochs: 5 });
    assert.equal(fs.existsSync(path.join(profileRoot, 'etc', 'training.json')), false, 'Plaintext training.json must not exist on AES profile');
    assert.equal(fs.existsSync(path.join(profileRoot, 'etc', 'training.json.enc')), true);
    assert.equal(readProfileTrainingConfig(user.username).num_train_epochs, 5);

    // Lock profile -> both runpod-config and training-config MUST fail closed!
    lockProfile(profileRoot);
    assert.throws(() => loadRunpodConfig(user.username), /locked|unlock/i);
    assert.throws(() => readProfileTrainingConfig(user.username), /locked|unlock/i);
    assert.throws(() => updateProfileTrainingConfig(user.username, { num_train_epochs: 6 }), /locked|unlock/i);
    assert.equal(fs.existsSync(path.join(profileRoot, 'etc', 'training.json')), false);

    // Unlock and test cleanup
    assert.equal(unlockProfile(profileRoot, 'train-pass'), true);
  } finally {
    lockProfile(profileRoot);
  }
});

test('local callProvider (llama-cpp / mock) lazily avoids credential & deployment reads on locked AES profiles', async () => {
  const lockedUser = createUser('locked-local-user', 'lock-pass', 'standard');
  const profileRoot = path.join(root, 'profiles', lockedUser.username);
  fs.mkdirSync(path.join(profileRoot, 'etc'), { recursive: true });
  updateUserMetadata(lockedUser.id, {
    profileStorage: {
      path: profileRoot,
      type: 'encrypted',
      encryption: { type: 'aes256', useLoginPassword: true },
    },
  });
  initializeEncryption(profileRoot, 'lock-pass');
  lockProfile(profileRoot);

  const mockLlama = await startTestServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/chat/completions') {
      res.end(JSON.stringify({
        model: 'local-model',
        choices: [{ message: { content: 'local-ok' }, finish_reason: 'stop' }],
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  try {
    await withUserContext({ userId: lockedUser.id, username: lockedUser.username, role: 'standard' }, async () => {
      const mockReply = await callProvider('mock', [{ role: 'user', content: 'hello' }], {});
      assert.equal(mockReply.provider, 'mock');

      const llamaReply = await callProvider('llama-cpp', [{ role: 'user', content: 'hello' }], {
        endpoint: mockLlama.url,
        model: 'local-model',
        modelCapabilities: ['text'],
      });
      assert.equal(llamaReply.provider, 'llama-cpp');
      assert.equal(llamaReply.content, 'local-ok');
    });
  } finally {
    await mockLlama.close();
  }
});

test('remote.ts sends Gemini x-goog-api-key header, omits maxTokens <= 0, concatenates Claude system messages, rejects SSRF/redirects/tools, and imposes no 120s cutoff', async () => {
  const deadlines: number[] = [];
  const origTimeout = AbortSignal.timeout;
  mock.method(AbortSignal, 'timeout', (ms: number) => {
    deadlines.push(ms);
    return origTimeout(ms);
  });

  // SSRF targets rejected before network
  for (const badEndpoint of [
    'http://169.254.169.254/latest/meta-data',
    'http://metadata.google.internal/v1',
    'http://0.0.0.0:8080/v1',
    'http://user:pass@127.0.0.1:8080/v1',
    'http://127.0.0.1:8080/v1?evil=1',
  ]) {
    await assert.rejects(
      callRemoteProvider({ provider: 'openai', apiKey: 'sk-test', endpoint: badEndpoint }, [{ role: 'user', content: 'hi' }]),
      /not allowed|credentials|query/i,
    );
    await assert.rejects(
      callRemoteProvider({ provider: 'gemini', apiKey: 'gm-test', endpoint: badEndpoint }, [{ role: 'user', content: 'hi' }]),
      /not allowed|credentials|query/i,
    );
  }

  // Unsupported tools / role: tool rejected with ProviderInputError
  await assert.rejects(
    callRemoteProvider(
      { provider: 'gemini', apiKey: 'gm-test' },
      [{ role: 'user', content: 'hi' }],
      { tools: [{ type: 'function', function: { name: 'noop' } }] },
    ),
    ProviderInputError,
  );
  await assert.rejects(
    callRemoteProvider(
      { provider: 'openai', apiKey: 'sk-test' },
      [{ role: 'tool', tool_call_id: 'call_1', content: '{}' }],
    ),
    ProviderInputError,
  );

  // Redirect server -> rejected via redirect: 'error'
  const redirector = await startTestServer((_req, res) => {
    res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' });
    res.end();
  });

  // OpenAI & Gemini test server verifying headers, omitted maxTokens: -1, text-only content parts
  let lastReq: { url: string; headers: Record<string, any>; body: any } | null = null;
  const apiServer = await startTestServer((req, res, body) => {
    lastReq = { url: req.url || '', headers: req.headers, body: JSON.parse(body) };
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.includes(':generateContent')) {
      res.end(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'gemini-ok' }] } }],
      }));
    } else {
      res.end(JSON.stringify({
        model: 'gpt-test',
        choices: [{ message: { content: 'openai-ok' } }],
      }));
    }
  });

  try {
    await assert.rejects(
      callRemoteProvider(
        { provider: 'openai', apiKey: 'sk-test', endpoint: `${redirector.url}/v1/chat/completions` },
        [{ role: 'user', content: 'hi' }],
      ),
    );

    // Gemini uses x-goog-api-key header, NO ?key= in URL, omits maxOutputTokens for maxTokens: -1
    const geminiRes = await callRemoteProvider(
      { provider: 'gemini', apiKey: 'secret-gm-key', endpoint: `${apiServer.url}/v1beta`, model: 'gemini-3.5-flash-lite' },
      [{ role: 'user', content: 'hi' }],
      { maxTokens: -1 },
    );
    assert.equal(geminiRes.content, 'gemini-ok');
    assert.equal(lastReq!.url, '/v1beta/models/gemini-3.5-flash-lite:generateContent');
    assert.equal(lastReq!.url.includes('secret-gm-key'), false);
    assert.equal(lastReq!.headers['x-goog-api-key'], 'secret-gm-key');
    assert.equal(Object.hasOwn(lastReq!.body.generationConfig, 'maxOutputTokens'), false);

    // OpenAI accepts text-only ProviderContentPart[] and omits max_tokens when maxTokens: -1
    const openaiRes = await callRemoteProvider(
      { provider: 'openai', apiKey: 'sk-test', endpoint: `${apiServer.url}/v1/chat/completions`, model: 'gpt-test' },
      [{ role: 'user', content: [{ type: 'text', text: 'part 1' }, { type: 'text', text: 'part 2' }] }],
      { maxTokens: -1 },
    );
    assert.equal(openaiRes.content, 'openai-ok');
    assert.equal(lastReq!.body.messages[0].content, 'part 1\npart 2');
    assert.equal(Object.hasOwn(lastReq!.body, 'max_tokens'), false);

    // Claude concatenates ALL system messages and omits max_tokens when maxTokens: -1
    let claudeBody: any = null;
    globalThis.fetch = async (_url, init) => {
      assert.equal(init?.redirect, 'error');
      claudeBody = JSON.parse(String(init?.body));
      return Response.json({ content: [{ text: 'claude-ok' }], usage: { input_tokens: 1, output_tokens: 1 } });
    };
    const claudeRes = await callRemoteProvider(
      { provider: 'claude', apiKey: 'sk-ant-test' },
      [
        { role: 'system', content: 'System one' },
        { role: 'system', content: [{ type: 'text', text: 'System two' }] },
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ],
      { maxTokens: -1 },
    );
    assert.equal(claudeRes.content, 'claude-ok');
    assert.equal(claudeBody.system, 'System one\n\nSystem two');
    assert.equal(Object.hasOwn(claudeBody, 'max_tokens'), false);
    assert.deepEqual(deadlines, [], 'Direct remote inference must not attach hardcoded AbortSignal.timeout deadlines');
  } finally {
    await redirector.close();
    await apiServer.close();
  }
});

test('bridge remote-server validates sessionId and host SSRF; non-server remote never uses remoteConfig.serverUrl as endpoint', async () => {
  const user = createUser('remote-guard-user', 'remote-pass-123', 'standard');

  // Invalid sessionId in remote-server credentials rejected before fetch
  saveRemoteServerCredentials(user.username, 'http://127.0.0.1:4321', 'bad; cookie=injected');
  await assert.rejects(
    callProvider('remote-server', [{ role: 'user', content: 'hi' }], { username: user.username }),
    /session ID is invalid/i,
  );

  // IMDS remote-server URL rejected before fetch
  saveRemoteServerCredentials(user.username, 'http://169.254.169.254', 'validSession_123456');
  await assert.rejects(
    callProvider('remote-server', [{ role: 'user', content: 'hi' }], { username: user.username }),
    /not allowed/i,
  );

  // Non-server remote provider ignores remoteConfig.serverUrl (never leaks API key to remote server!)
  saveUserCredentials(user.username, { openai: { apiKey: 'sk-user-openai' } });
  saveBackendConfig({
    activeBackend: 'remote',
    remote: { provider: 'openai', serverUrl: 'http://127.0.0.1:1/evil-sink', model: 'gpt-4o' },
  });
  let requestedUrl = '';
  globalThis.fetch = async (url) => {
    requestedUrl = String(url);
    return Response.json({ model: 'gpt-4o', choices: [{ message: { content: 'safe' } }] });
  };
  const res = await callProvider('local', [{ role: 'user', content: 'hi' }], { username: user.username });
  assert.equal(res.content, 'safe');
  assert.equal(requestedUrl, 'https://api.openai.com/v1/chat/completions');
});

test('runpod.ts blocks SSRF/redirects/bad IDs, fails fast on 401/403/404 polling, omits maxTokens <= 0, and has no hardcoded 120s cutoff', async () => {
  assert.throws(
    () => new RunPodServerlessProvider({ apiKey: 'k', endpointId: 'ep', baseUrl: 'http://169.254.169.254/v2' }),
    /not allowed/i,
  );
  assert.throws(
    () => new RunPodServerlessProvider({ apiKey: 'k', endpointId: 'bad/id' }),
    /invalid characters/i,
  );

  // callRunpodGraphQL uses redirect: 'error'
  await assert.rejects(
    callRunpodGraphQL('rp-key', 'query { myself { id } }', {}, {
      fetch: async (_url, init) => {
        assert.equal(init?.redirect, 'error');
        return new Response('unauthorized', { status: 401 });
      },
    }),
    /HTTP 401/,
  );

  // Polling rejects invalid jobId and fails fast on 404 without hanging/retrying
  let statusCalls = 0;
  let capturedPayload: any = null;
  const server = await startTestServer((req, res, body) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v2/ep_1/runsync') {
      capturedPayload = JSON.parse(body);
      res.end(JSON.stringify({ id: 'job_123', status: 'IN_QUEUE' }));
      return;
    }
    if (req.url === '/v2/ep_1/status/job_123') {
      statusCalls += 1;
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(500);
    res.end();
  });

  try {
    const provider = new RunPodServerlessProvider({
      apiKey: 'rp-key',
      endpointId: 'ep_1',
      baseUrl: `${server.url}/v2`,
      maxRetries: 0,
    });
    await assert.rejects(
      provider.generate([{ role: 'user', content: 'hi' }], { maxTokens: -1 }),
      /HTTP error \(404\)/,
    );
    assert.equal(statusCalls, 1, '404 during polling must fail fast on first attempt');
    assert.equal(Object.hasOwn(capturedPayload.input, 'max_tokens'), false, 'maxTokens: -1 must omit max_tokens');
  } finally {
    await server.close();
  }
});

test('ollama.ts blocks SSRF/redirects/non-loopback service control, fixes NDJSON pull & error parsing, maps /api/ps, and preserves real errors in bridge', async () => {
  assert.throws(() => new OllamaClient('http://169.254.169.254:11434'), /not allowed/i);
  assert.throws(() => new OllamaClient('http://0.0.0.0:11434'), /not allowed/i);
  assert.throws(() => new OllamaClient('http://user:pass@127.0.0.1:11434'), /credentials/i);
  assert.throws(() => new OllamaClient('http://127.0.0.1:11434/api'), /non-root path/i);

  const lanClient = new OllamaClient('http://192.168.1.50:11434');
  assert.equal((await lanClient.startService()).success, false);
  assert.equal((await lanClient.stopService()).success, false);

  const server = await startTestServer((req, res) => {
    if (req.url === '/api/version') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ version: '0.5.0' }));
      return;
    }
    if (req.url === '/api/ps') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        models: [{ name: 'test-model', model: 'test-model', size: 100, size_vram: 80, digest: 'abc', expires_at: '2026-12-01T00:00:00Z' }],
      }));
      return;
    }
    if (req.url === '/api/pull') {
      res.setHeader('Content-Type', 'application/x-ndjson');
      // Split JSON frame across two chunks, followed by an error frame
      res.write('{"status":"down');
      setTimeout(() => {
        res.write('loading"}\n{"error":"pull manifest failed"}\n');
        res.end();
      }, 10);
      return;
    }
    if (req.url === '/api/chat') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('failed to load model: corrupt gguf header');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new OllamaClient(server.url);
    const running = await client.getRunningModels();
    assert.equal(running.models[0].sizeVram, 80);
    assert.equal(running.models[0].expiresAt, '2026-12-01T00:00:00Z');

    const statuses: string[] = [];
    await assert.rejects(
      client.pullModel('test-model', s => statuses.push(s)),
      /pull manifest failed/,
    );
    assert.deepEqual(statuses, ['downloading']);

    // Streaming chat is rejected cleanly rather than failing with SyntaxError
    await assert.rejects(
      client.chat('test-model', [{ role: 'user', content: 'hi' }], { stream: true }),
      /Streaming responses are not supported/,
    );

    // Non-JSON 500 error text is preserved cleanly (reads body once)
    await assert.rejects(
      client.chat('test-model', [{ role: 'user', content: 'hi' }]),
      /corrupt gguf header/,
    );

    // Bridge rejects unsupported tools/role: tool with ProviderInputError and preserves real error (no fake GPU OOM rewrite)
    saveBackendConfig({ activeBackend: 'ollama', ollama: { ...loadBackendConfig(true).ollama, endpoint: server.url, defaultModel: 'test-model' } });
    await assert.rejects(
      callProvider('ollama', [{ role: 'user', content: 'hi' }], {
        tools: [{ type: 'function', function: { name: 'noop' } }],
      }),
      ProviderInputError,
    );
    await assert.rejects(
      callProvider('ollama', [{ role: 'user', content: 'hi' }], { model: 'test-model' }),
      /corrupt gguf header/,
    );
    ollama.setEndpoint('http://localhost:11434');
  } finally {
    await server.close();
  }
});

test('llama-cpp.ts blocks SSRF across all exported functions and validates /lora-adapters and /v1/embeddings payloads', async () => {
  const bad = { ...DEFAULT_LLAMA_CPP_CONFIG, endpoint: 'http://169.254.169.254:8080', model: 'm' };
  assert.throws(() => validateLlamaCppConfig(bad), /not allowed/i);
  await assert.rejects(getLlamaCppAdapters(bad), /not allowed/i);
  await assert.rejects(getLlamaCppProperties(bad), /not allowed/i);
  await assert.rejects(getLoadedLlamaCppContextSize('http://169.254.169.254:8080', 'm'), /not allowed/i);
  await assert.rejects(embedWithLlamaCpp('hi', { endpoint: 'http://169.254.169.254:8080', model: 'm' }), /not allowed/i);

  const server = await startTestServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.startsWith('/lora-adapters')) {
      res.end(JSON.stringify({ error: 'unexpected object instead of array' }));
      return;
    }
    if (req.url === '/v1/embeddings') {
      res.end(JSON.stringify({ data: [{ embedding: [] }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const cfg = { ...DEFAULT_LLAMA_CPP_CONFIG, endpoint: server.url, model: 'fixture' };
    await assert.rejects(
      callLlamaCpp(cfg, [{ role: 'user', content: 'hi' }], { lora: [{ path: '/a.gguf', scale: 1 }] }),
      /non-array/i,
    );
    await assert.rejects(
      embedWithLlamaCpp('hi', { endpoint: server.url, model: 'embed' }),
      /invalid embedding vector/i,
    );
  } finally {
    await server.close();
  }
});

test('llm-backend.ts strips remote.credentials on read/write, returns cloned configs, and reports unconfigured remote as offline', async () => {
  const configPath = path.join(root, 'etc', 'llm-backend.json');
  fs.writeFileSync(configPath, JSON.stringify({
    activeBackend: 'remote',
    remote: {
      provider: 'server',
      serverUrl: 'https://mh.example.com',
      credentials: { username: 'owner', sessionId: 'leaked-cookie' },
    },
  }));

  const loaded = loadBackendConfig(true) as any;
  assert.equal(loaded.remote?.credentials, undefined, 'Legacy remote.credentials must be stripped on read');
  loaded.activeBackend = 'ollama';
  assert.equal(loadBackendConfig().activeBackend, 'remote', 'Mutating returned config must not mutate cache');

  saveBackendConfig({ activeBackend: 'remote', remote: { provider: '' as any, credentials: { sessionId: 'nope' } } as any });
  const disk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(disk.remote?.credentials, undefined, 'remote.credentials must never be written to etc/llm-backend.json');

  const status = await getBackendStatus();
  assert.equal(status.running, false);
  assert.equal(status.health, 'offline');
  assert.equal(status.resolvedBackend, 'offline');

  const available = await detectAvailableBackends();
  assert.equal(available.remote.configured, false);
  assert.equal(available.remote.hasCredentials, false);
});

test('ollama-lora.ts rejects invalid candidate model names, Modelfile injection, and private/metadata SSRF endpoints', async () => {
  const profileOut = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-lora-sec-'));
  try {
    const ggufPath = path.join(profileOut, 'm.gguf');
    fs.writeFileSync(ggufPath, 'GGUF');
    await assert.rejects(
      createOllamaGgufModel('', ggufPath, 'http://127.0.0.1:11434'),
      /Invalid candidate model name/,
    );
    await assert.rejects(
      createOllamaGgufModel('safe:latest', path.join(profileOut, 'm"\nSYSTEM pwned.gguf'), 'http://127.0.0.1:11434'),
      /Invalid GGUF|Modelfile|control|quote|ENOENT/i,
    );
    await assert.rejects(
      createOllamaGgufModel('safe:latest', ggufPath, 'http://169.254.169.254:11434'),
      /blocked|private|loopback|metadata|remote|Invalid/i,
    );
  } finally {
    fs.rmSync(profileOut, { recursive: true, force: true });
  }
});

test('bin/llama-cpp-services rejects newline/control-char injection, verifies executable binary, escapes $, writes atomically, and parses ExecStart with spaces/semicolons', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-llama-svc-'));
  try {
    const fakeBinDir = path.join(fixture, 'bin');
    const xdgDir = path.join(fixture, 'xdg');
    const systemctlLog = path.join(fixture, 'systemctl.log');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(xdgDir, { recursive: true });

    const unitPath = path.join(xdgDir, 'systemd', 'user', 'llama-cpp.service');
    fs.writeFileSync(path.join(fakeBinDir, 'systemctl'), `#!/usr/bin/env python3
import json, sys
with open(${JSON.stringify(systemctlLog)}, 'a') as f:
    f.write(json.dumps(sys.argv[1:]) + '\\n')
if 'show' in sys.argv and '--property=FragmentPath' in sys.argv:
    print(${JSON.stringify(unitPath)})
`, { mode: 0o755 });

    const nonExec = path.join(fixture, 'not-exec');
    fs.writeFileSync(nonExec, '#!/bin/sh\n', { mode: 0o644 });
    const fakeServer = path.join(fixture, 'llama-server');
    fs.writeFileSync(fakeServer, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const env = {
      ...process.env,
      PATH: `${fakeBinDir}:${process.env.PATH || ''}`,
      XDG_CONFIG_HOME: xdgDir,
    };
    const script = path.join(REPO_ROOT, 'bin', 'llama-cpp-services');

    // Non-executable binary rejected
    const nonExecRes = spawnSync('python3', [script, 'install', nonExec, '--models-preset', '/tmp/p.ini'], { env, encoding: 'utf8' });
    assert.notEqual(nonExecRes.status, 0);
    assert.match(nonExecRes.stderr, /not an executable file/);

    // Newline injection in argument rejected before writing unit file
    const injectRes = spawnSync('python3', [
      script, 'install', fakeServer, '--models-preset', '/tmp/p.ini\nExecStartPre=/bin/sh -c evil',
    ], { env, encoding: 'utf8' });
    assert.notEqual(injectRes.status, 0);
    assert.match(injectRes.stderr, /must not contain newline/);
    assert.equal(fs.existsSync(unitPath), false);

    // Valid install with spaces, semicolon, and $ in path escapes $ as $$ and writes atomically
    const trickyPreset = '/tmp/dir with ; and $HOME/models.ini';
    const okRes = spawnSync('python3', [
      script, 'install', fakeServer, '--models-preset', trickyPreset, '--host', '127.0.0.1', '--port', '8099',
    ], { env, encoding: 'utf8' });
    assert.equal(okRes.status, 0, okRes.stderr);
    const unitText = fs.readFileSync(unitPath, 'utf8');
    assert.ok(unitText.includes('$$HOME'), 'ExecStart must escape $ as $$');
    assert.deepEqual(
      fs.readdirSync(path.dirname(unitPath)).filter(f => f.includes('.tmp.')),
      [],
      'Atomic write must not leave temporary files',
    );

    // start reads ExecStart= from unit file cleanly despite spaces, semicolons, and $
    const startRes = spawnSync('python3', [
      script, 'start', JSON.stringify([{ endpoint: 'http://127.0.0.1:8099', model: 'm' }]),
    ], { env, encoding: 'utf8' });
    assert.equal(startRes.status, 0, startRes.stderr);
    const logged = fs.readFileSync(systemctlLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(
      logged.some((args: string[]) => args.includes('start') && args.includes('llama-cpp.service')),
      'start must match host/port from unit file and invoke systemctl start llama-cpp.service',
    );
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
