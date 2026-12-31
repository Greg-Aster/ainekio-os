import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { EscalationOptions } from './escalation-backend.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-model-routing-security-'));
process.env.METAHUMAN_ROOT = root;
fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
fs.mkdirSync(path.join(root, 'persona'), { recursive: true });

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);

const { withUserContext } = await import('../storage/context.js');
const { createUser, getProfileStorageConfig, updateUserMetadata } = await import('../auth/users.js');
const { getProfilePaths, registerProfileStorageConfigGetter } = await import('../storage/path-builder.js');
const { initializeEncryption, lockProfile, unlockProfile, ENCRYPTED_EXTENSION } = await import('../security/encryption.js');
const { storageClient } = await import('../storage/storage-client.js');
const {
  BIG_BROTHER_CODEX_MODEL_ID,
  BIG_BROTHER_GEMINI_MODEL_ID,
  bigBrotherModelDefinition,
  invalidateModelCache,
  loadModelRegistry,
  migrateModelRegistry,
  resolveModel,
  resolveModelById,
  updateModelGlobalSettings,
  validateRegistry,
} = await import('./model-resolver.js');
const {
  callEmbeddings,
  callLLM,
  isEmbeddingServiceAvailable,
  resolveModelUsername,
} = await import('./model-router.js');
const {
  assertTrainingModelApproved,
  listTrainingCandidates,
  trainingCandidateModelName,
} = await import('../training/adapters.js');
const { listLocalModelArtifacts } = await import('./model-artifacts.js');
const { registerBackend } = await import('./escalation-backend.js');
const { parseBigBrotherResponse } = await import('../nodes/response/response-llm.node.js');
const { CuratorLLMNode } = await import('../nodes/curator/curator-llm.node.js');
const { bigBrotherToolExecutionNode, bigBrotherToolRequestNode } = await import('../nodes/utility/big-brother-tools.node.js');

registerProfileStorageConfigGetter(getProfileStorageConfig);

const llamaRequests: Array<{ url: string; body: any }> = [];
let llamaHandler: (url: string, body: any) => { status?: number; json: unknown } = (_url, body) => ({
  json: {
    model: body?.model ?? 'fixture-model',
    choices: [{ message: { content: `reply:${body?.model ?? 'fixture-model'}` }, finish_reason: 'stop' }],
  },
});

const llamaServer = createServer((req, res) => {
  void (async () => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    llamaRequests.push({ url: req.url!, body });
    const out = llamaHandler(req.url!, body);
    res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out.json));
  })().catch(error => {
    res.writeHead(500);
    res.end(String(error));
  });
});
llamaServer.listen(0, '127.0.0.1');
await once(llamaServer, 'listening');
const llamaEndpoint = `http://127.0.0.1:${(llamaServer.address() as import('node:net').AddressInfo).port}`;
fs.writeFileSync(path.join(root, 'etc', 'llm-backend.json'), JSON.stringify({
  activeBackend: 'llama-cpp',
  llamaCpp: { endpoint: llamaEndpoint, model: 'fixture-base' },
}));

after(async () => {
  llamaServer.closeAllConnections();
  await new Promise<void>(resolve => llamaServer.close(() => resolve()));
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeRegistry(username: string, registry: Record<string, unknown>) {
  const etcDir = getProfilePaths(username).etc;
  fs.mkdirSync(etcDir, { recursive: true });
  const migrated = migrateModelRegistry({
    version: '1.0.0',
    description: `${username} fixture`,
    ...registry,
  } as any).registry;
  fs.writeFileSync(path.join(etcDir, 'models.json'), JSON.stringify(migrated, null, 2));
  invalidateModelCache();
  return migrated;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function createTrainingCandidateFixture(username: string, runLabel: string, target: 'llama-cpp' | 'ollama' = 'llama-cpp') {
  const directory = path.join(getProfilePaths(username).out, 'adapters', runLabel.slice(0, 10), runLabel);
  const artifact = path.join(directory, 'adapter');
  fs.mkdirSync(artifact, { recursive: true });
  const config = JSON.stringify({ trainingTarget: target });
  const manifest = {
    version: 2,
    baseModel: 'fixture/base',
    systemPrompt: 'Fixture persona',
    evaluation: { sha256: sha256('evaluation') },
  };
  const datasetId = sha256(JSON.stringify(manifest));
  const inventory: Record<string, string> = {};
  for (const [name, data] of Object.entries({ 'adapter_model.safetensors': 'weights', 'tokenizer_config.json': '{}' })) {
    fs.writeFileSync(path.join(artifact, name), data);
    inventory[name] = sha256(data);
  }
  const evaluation = JSON.stringify({
    version: 1,
    loss: 1,
    count: 3,
    evaluationSha256: manifest.evaluation.sha256,
    artifacts: { ...inventory },
  });
  fs.writeFileSync(path.join(artifact, 'artifact-evaluation.json'), evaluation);
  inventory['artifact-evaluation.json'] = sha256(evaluation);
  const ggufName = target === 'llama-cpp' ? 'adapter.gguf' : 'model.gguf';
  const ggufPath = path.join(artifact, ggufName);
  fs.writeFileSync(ggufPath, 'GGUFfixture');
  inventory[ggufName] = sha256('GGUFfixture');
  const result = {
    version: 1,
    status: 'candidate',
    datasetId,
    baseModel: manifest.baseModel,
    configSha256: sha256(config),
    templateSha256: sha256('template'),
    trainingMode: 'lora',
    trainingSamples: 30,
    evaluationSamples: 3,
    supervisedTokens: 100,
    baselineLoss: 2,
    candidateLoss: 1,
    qualityGate: 'passed',
    evaluationPolicy: 'independent',
    supervision: 'final-assistant-only',
    activation: 'not-activated',
    servingValidation: 'required',
    artifacts: inventory,
  };
  fs.writeFileSync(path.join(artifact, 'training-result.json'), JSON.stringify(result));
  fs.writeFileSync(path.join(directory, 'config.json'), config);
  fs.writeFileSync(path.join(directory, 'dataset-manifest.json'), JSON.stringify({ ...manifest, datasetId }));
  fs.writeFileSync(path.join(directory, 'run.json'), JSON.stringify({
    username,
    runLabel,
    method: 'local-lora',
    trainingTarget: target,
    baseModel: manifest.baseModel,
    status: 'candidate',
    datasetId,
  }));
  return { directory, artifact, ggufPath, modelName: trainingCandidateModelName(username, runLabel, target) };
}

test('explicit userId takes precedence over ambient userContext and guest activeProfile cannot leak another profile', async () => {
  const alice = createUser('sec-alice', 'alice-pass-1234', 'owner');
  const bob = createUser('sec-bob', 'bob-pass-1234', 'standard');

  writeRegistry(alice.username, {
    defaults: { persona: 'alice-persona' },
    models: {
      'alice-persona': {
        provider: 'llama-cpp',
        model: 'alice-model',
        roles: ['persona'],
        adapters: [],
        capabilities: ['text'],
        description: 'Alice model',
        options: { endpoint: llamaEndpoint },
      },
    },
  });
  writeRegistry(bob.username, {
    defaults: { persona: 'bob-default' },
    models: {
      'bob-default': {
        provider: 'llama-cpp',
        model: 'bob-default-model',
        roles: ['persona'],
        adapters: [],
        capabilities: ['text'],
        description: 'Bob default model',
        options: { endpoint: llamaEndpoint },
      },
      'bob-env': {
        provider: 'llama-cpp',
        model: 'bob-env-model',
        roles: ['persona'],
        adapters: [],
        capabilities: ['text'],
        description: 'Bob environment model',
        options: { endpoint: llamaEndpoint },
      },
    },
    cognitiveModeMappings: {
      environment: { persona: 'bob-env' },
    },
  });

  // Set distinct recorded cognitive modes: Alice in dual, Bob in environment.
  fs.mkdirSync(getProfilePaths(alice.username).persona, { recursive: true });
  fs.writeFileSync(path.join(getProfilePaths(alice.username).persona, 'cognitive-mode.json'), JSON.stringify({ currentMode: 'dual' }));
  fs.mkdirSync(getProfilePaths(bob.username).persona, { recursive: true });
  fs.writeFileSync(path.join(getProfilePaths(bob.username).persona, 'cognitive-mode.json'), JSON.stringify({ currentMode: 'environment' }));

  llamaRequests.length = 0;
  // Calling with explicit Bob UUID inside Alice's ambient AsyncLocalStorage context MUST resolve Bob's model and Bob's cognitive mode!
  const response = await withUserContext(
    { userId: alice.id, username: alice.username, role: 'owner' },
    () => callLLM({
      role: 'persona',
      userId: bob.id,
      messages: [{ role: 'user', content: 'Hello Bob' }],
    }),
  );
  assert.equal(response.model, 'bob-env-model');
  assert.equal(response.modelId, 'bob-env');
  assert.equal(llamaRequests.at(-1)?.body?.model, 'bob-env-model');

  // Guest context with activeProfile pointing to Alice must NOT leak Alice's username
  await withUserContext(
    { userId: 'guest-id', username: 'guest', role: 'guest', activeProfile: alice.username },
    async () => {
      assert.equal(resolveModelUsername(), 'guest');
    },
  );
  // Guest viewer with activeProfile === 'guest' resolves cleanly to 'guest'
  await withUserContext(
    { userId: 'guest-viewer-id', username: 'guest-viewer', role: 'guest', activeProfile: 'guest' },
    async () => {
      assert.equal(resolveModelUsername(), 'guest');
    },
  );
  // Standard user with activeProfile pointing to Alice must NOT leak Alice's username
  await withUserContext(
    { userId: bob.id, username: bob.username, role: 'standard', activeProfile: alice.username },
    async () => {
      assert.equal(resolveModelUsername(), bob.username);
    },
  );
});

test('model-router forwards toolAccess read-only, minP, reasoningEffort, explicit zero options, overrides, and validates lora scales', async () => {
  const user = createUser('sec-options-user', 'opts-pass-1234', 'standard');
  writeRegistry(user.username, {
    defaults: { persona: 'bb-slot', coder: 'local-coder' },
    models: {
      'bb-slot': {
        provider: 'big-brother',
        model: 'fixture-codex-model',
        roles: ['persona'],
        adapters: [],
        capabilities: ['text', 'image'],
        description: 'Fixture Big Brother',
        options: {},
        metadata: { cliProvider: 'codex', reasoningEffort: 'low' },
      },
      'local-coder': {
        provider: 'llama-cpp',
        model: 'coder-base',
        roles: ['coder'],
        adapters: [],
        capabilities: ['text'],
        description: 'Fixture local coder',
        options: { endpoint: llamaEndpoint, contextWindow: 4096 },
      },
    },
    cognitiveModeMappings: {
      dual: { coder: 'local-coder' },
    },
  });

  let capturedEscalation: EscalationOptions | undefined;
  registerBackend({
    id: 'codex',
    name: 'Fixture Codex',
    description: 'Fixture',
    supportsStreaming: false,
    async isAvailable() { return true; },
    isReady() { return true; },
    async start() { return true; },
    stop() {},
    async execute(_prompt, options) {
      capturedEscalation = options;
      return { success: true, output: 'read-only-ok' };
    },
  });

  const bbResult = await callLLM({
    role: 'persona',
    userId: user.username,
    messages: [{ role: 'user', content: 'Inspect repo read-only' }],
    options: {
      toolAccess: 'read-only',
      reasoningEffort: 'high',
    },
  });
  assert.equal(bbResult.content, 'read-only-ok');
  assert.equal(capturedEscalation?.toolAccess, 'read-only');
  assert.equal(capturedEscalation?.reasoningEffort, 'high');

  // Verify minP, explicit 0 topP / repeatPenalty, and uniform overrides on cognitiveMode/modelId paths
  llamaRequests.length = 0;
  await callLLM({
    role: 'coder',
    userId: user.username,
    cognitiveMode: 'dual',
    overrides: { model: 'coder-overridden' },
    messages: [{ role: 'user', content: 'Check params' }],
    options: {
      topP: 0,
      repeatPenalty: 0,
      minP: 0.05,
    },
  });
  const sent = llamaRequests.at(-1)?.body;
  assert.equal(sent.model, 'coder-overridden');
  assert.equal(sent.top_p, 0);
  assert.equal(sent.repeat_penalty, 0);
  assert.equal(sent.min_p, 0.05);

  // Non-finite lora scale is rejected
  await assert.rejects(
    callLLM({
      role: 'coder',
      userId: user.username,
      messages: [{ role: 'user', content: 'Bad lora' }],
      options: { lora: [{ path: '/fixture/other.gguf', scale: Number.NaN }] },
    }),
    /Invalid lora\[0\]\.scale/,
  );
});

test('assertTrainingModelApproved blocks numeric lora.id bypasses and symlink bypasses, and isolates corrupt adapter dirs', async () => {
  const owner = createUser('sec-adapter-owner', 'adapter-pass-1234', 'standard');
  const other = createUser('sec-adapter-other', 'adapter-pass-5678', 'standard');

  const validRunLabel = '2026-09-10T01-02-03-000Z';
  const validFixture = createTrainingCandidateFixture(owner.username, validRunLabel, 'llama-cpp');

  // Plant a malformed historical run directory alongside the valid candidate.
  const corruptDir = path.join(getProfilePaths(owner.username).out, 'adapters', '2025-01-01', '2025-01-01T00-00-00-000Z');
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, 'run.json'), '{not-valid-json');

  // 1. Numeric-only lora.id without path MUST be rejected!
  await assert.rejects(
    assertTrainingModelApproved(owner.username, 'llama-cpp', 'fixture-base', {
      endpoint: llamaEndpoint,
      lora: [{ id: 0, scale: 1 }],
    }),
    /Training model approval error: numeric LoRA id without verified path is not permitted/,
  );

  // 2. Symlink pointing to an unapproved training adapter MUST be rejected (cannot evade /out/adapters/ check)!
  const symlinkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-symlink-attack-'));
  const symlinkAdapter = path.join(symlinkDir, 'innocent-looking-adapter.gguf');
  fs.symlinkSync(validFixture.ggufPath, symlinkAdapter);
  try {
    await assert.rejects(
      assertTrainingModelApproved(owner.username, 'llama-cpp', 'fixture-base', {
        endpoint: llamaEndpoint,
        lora: [{ path: symlinkAdapter, scale: 1 }],
      }),
      /symbolic link LoRA paths are not permitted|Review and accept/,
    );
    await assert.rejects(
      assertTrainingModelApproved(other.username, 'llama-cpp', 'fixture-base', {
        endpoint: llamaEndpoint,
        lora: [{ path: symlinkAdapter, scale: 1 }],
      }),
      /symbolic link LoRA paths are not permitted|no review owned/,
    );
  } finally {
    fs.rmSync(symlinkDir, { recursive: true, force: true });
  }

  // 3. Corrupt historical run directory MUST NOT brick ordinary non-training local inference OR valid candidate listing!
  assert.equal(await assertTrainingModelApproved(owner.username, 'llama-cpp', 'ordinary-local-model'), null);
  assert.equal(await assertTrainingModelApproved(owner.username, 'llama-cpp', 'ordinary-local-model', {
    endpoint: llamaEndpoint,
    lora: [{ path: '/models/system-non-training-adapter.gguf', scale: 1 }],
  }), null);
  const listed = listTrainingCandidates(owner.username);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].runLabel, validRunLabel);

  // Attempting to use the corrupt run directly STILL fails closed.
  await assert.rejects(
    assertTrainingModelApproved(owner.username, 'llama-cpp', '2025-01-01T00-00-00-000Z'),
    /no review owned/,
  );
});

test('model-artifacts rejects digest path traversal and symlinks escaping blobs or manifests', () => {
  const modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-artifacts-sec-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-artifacts-outside-'));
  try {
    const manifestDir = path.join(modelsDir, 'manifests', 'registry.ollama.ai', 'library');
    const blobsDir = path.join(modelsDir, 'blobs');
    fs.mkdirSync(path.join(manifestDir, 'good'), { recursive: true });
    fs.mkdirSync(path.join(manifestDir, 'traversal'), { recursive: true });
    fs.mkdirSync(path.join(manifestDir, 'symlink-blob'), { recursive: true });
    fs.mkdirSync(blobsDir, { recursive: true });

    const outsideSecret = path.join(outsideDir, 'secret-gguf');
    fs.writeFileSync(outsideSecret, Buffer.from('GGUFsecret'));

    // Valid manifest
    const goodDigestHex = '1'.repeat(64);
    fs.writeFileSync(path.join(blobsDir, `sha256-${goodDigestHex}`), Buffer.from('GGUFgood'));
    fs.writeFileSync(path.join(manifestDir, 'good', 'latest'), JSON.stringify({
      layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${goodDigestHex}`, size: 8 }],
    }));

    // Traversal digest manifest
    fs.writeFileSync(path.join(manifestDir, 'traversal', 'latest'), JSON.stringify({
      layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: 'sha256:../../etc/passwd', size: 8 }],
    }));

    // Symlinked blob escaping blobsDir
    const escapedHex = '2'.repeat(64);
    fs.symlinkSync(outsideSecret, path.join(blobsDir, `sha256-${escapedHex}`));
    fs.writeFileSync(path.join(manifestDir, 'symlink-blob', 'latest'), JSON.stringify({
      layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${escapedHex}`, size: 10 }],
    }));

    // Symlinked manifest escaping manifestsRoot
    const outsideManifest = path.join(outsideDir, 'outside-manifest');
    fs.writeFileSync(outsideManifest, JSON.stringify({
      layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${goodDigestHex}`, size: 8 }],
    }));
    fs.mkdirSync(path.join(manifestDir, 'symlink-manifest'), { recursive: true });
    fs.symlinkSync(outsideManifest, path.join(manifestDir, 'symlink-manifest', 'latest'));

    const artifacts = listLocalModelArtifacts(modelsDir);
    assert.deepEqual(artifacts.map(a => a.displayName), ['good:latest']);
  } finally {
    fs.rmSync(modelsDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('model-resolver enforces AES-256 encryption, locked-profile fail-closed even with warm cache, defensive cloning, and read-only guest safety', () => {
  const aesUser = createUser('sec-aes-user', 'aes-account-pass', 'standard');
  const profileDir = getProfilePaths(aesUser.username).root;
  fs.mkdirSync(path.join(profileDir, 'etc'), { recursive: true });
  updateUserMetadata(aesUser.id, {
    profileStorage: {
      path: profileDir,
      type: 'encrypted',
      encryption: { type: 'aes256' },
    },
  });
  initializeEncryption(profileDir, 'vault-password-123');

  const initialRegistry = migrateModelRegistry({
    version: '1.0.0',
    description: 'AES profile registry',
    defaults: { persona: 'enc-model' },
    models: {
      'enc-model': {
        provider: 'llama-cpp',
        model: 'secret-encrypted-model',
        roles: ['persona'],
        adapters: [],
        capabilities: ['text'],
        description: 'Encrypted model',
        options: { endpoint: llamaEndpoint, temperature: 0.5 },
        metadata: { tag: 'original' },
      },
    },
  } as any).registry;

  const writeRes = storageClient.writeSync({
    username: aesUser.username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'models.json',
    data: JSON.stringify(initialRegistry, null, 2),
    encoding: 'utf8',
  });
  assert.equal(writeRes.success, true);
  assert.equal(fs.existsSync(path.join(profileDir, 'etc', `models.json${ENCRYPTED_EXTENSION}`)), true);
  assert.equal(fs.existsSync(path.join(profileDir, 'etc', 'models.json')), false);

  // Warm the cache while unlocked
  const loaded = loadModelRegistry(false, aesUser.username);
  assert.equal(loaded.models['enc-model']?.model, 'secret-encrypted-model');

  // Defensive clone: mutating returned registry or resolved model MUST NOT corrupt cache!
  loaded.models['enc-model']!.model = 'mutated-in-caller';
  const resolved = resolveModel('persona', undefined, aesUser.username);
  assert.equal(resolved.model, 'secret-encrypted-model');
  resolved.options.temperature = 99;
  assert.equal(resolveModel('persona', undefined, aesUser.username).options.temperature, 0.5);

  // updateModelGlobalSettings writes encrypted (never plaintext)
  updateModelGlobalSettings(aesUser.username, { includePersonaSummary: true });
  assert.equal(fs.existsSync(path.join(profileDir, 'etc', 'models.json')), false);
  assert.equal(loadModelRegistry(false, aesUser.username).globalSettings?.includePersonaSummary, true);

  // Lock profile: cached reads and writes MUST fail closed!
  lockProfile(profileDir);
  assert.throws(() => loadModelRegistry(false, aesUser.username), /locked/i);
  assert.throws(() => resolveModel('persona', undefined, aesUser.username), /locked/i);
  assert.throws(() => updateModelGlobalSettings(aesUser.username, { includePersonaSummary: false }), /locked/i);

  // Unlock profile: reads succeed again
  assert.equal(unlockProfile(profileDir, 'vault-password-123'), true);
  assert.equal(loadModelRegistry(false, aesUser.username).models['enc-model']?.model, 'secret-encrypted-model');
  lockProfile(profileDir);

  // Guest profile with legacy registry must NOT write migration on read, and Big Brother definition must NOT write operator.json!
  const guestPaths = getProfilePaths('guest');
  fs.mkdirSync(guestPaths.etc, { recursive: true });
  const legacyGuestJson = JSON.stringify({
    version: '1.0.0',
    description: 'Legacy guest fixture',
    defaults: { persona: 'base', environmentRouter: 'legacy-router' },
    models: {
      base: { provider: 'ollama', model: 'qwen3.5:9b', roles: ['persona'], adapters: [], description: 'Base', options: {} },
    },
  });
  const guestModelsPath = path.join(guestPaths.etc, 'models.json');
  fs.writeFileSync(guestModelsPath, legacyGuestJson);
  const guestOperatorPath = path.join(guestPaths.etc, 'operator.json');
  assert.equal(fs.existsSync(guestOperatorPath), false);

  const guestLoaded = loadModelRegistry(true, 'guest');
  assert.equal(guestLoaded.defaults.autonomy, 'base');
  assert.equal(fs.readFileSync(guestModelsPath, 'utf8'), legacyGuestJson, 'Guest read must not write migration to disk');

  const bbCodex = bigBrotherModelDefinition(BIG_BROTHER_CODEX_MODEL_ID, 'guest');
  const bbGemini = bigBrotherModelDefinition(BIG_BROTHER_GEMINI_MODEL_ID, 'guest');
  assert.equal(fs.existsSync(guestOperatorPath), false, 'Big Brother model definition must not create operator.json on read');
  assert.notEqual(bbCodex.model, 'gpt-6.1-sol');
  assert.notEqual(bbGemini.model, 'gemini-4-hydrogen-low');
  assert.equal(validateRegistry({
    version: '1.0.0',
    description: 'Big Brother slot validation',
    defaults: { persona: BIG_BROTHER_CODEX_MODEL_ID },
    models: {},
  }).valid, true);

  // Saved Big Brother options, capabilities, and metadata are merged instead of discarded
  const bbMergeUser = createUser('sec-bb-merge', 'bb-merge-pass-123', 'standard');
  writeRegistry(bbMergeUser.username, {
    defaults: { persona: BIG_BROTHER_CODEX_MODEL_ID },
    models: {
      [BIG_BROTHER_CODEX_MODEL_ID]: {
        provider: 'big-brother',
        model: 'custom-codex-model',
        adapters: [],
        roles: ['persona'],
        capabilities: ['text', 'image'],
        description: 'Custom Codex slot',
        options: { contextWindow: 128000, enableThinking: true },
        metadata: { reasoningEffort: 'high', customTag: 'preserved' },
      },
    },
  });
  const mergedByRole = resolveModel('persona', undefined, bbMergeUser.username);
  const mergedById = resolveModelById(BIG_BROTHER_CODEX_MODEL_ID, bbMergeUser.username);
  for (const merged of [mergedByRole, mergedById]) {
    assert.equal(merged.provider, 'big-brother');
    assert.equal(merged.model, 'custom-codex-model');
    assert.equal(merged.options.contextWindow, 128000);
    assert.equal(merged.options.enableThinking, true);
    assert.deepEqual(merged.capabilities, ['text', 'image']);
    assert.equal(merged.metadata.cliProvider, 'codex');
    assert.equal(merged.metadata.reasoningEffort, 'high');
    assert.equal(merged.metadata.customTag, 'preserved');
  }
});

test('response-llm parseBigBrotherResponse matches only trailing json fence, and curator/big-brother-tools enforce auth & abort', async () => {
  // Earlier example JSON fence must not hijack the trailing action block!
  const multiFence = [
    'Here is an example config you asked about:',
    '```json',
    '{"example": true}',
    '```',
    'I have reviewed your feedback and will refine the plan.',
    '```json',
    '{"suggestedAction":"revise_plan","actionData":{"feedbackSummary":"Updated step 2","userApproves":false}}',
    '```',
  ].join('\n');
  const parsed = parseBigBrotherResponse(multiFence);
  assert.equal(parsed.suggestedAction, 'revise_plan');
  assert.deepEqual(parsed.actionData, { feedbackSummary: 'Updated step 2', userApproves: false });
  assert.match(parsed.response, /\{"example": true\}/);

  // CuratorLLMNode rejects missing/guest username upfront and rethrows AbortError
  await assert.rejects(
    CuratorLLMNode.execute({ memories: [], personaSummary: 'Test persona' }, { username: 'guest' }, {}),
    /authenticated user/i,
  );
  const aborted = new AbortController();
  aborted.abort(new DOMException('Cancelled curator', 'AbortError'));
  await assert.rejects(
    CuratorLLMNode.execute(
      { memories: [{ id: 'm1', timestamp: '2026-09-01T00:00:00.000Z', content: 'Hello', path: '/tmp/m1.json' }], personaSummary: 'Test persona' },
      { username: 'sec-alice', abortSignal: aborted.signal },
      {},
    ),
    /Cancelled curator|AbortError/,
  );

  // Big Brother tool nodes reject guest/anonymous/missing username, missing graphExecution, and aborted signal
  await assert.rejects(
    bigBrotherToolRequestNode.execute({ request: 'test' }, { username: 'guest' }, {}),
    /authenticated owner user/i,
  );
  await assert.rejects(
    bigBrotherToolRequestNode.execute({ request: 'test' }, { username: 'sec-alice' }, {}),
    /durable graph execution context/i,
  );
  await assert.rejects(
    bigBrotherToolExecutionNode.execute({ request: 'test' }, { username: 'anonymous' }, {}),
    /authenticated owner user/i,
  );
  await assert.rejects(
    bigBrotherToolExecutionNode.execute({ request: 'test' }, { username: 'sec-alice', abortSignal: aborted.signal }, {}),
    /Cancelled curator|AbortError/,
  );

  // Embedder validation rejects dimension mismatch & honors cognitiveMode in isEmbeddingServiceAvailable
  const embUser = createUser('sec-embed-user', 'embed-pass-1234', 'standard');
  writeRegistry(embUser.username, {
    defaults: { embedder: 'emb-default' },
    models: {
      'emb-default': {
        provider: 'llama-cpp',
        model: 'emb-default-model',
        roles: ['embedder'],
        adapters: [],
        description: 'Default embedder',
        options: { endpoint: llamaEndpoint, dimensions: 4 },
      },
      'emb-env': {
        provider: 'llama-cpp',
        model: 'emb-env-model',
        roles: ['embedder'],
        adapters: [],
        description: 'Environment embedder',
        options: { endpoint: llamaEndpoint, dimensions: 3 },
      },
    },
    cognitiveModeMappings: {
      environment: { embedder: 'emb-env' },
    },
  });
  llamaHandler = (url) => {
    if (url.endsWith('/health')) return { json: { status: 'ok' } };
    if (url.endsWith('/v1/models')) return { json: { data: [{ id: 'emb-env-model' }] } };
    return { json: { data: [{ embedding: [0.1, 0.2, 0.3] }] } };
  };
  await assert.rejects(
    callEmbeddings({ text: 'hello', userId: embUser.username }),
    /dimension mismatch/i,
  );
  const envEmb = await callEmbeddings({ text: 'hello', userId: embUser.username, cognitiveMode: 'environment' });
  assert.equal(envEmb.dimensions, 3);
  assert.equal(await isEmbeddingServiceAvailable(embUser.username, 'environment'), true);
  assert.equal(await isEmbeddingServiceAvailable(embUser.username, 'dual'), false);
});
