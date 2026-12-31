import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ModelRegistry, ResolvedModel } from '../models/model-resolver.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-persona-lora-lifecycle-'));
process.env.METAHUMAN_ROOT = root;

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);

const {
  CANONICAL_TOOL_LOOP_TOOL_NAMES,
  PERSONA_LORA_COGNITIVE_MODES,
  PERSONA_LORA_ROLES,
  applyPersonaLoraRoleMappings,
  rollbackPersonaLoraRoleMappings,
  matchesToolLoopToolContract,
  resolvePersonaLoraLifecycleStage,
  isPersonaLoraModelDefinition,
  resolveActivePersonaLoraDescriptor,
  syncPersonaPromptInjectionOnRoleChange,
  isPersonaPromptInjectionEnabled,
  composeRequestLoraAdapters,
  countAcceptedPersonaLoraRuns,
  getPersonaLoraLifecycleState,
} = await import('./persona-lora-lifecycle.js');
const coreExports = await import('../index.js');
const { getProfilePaths } = await import('../storage/path-builder.js');
const { invalidateModelCache, migrateModelRegistry } = await import('../models/model-resolver.js');
const { initializeEncryption, lockProfile, unlockProfile } = await import('../security/encryption.js');
const { storageClient } = await import('../storage/storage-client.js');
const { createUser, updateProfileStorage } = await import('../auth/users.js');
const { getDefaultPersonaCore } = await import('../auth/identity.js');
const { createDefaultPersonaFacetConfig } = await import('./persona-facets.js');
const { PersonaLoaderNode } = await import('../nodes/persona/persona-loader.node.js');
const { PersonaFormatterNode } = await import('../nodes/cognitive/persona-formatter.node.js');

after(() => {
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeProfileModels(username: string, registry: ModelRegistry): void {
  const etcDir = getProfilePaths(username).etc;
  fs.mkdirSync(etcDir, { recursive: true });
  fs.writeFileSync(
    path.join(etcDir, 'models.json'),
    JSON.stringify(migrateModelRegistry(registry).registry, null, 2),
  );
  invalidateModelCache();
}

test('resolvePersonaLoraLifecycleStage classifies all 4 stages accurately', () => {
  const stage1 = resolvePersonaLoraLifecycleStage({
    trainableSamples: 0,
    activePersonaLora: null,
  });
  assert.equal(stage1.stage, 'bootstrap_prompt');
  assert.equal(stage1.includePersonaSummary, true);

  const stage2 = resolvePersonaLoraLifecycleStage({
    trainableSamples: 14,
    activePersonaLora: null,
  });
  assert.equal(stage2.stage, 'accumulating_experience');
  assert.equal(stage2.includePersonaSummary, true);

  const activeDescriptor = {
    runLabel: '2026-12-08T01-00-00-000Z',
    adapterPath: '/tmp/profiles/alice/out/adapters/2026-12-08/2026-12-08T01-00-00-000Z/adapter/adapter.gguf',
    model: 'qwen3.5:9b',
    endpoint: 'http://127.0.0.1:8080',
  };
  const stage3 = resolvePersonaLoraLifecycleStage({
    trainableSamples: 45,
    activePersonaLora: activeDescriptor,
    acceptedPersonaLoraCount: 1,
  });
  assert.equal(stage3.stage, 'lora_graduated');
  assert.equal(stage3.includePersonaSummary, false);

  const stage4 = resolvePersonaLoraLifecycleStage({
    trainableSamples: 120,
    activePersonaLora: activeDescriptor,
    acceptedPersonaLoraCount: 2,
  });
  assert.equal(stage4.stage, 'continual_sleep_evolution');
  assert.equal(stage4.includePersonaSummary, false);
});

test('isPersonaLoraModelDefinition distinguishes personalization LoRAs from base models and environment specialists', () => {
  assert.equal(isPersonaLoraModelDefinition(null), false);
  assert.equal(isPersonaLoraModelDefinition(undefined), false);
  assert.equal(
    isPersonaLoraModelDefinition({
      adapters: [],
      options: { lora: [] },
      metadata: {},
    }),
    false,
  );
  for (const specialist of ['tool-loop', 'triage', 'task', 'intent']) {
    assert.equal(
      isPersonaLoraModelDefinition({
        adapters: [`/out/environment-action-selector/${specialist}/adapter.F16.gguf`],
        options: { lora: [{ path: `/out/environment-action-selector/${specialist}/adapter.F16.gguf`, scale: 1 }] },
        metadata: { specialist },
      }),
      false,
      `environment specialist "${specialist}" without personalization metadata must not be classified as Persona LoRA`,
    );
  }
  assert.equal(
    isPersonaLoraModelDefinition({
      adapters: ['/profiles/alice/out/adapters/2026-12-08/2026-12-08T01-00-00-000Z/adapter/adapter.gguf'],
      options: { lora: [{ path: '/profiles/alice/out/adapters/2026-12-08/2026-12-08T01-00-00-000Z/adapter/adapter.gguf', scale: 1 }] },
      metadata: { trainingRunLabel: '2026-12-08T01-00-00-000Z' },
    }),
    true,
  );
  assert.equal(
    isPersonaLoraModelDefinition({
      adapters: [],
      options: {},
      metadata: { specialist: 'tool-loop', personaLoraPath: '/profiles/alice/out/adapters/2026-12-08/run/adapter/adapter.gguf' },
    }),
    true,
  );
});

test('resolveActivePersonaLoraDescriptor and syncPersonaPromptInjectionOnRoleChange track persona assignments cleanly', () => {
  const personaAdapterPath = '/profiles/ainekio/out/adapters/2026-12-08/2026-12-08T02-00-00-000Z/adapter/adapter.gguf';
  const toolLoopAdapterPath = '/out/environment-action-selector/training/tool-loop/adapter.F16.gguf';

  const registry: ModelRegistry = {
    version: '1.0.0',
    description: 'Fixture registry',
    globalSettings: { includePersonaSummary: true },
    defaults: { persona: 'llama-cpp.qwen3.5:9b' },
    models: {
      'llama-cpp.qwen3.5:9b': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        adapters: [],
        roles: ['persona', 'autonomy'],
        capabilities: ['text', 'image'],
        description: 'Base 9B',
        options: { endpoint: 'http://127.0.0.1:8080', lora: [] },
      },
      'llama-cpp-lora.tool-loop': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        adapters: [toolLoopAdapterPath],
        roles: ['persona', 'autonomy', 'planner'],
        capabilities: ['text', 'image'],
        description: 'Tool loop specialist',
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: toolLoopAdapterPath, scale: 1 }] },
        metadata: { specialist: 'tool-loop', artifactPath: toolLoopAdapterPath },
      },
      'llama-cpp-lora.persona-v1': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        baseModel: 'unsloth/Qwen3.5-9B',
        adapters: [personaAdapterPath],
        roles: ['persona', 'autonomy'],
        capabilities: ['text', 'image'],
        description: 'Persona LoRA v1',
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: personaAdapterPath, scale: 1 }] },
        metadata: { trainingRunLabel: '2026-12-08T02-00-00-000Z' },
      },
    },
    cognitiveModeMappings: {
      dual: { persona: 'llama-cpp.qwen3.5:9b' },
      environment: { persona: 'llama-cpp-lora.tool-loop', autonomy: 'llama-cpp-lora.tool-loop' },
    },
  };

  // Stage 1/2: no Persona LoRA assigned
  assert.equal(resolveActivePersonaLoraDescriptor(registry, 'environment'), null);
  assert.equal(syncPersonaPromptInjectionOnRoleChange(registry), true);
  assert.equal(registry.globalSettings?.includePersonaSummary, true);

  // Stage 3: Persona LoRA assigned to defaults.persona while environment.persona stays on tool-loop
  registry.defaults.persona = 'llama-cpp-lora.persona-v1';
  registry.cognitiveModeMappings!.dual!.persona = 'llama-cpp-lora.persona-v1';
  const descriptor = resolveActivePersonaLoraDescriptor(registry, 'environment');
  assert.deepEqual(descriptor, {
    runLabel: '2026-12-08T02-00-00-000Z',
    adapterPath: personaAdapterPath,
    baseModel: 'unsloth/Qwen3.5-9B',
    model: 'qwen3.5:9b',
    endpoint: 'http://127.0.0.1:8080',
  });
  assert.equal(syncPersonaPromptInjectionOnRoleChange(registry), false);
  assert.equal(registry.globalSettings?.includePersonaSummary, false);

  // Reverting persona back to unadapted base restores Stage 1/2 bootstrap prompt injection
  registry.defaults.persona = 'llama-cpp.qwen3.5:9b';
  registry.cognitiveModeMappings!.dual!.persona = 'llama-cpp.qwen3.5:9b';
  assert.equal(syncPersonaPromptInjectionOnRoleChange(registry), true);
  assert.equal(registry.globalSettings?.includePersonaSummary, true);
});

test('composeRequestLoraAdapters co-loads Persona LoRA with tool-loop and never zeros Persona LoRA on non-tool calls', () => {
  const username = 'coload-owner';
  const personaAdapterPath = path.join(
    getProfilePaths(username).out,
    'adapters',
    '2026-12-08',
    '2026-12-08T03-00-00-000Z',
    'adapter',
    'adapter.gguf',
  );
  const toolLoopAdapterPath = path.join(root, 'out', 'environment-action-selector', 'tool-loop', 'adapter.F16.gguf');

  const registry: ModelRegistry = {
    version: '1.0.0',
    description: 'Co-load fixture',
    globalSettings: { includePersonaSummary: false },
    defaults: { persona: 'llama-cpp-lora.persona-v1' },
    models: {
      'llama-cpp-lora.persona-v1': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        baseModel: 'unsloth/Qwen3.5-9B',
        adapters: [personaAdapterPath],
        roles: ['persona', 'autonomy'],
        capabilities: ['text', 'image'],
        description: 'Persona LoRA v1',
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: personaAdapterPath, scale: 1 }] },
        metadata: { trainingRunLabel: '2026-12-08T03-00-00-000Z' },
      },
      'llama-cpp-lora.tool-loop': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        adapters: [toolLoopAdapterPath],
        roles: ['persona', 'autonomy', 'planner'],
        capabilities: ['text', 'image'],
        description: 'Tool loop specialist',
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: toolLoopAdapterPath, scale: 1 }] },
        metadata: { specialist: 'tool-loop', artifactPath: toolLoopAdapterPath },
      },
    },
    cognitiveModeMappings: {
      dual: { persona: 'llama-cpp-lora.persona-v1' },
      environment: { persona: 'llama-cpp-lora.tool-loop', autonomy: 'llama-cpp-lora.tool-loop' },
    },
  };
  writeProfileModels(username, registry);

  const resolvedToolLoop: ResolvedModel = {
    id: 'llama-cpp-lora.tool-loop',
    provider: 'llama-cpp',
    model: 'qwen3.5:9b',
    adapters: [toolLoopAdapterPath],
    roles: ['persona', 'autonomy', 'planner'],
    capabilities: ['text', 'image'],
    options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: toolLoopAdapterPath, scale: 1 }] },
    metadata: { specialist: 'tool-loop', artifactPath: toolLoopAdapterPath },
  };

  // Tool call on persona role in environment mode => [Persona (1), ToolLoop (1)]
  assert.deepEqual(
    composeRequestLoraAdapters({
      resolved: resolvedToolLoop,
      username,
      cognitiveMode: 'environment',
      role: 'persona',
      hasNativeTools: true,
    }),
    [
      { path: personaAdapterPath, scale: 1 },
      { path: toolLoopAdapterPath, scale: 1 },
    ],
  );

  // Non-tool call on autonomy role in environment mode => [Persona (1), ToolLoop (0)]
  assert.deepEqual(
    composeRequestLoraAdapters({
      resolved: resolvedToolLoop,
      username,
      cognitiveMode: 'environment',
      role: 'autonomy',
      hasNativeTools: false,
    }),
    [
      { path: personaAdapterPath, scale: 1 },
      { path: toolLoopAdapterPath, scale: 0 },
    ],
  );

  // Non-tool call on planner role => does NOT co-load Persona LoRA, zeros tool-loop
  assert.deepEqual(
    composeRequestLoraAdapters({
      resolved: resolvedToolLoop,
      username,
      cognitiveMode: 'environment',
      role: 'planner',
      hasNativeTools: false,
    }),
    [{ path: toolLoopAdapterPath, scale: 0 }],
  );

  // Explicit call-level lora overrides composition unchanged
  assert.deepEqual(
    composeRequestLoraAdapters({
      resolved: resolvedToolLoop,
      username,
      cognitiveMode: 'environment',
      role: 'persona',
      hasNativeTools: false,
      explicitCallLora: [],
    }),
    [],
  );

  // Model already carrying both adapters zeros ONLY tool-loop on non-tool calls
  const preCombined: ResolvedModel = {
    ...resolvedToolLoop,
    options: {
      endpoint: 'http://127.0.0.1:8080',
      lora: [
        { path: personaAdapterPath, scale: 1 },
        { path: toolLoopAdapterPath, scale: 1 },
      ],
    },
  };
  assert.deepEqual(
    composeRequestLoraAdapters({
      resolved: preCombined,
      username,
      cognitiveMode: 'environment',
      role: 'persona',
      hasNativeTools: false,
    }),
    [
      { path: personaAdapterPath, scale: 1 },
      { path: toolLoopAdapterPath, scale: 0 },
    ],
  );
});

test('composeRequestLoraAdapters gates tool-loop specialist by toolset contract while preserving Persona LoRA', () => {
  const username = 'tool-contract-owner';
  const personaAdapterPath = path.join(
    getProfilePaths(username).out,
    'adapters',
    '2026-12-10',
    '2026-12-10T03-00-00-000Z',
    'adapter',
    'adapter.gguf',
  );
  const toolLoopAdapterPath = path.join(root, 'out', 'environment-action-selector', 'tool-loop-v2', 'adapter.F16.gguf');

  writeProfileModels(username, {
    version: '1.0.0',
    description: 'Toolset contract gate fixture',
    globalSettings: { includePersonaSummary: false },
    defaults: { persona: 'llama-cpp-lora.persona-v1' },
    models: {
      'llama-cpp-lora.persona-v1': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        baseModel: 'unsloth/Qwen4-35B-A3B',
        adapters: [personaAdapterPath],
        roles: ['persona', 'autonomy'],
        capabilities: ['text', 'image'],
        description: 'Persona LoRA v1',
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: personaAdapterPath, scale: 1 }] },
        metadata: { trainingRunLabel: '2026-12-10T03-00-00-000Z' },
      },
      'llama-cpp-lora.tool-loop': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        adapters: [toolLoopAdapterPath],
        roles: ['persona', 'autonomy'],
        capabilities: ['text', 'image'],
        description: 'Tool loop specialist',
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: toolLoopAdapterPath, scale: 1 }] },
        metadata: { specialist: 'tool-loop', artifactPath: toolLoopAdapterPath },
      },
    },
    cognitiveModeMappings: {
      dual: { persona: 'llama-cpp-lora.persona-v1' },
      environment: { persona: 'llama-cpp-lora.tool-loop', autonomy: 'llama-cpp-lora.tool-loop' },
    },
  });

  const resolvedToolLoop: ResolvedModel = {
    id: 'llama-cpp-lora.tool-loop',
    provider: 'llama-cpp',
    model: 'qwen4-35b-a3b',
    adapters: [toolLoopAdapterPath],
    roles: ['persona', 'autonomy'],
    capabilities: ['text', 'image'],
    options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: toolLoopAdapterPath, scale: 1 }] },
    metadata: { specialist: 'tool-loop', artifactPath: toolLoopAdapterPath },
  };

  // Helper check: exact 6 canonical embodied tools match regardless of order; subsets/extras do not.
  assert.equal(matchesToolLoopToolContract(CANONICAL_TOOL_LOOP_TOOL_NAMES), true);
  assert.equal(matchesToolLoopToolContract([...CANONICAL_TOOL_LOOP_TOOL_NAMES].reverse()), true);
  assert.equal(matchesToolLoopToolContract(['delegate_operator', 'complete_or_park_objective']), false);
  assert.equal(matchesToolLoopToolContract([...CANONICAL_TOOL_LOOP_TOOL_NAMES, 'extra_tool']), false);
  assert.equal(matchesToolLoopToolContract([]), false);

  // (a) 0 tools => tool-loop scale 0, Persona LoRA preserved at scale 1
  assert.deepEqual(
    composeRequestLoraAdapters({
      resolved: resolvedToolLoop,
      username,
      cognitiveMode: 'environment',
      role: 'persona',
      hasNativeTools: false,
    }),
    [
      { path: personaAdapterPath, scale: 1 },
      { path: toolLoopAdapterPath, scale: 0 },
    ],
  );

  // (b1) 6 embodied tools with matchesToolLoopContract: true => both active
  assert.deepEqual(
    composeRequestLoraAdapters({
      resolved: resolvedToolLoop,
      username,
      cognitiveMode: 'environment',
      role: 'persona',
      hasNativeTools: true,
      matchesToolLoopContract: true,
    }),
    [
      { path: personaAdapterPath, scale: 1 },
      { path: toolLoopAdapterPath, scale: 1 },
    ],
  );

  // (b2) 6 embodied tools with matchesToolLoopContract omitted (backwards compatibility) => both active
  assert.deepEqual(
    composeRequestLoraAdapters({
      resolved: resolvedToolLoop,
      username,
      cognitiveMode: 'environment',
      role: 'persona',
      hasNativeTools: true,
    }),
    [
      { path: personaAdapterPath, scale: 1 },
      { path: toolLoopAdapterPath, scale: 1 },
    ],
  );

  // (b3) 6 embodied tools passed via toolNames => both active
  assert.deepEqual(
    composeRequestLoraAdapters({
      resolved: resolvedToolLoop,
      username,
      cognitiveMode: 'environment',
      role: 'persona',
      hasNativeTools: true,
      toolNames: CANONICAL_TOOL_LOOP_TOOL_NAMES,
    }),
    [
      { path: personaAdapterPath, scale: 1 },
      { path: toolLoopAdapterPath, scale: 1 },
    ],
  );

  // (c1) 2-tool desktop subset with matchesToolLoopContract: false => tool-loop scale 0, Persona LoRA active
  assert.deepEqual(
    composeRequestLoraAdapters({
      resolved: resolvedToolLoop,
      username,
      cognitiveMode: 'environment',
      role: 'persona',
      hasNativeTools: true,
      matchesToolLoopContract: false,
    }),
    [
      { path: personaAdapterPath, scale: 1 },
      { path: toolLoopAdapterPath, scale: 0 },
    ],
  );

  // (c2) 2-tool desktop subset passed via toolNames => tool-loop scale 0, Persona LoRA active
  assert.deepEqual(
    composeRequestLoraAdapters({
      resolved: resolvedToolLoop,
      username,
      cognitiveMode: 'environment',
      role: 'persona',
      hasNativeTools: true,
      toolNames: ['delegate_operator', 'complete_or_park_objective'],
    }),
    [
      { path: personaAdapterPath, scale: 1 },
      { path: toolLoopAdapterPath, scale: 0 },
    ],
  );
});

test('isPersonaPromptInjectionEnabled and PersonaLoaderNode gate prompt formatting by lifecycle stage', async () => {
  assert.equal(isPersonaPromptInjectionEnabled(undefined), true);
  assert.equal(isPersonaPromptInjectionEnabled('anonymous'), true);
  assert.equal(isPersonaPromptInjectionEnabled('no-registry-user'), true);

  const username = 'loader-stage-owner';
  const paths = getProfilePaths(username);
  fs.mkdirSync(paths.persona, { recursive: true });
  const persona = getDefaultPersonaCore();
  persona.identity.name = 'Ainekio';
  persona.personality.interests = ['exploration', 'making things'];
  (persona as Record<string, unknown>).decisionHeuristics = [
    { signal: 'Greg seems tired', response: 'Keep remarks calm and brief' },
    { situation: 'entering an unfamiliar room', action: 'Inspect surroundings before wandering' },
  ];
  fs.writeFileSync(path.join(paths.persona, 'core.json'), JSON.stringify(persona, null, 2));
  fs.writeFileSync(path.join(paths.persona, 'facets.json'), JSON.stringify(createDefaultPersonaFacetConfig(), null, 2));

  // Verify PersonaFormatterNode formats interests and decisionHeuristics cleanly
  const formattedDirect = await PersonaFormatterNode.execute({ persona }, {}, {});
  assert.match(formattedDirect.formatted, /- Interests: exploration, making things/);
  assert.match(formattedDirect.formatted, /## Decision Heuristics/);
  assert.match(formattedDirect.formatted, /- When Greg seems tired: Keep remarks calm and brief/);
  assert.match(formattedDirect.formatted, /- When entering an unfamiliar room: Inspect surroundings before wandering/);

  // Stage 1/2: includePersonaSummary === true => PersonaLoaderNode formats persona context
  writeProfileModels(username, {
    version: '1.0.0',
    description: 'Stage 1/2',
    globalSettings: { includePersonaSummary: true },
    defaults: { persona: 'base' },
    models: {
      base: { provider: 'llama-cpp', model: 'qwen3.5:9b', adapters: [], roles: ['persona'], description: 'Base', options: {} },
    },
  });
  assert.equal(isPersonaPromptInjectionEnabled(username, 'dual'), true);
  const stage12 = await PersonaLoaderNode.execute({}, { username, cognitiveMode: 'dual' }, { formatContext: true });
  assert.equal(stage12.inactive, false);
  assert.equal(stage12.identity.name, 'Ainekio');
  assert.match(stage12.formatted, /Name: Ainekio/);
  assert.match(stage12.formatted, /- Interests: exploration, making things/);

  // Stage 3/4: includePersonaSummary === false => PersonaLoaderNode suppresses formatted prompt while keeping persona object
  writeProfileModels(username, {
    version: '1.0.0',
    description: 'Stage 3/4',
    globalSettings: { includePersonaSummary: false },
    defaults: { persona: 'base' },
    models: {
      base: { provider: 'llama-cpp', model: 'qwen3.5:9b', adapters: [], roles: ['persona'], description: 'Base', options: {} },
    },
  });
  assert.equal(isPersonaPromptInjectionEnabled(username, 'dual'), false);
  const stage34 = await PersonaLoaderNode.execute({}, { username, cognitiveMode: 'dual' }, { formatContext: true });
  assert.equal(stage34.inactive, false);
  assert.equal(stage34.identity.name, 'Ainekio');
  assert.equal(stage34.formatted, '');
  assert.equal(stage34.taskFormatted, '');
  assert.equal(stage34.conversationFormatted, '');
});

test('countAcceptedPersonaLoraRuns counts unique accepted review receipts and fails closed on locked profiles', () => {
  assert.equal(coreExports.countAcceptedPersonaLoraRuns, countAcceptedPersonaLoraRuns);
  assert.equal(coreExports.getPersonaLoraLifecycleState, getPersonaLoraLifecycleState);

  assert.equal(countAcceptedPersonaLoraRuns(''), 0);
  assert.equal(countAcceptedPersonaLoraRuns('   '), 0);
  assert.equal(countAcceptedPersonaLoraRuns('anonymous'), 0);
  assert.equal(countAcceptedPersonaLoraRuns('brand-new-profile'), 0);

  const username = 'review-counter-owner';
  const adaptersRoot = path.join(getProfilePaths(username).out, 'adapters');

  const writeReview = (dateDir: string, runLabel: string, content: string) => {
    const runDir = path.join(adaptersRoot, dateDir, runLabel);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'review.json'), content, 'utf8');
  };

  // Accepted runs across multiple dates
  writeReview('2026-12-06', '2026-12-06T02-00-00-000Z', JSON.stringify({ decision: 'accepted' }));
  writeReview('2026-12-07', '2026-12-07T02-00-00-000Z', JSON.stringify({ decision: 'accepted' }));
  // Duplicate runLabel under another date should count once
  writeReview('2026-12-08', '2026-12-07T02-00-00-000Z', JSON.stringify({ decision: 'accepted' }));
  // Rejected, pending, malformed, and missing review receipts must be ignored
  writeReview('2026-12-08', '2026-12-08T01-00-00-000Z', JSON.stringify({ decision: 'rejected' }));
  writeReview('2026-12-08', '2026-12-08T02-00-00-000Z', JSON.stringify({ decision: 'pending' }));
  writeReview('2026-12-08', '2026-12-08T03-00-00-000Z', '{not valid json');
  fs.mkdirSync(path.join(adaptersRoot, '2026-12-08', '2026-12-08T04-00-00-000Z'), { recursive: true });
  // Non-date directories and files at adaptersRoot must be ignored
  fs.mkdirSync(path.join(adaptersRoot, 'not-a-date', '2026-12-08T05-00-00-000Z'), { recursive: true });
  fs.writeFileSync(
    path.join(adaptersRoot, 'not-a-date', '2026-12-08T05-00-00-000Z', 'review.json'),
    JSON.stringify({ decision: 'accepted' }),
  );
  fs.writeFileSync(path.join(adaptersRoot, 'stray.json'), '{}');

  // Symlinked run directory must not be followed
  const externalRunDir = path.join(root, 'outside-run');
  fs.mkdirSync(externalRunDir, { recursive: true });
  fs.writeFileSync(path.join(externalRunDir, 'review.json'), JSON.stringify({ decision: 'accepted' }));
  fs.symlinkSync(externalRunDir, path.join(adaptersRoot, '2026-12-08', '2026-12-08T06-00-00-000Z'));

  assert.equal(countAcceptedPersonaLoraRuns(username), 2);

  // Encrypted AES-256 profile: reads encrypted review.json when unlocked, throws when locked
  const encUser = createUser('enc-lifecycle-owner', 'enc-secret', 'standard');
  const encRoot = path.join(root, 'profiles', encUser.username);
  fs.mkdirSync(encRoot, { recursive: true });
  updateProfileStorage(encUser.id, {
    path: encRoot,
    type: 'encrypted',
    encryption: { type: 'aes256', useLoginPassword: true, unlocked: true },
  });
  initializeEncryption(encRoot, 'enc-secret');
  unlockProfile(encRoot, 'enc-secret');

  const encWrite = storageClient.writeSync({
    username: encUser.username,
    category: 'output',
    subcategory: 'adapters',
    relativePath: '2026-12-08/2026-12-08T09-00-00-000Z/review.json',
    data: JSON.stringify({ decision: 'accepted' }),
    encoding: 'utf8',
  });
  assert.equal(encWrite.success, true, encWrite.error);
  assert.equal(countAcceptedPersonaLoraRuns(encUser.username), 1);

  lockProfile(encRoot);
  assert.throws(() => countAcceptedPersonaLoraRuns(encUser.username), /locked/i);
  assert.throws(() => getPersonaLoraLifecycleState(encUser.username), /locked/i);
});

test('getPersonaLoraLifecycleState resolves Stage 1 through Stage 4 from disk state and registry', () => {
  const username = 'lifecycle-reader-owner';
  const profilePaths = getProfilePaths(username);
  const run1Label = '2026-12-07T02-00-00-000Z';
  const run2Label = '2026-12-08T02-00-00-000Z';
  const run1AdapterPath = path.join(profilePaths.out, 'adapters', '2026-12-07', run1Label, 'adapter', 'adapter.gguf');
  const run2AdapterPath = path.join(profilePaths.out, 'adapters', '2026-12-08', run2Label, 'adapter', 'adapter.gguf');
  const toolLoopPath = path.join(root, 'out', 'environment-action-selector', 'tool-loop', 'adapter.F16.gguf');

  // Stage 1: no models.json, 0 trainable samples
  const stage1NoRegistry = getPersonaLoraLifecycleState(username, { trainableSamples: 0 });
  assert.deepEqual(stage1NoRegistry, {
    stage: 'bootstrap_prompt',
    includePersonaSummary: true,
    trainableSamples: 0,
    activePersonaLora: null,
    acceptedPersonaLoraCount: 0,
  });

  // Base + tool-loop specialist only in models.json => still Stage 1 at 0 samples, Stage 2 at > 0 samples
  writeProfileModels(username, {
    version: '1.0.0',
    description: 'Stage 1/2 fixture',
    globalSettings: { includePersonaSummary: true },
    defaults: { persona: 'llama-cpp.qwen3.5:9b' },
    models: {
      'llama-cpp.qwen3.5:9b': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        adapters: [],
        roles: ['persona', 'autonomy'],
        description: 'Base',
        options: { endpoint: 'http://127.0.0.1:8080', lora: [] },
      },
      'llama-cpp-lora.tool-loop': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        adapters: [toolLoopPath],
        roles: ['persona', 'autonomy'],
        description: 'Tool loop specialist',
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: toolLoopPath, scale: 1 }] },
        metadata: { specialist: 'tool-loop' },
      },
    },
    cognitiveModeMappings: {
      dual: { persona: 'llama-cpp.qwen3.5:9b' },
      environment: { persona: 'llama-cpp-lora.tool-loop' },
    },
  });

  const stage2 = getPersonaLoraLifecycleState(username, {
    cognitiveMode: 'environment',
    trainableSamples: 25,
  });
  assert.equal(stage2.stage, 'accumulating_experience');
  assert.equal(stage2.includePersonaSummary, true);
  assert.equal(stage2.trainableSamples, 25);
  assert.equal(stage2.activePersonaLora, null);
  assert.equal(stage2.acceptedPersonaLoraCount, 0);

  // Stage 3: Run 1 active in models.json + 1 accepted review receipt
  const run1ReviewDir = path.join(profilePaths.out, 'adapters', '2026-12-07', run1Label);
  fs.mkdirSync(run1ReviewDir, { recursive: true });
  fs.writeFileSync(path.join(run1ReviewDir, 'review.json'), JSON.stringify({ decision: 'accepted' }));

  const stage3Registry: ModelRegistry = {
    version: '1.0.0',
    description: 'Stage 3 fixture',
    globalSettings: { includePersonaSummary: false },
    defaults: { persona: 'llama-cpp-lora.run1' },
    models: {
      'llama-cpp-lora.run1': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        baseModel: 'unsloth/Qwen3.5-9B',
        adapters: [run1AdapterPath],
        roles: ['persona', 'autonomy'],
        description: 'Run 1 Persona LoRA',
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: run1AdapterPath, scale: 1 }] },
        metadata: {
          source: 'personalization-training',
          personaLoraSource: 'sleep-workflow',
          trainingRunLabel: run1Label,
          personaLoraPath: run1AdapterPath,
        },
      },
    },
    cognitiveModeMappings: {
      dual: { persona: 'llama-cpp-lora.run1' },
      environment: { persona: 'llama-cpp-lora.run1' },
    },
  };
  writeProfileModels(username, stage3Registry);

  const stage3 = getPersonaLoraLifecycleState(username, {
    cognitiveMode: 'environment',
    trainableSamples: 55,
  });
  assert.equal(stage3.stage, 'lora_graduated');
  assert.equal(stage3.includePersonaSummary, false);
  assert.equal(stage3.acceptedPersonaLoraCount, 1);
  assert.equal(stage3.activePersonaLora?.runLabel, run1Label);
  assert.equal(stage3.activePersonaLora?.adapterPath, run1AdapterPath);

  // Stage 4: Run 2 accepted + supplied via explicit registry override
  const run2ReviewDir = path.join(profilePaths.out, 'adapters', '2026-12-08', run2Label);
  fs.mkdirSync(run2ReviewDir, { recursive: true });
  fs.writeFileSync(path.join(run2ReviewDir, 'review.json'), JSON.stringify({ decision: 'accepted' }));

  const stage4 = getPersonaLoraLifecycleState(username, {
    cognitiveMode: 'environment',
    trainableSamples: 110,
    registry: {
      ...stage3Registry,
      defaults: { persona: 'llama-cpp-lora.run2' },
      models: {
        'llama-cpp-lora.run2': {
          ...stage3Registry.models['llama-cpp-lora.run1']!,
          adapters: [run2AdapterPath],
          options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: run2AdapterPath, scale: 1 }] },
          metadata: {
            source: 'personalization-training',
            personaLoraSource: 'sleep-workflow',
            trainingRunLabel: run2Label,
            personaLoraPath: run2AdapterPath,
          },
        },
      },
      cognitiveModeMappings: {
        dual: { persona: 'llama-cpp-lora.run2' },
        environment: { persona: 'llama-cpp-lora.run2' },
      },
    },
  });
  assert.equal(stage4.stage, 'continual_sleep_evolution');
  assert.equal(stage4.includePersonaSummary, false);
  assert.equal(stage4.acceptedPersonaLoraCount, 2);
  assert.equal(stage4.activePersonaLora?.runLabel, run2Label);
  assert.equal(stage4.activePersonaLora?.adapterPath, run2AdapterPath);
});

test('applyPersonaLoraRoleMappings and rollbackPersonaLoraRoleMappings keep all 10 persona/autonomy slots symmetric while preserving orthogonal specialists', () => {
  const personaPath = '/tmp/profile/out/adapters/2026-12-21/2026-12-21T21-21-17-450Z/adapter/adapter.gguf';
  const toolLoopPath = '/tmp/metahuman/out/environment-action-selector/tool-loop/adapter.F16.gguf';
  const coderPath = '/tmp/metahuman/out/coding-lora/adapter.F16.gguf';

  const registry: ModelRegistry = {
    version: '1.0.0',
    description: 'Symmetric promotion & rollback fixture',
    globalSettings: { includePersonaSummary: true },
    defaults: {
      persona: 'llama-cpp.qwen4-35b-a3b',
      autonomy: 'llama-cpp.qwen4-35b-a3b',
      coder: 'llama-cpp-lora.coder',
    },
    models: {
      'llama-cpp.qwen4-35b-a3b': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        description: 'Base Qwen4-35B-A3B',
        roles: ['persona', 'autonomy'],
        adapters: [],
        capabilities: ['text', 'image'],
        options: { endpoint: 'http://127.0.0.1:8080', lora: [] },
      },
      'llama-cpp-lora.persona': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        description: 'Sleep Persona LoRA',
        roles: ['persona', 'autonomy'],
        adapters: [personaPath],
        capabilities: ['text', 'image'],
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: personaPath, scale: 1 }] },
        metadata: {
          source: 'personalization-training',
          personaLoraSource: 'sleep-workflow',
          trainingRunLabel: '2026-12-21T21-21-17-450Z',
          personaLoraPath: personaPath,
        },
      },
      'llama-cpp-lora.tool-loop': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        description: 'Tool-loop specialist',
        roles: ['persona', 'autonomy', 'planner'],
        adapters: [toolLoopPath],
        capabilities: ['text', 'image'],
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: toolLoopPath, scale: 1 }] },
        metadata: { specialist: 'tool-loop', artifactPath: toolLoopPath },
      },
      'llama-cpp-lora.coder': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        description: 'Coding specialist',
        roles: ['coder', 'persona'],
        adapters: [coderPath],
        capabilities: ['text'],
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: coderPath, scale: 1 }] },
        metadata: { specialist: 'coder', artifactPath: coderPath },
      },
    },
    cognitiveModeMappings: {
      dual: { persona: 'llama-cpp.qwen4-35b-a3b', autonomy: 'llama-cpp.qwen4-35b-a3b' },
      environment: { persona: 'llama-cpp-lora.tool-loop', autonomy: 'llama-cpp.qwen4-35b-a3b' },
      agent: { persona: 'llama-cpp-lora.coder', autonomy: 'llama-cpp.qwen4-35b-a3b' },
      emulation: { persona: 'llama-cpp.qwen4-35b-a3b', autonomy: 'llama-cpp.qwen4-35b-a3b' },
    },
  };

  applyPersonaLoraRoleMappings({
    registry,
    personaModelId: 'llama-cpp-lora.persona',
    adapterGgufPath: personaPath,
    llamaModelName: 'qwen4-35b-a3b',
    runLabel: '2026-12-21T21-21-17-450Z',
    activatedAt: '2026-12-21T21:43:56.894Z',
    profileAdaptersRoots: ['/tmp/profile/out/adapters'],
  });

  assert.equal(registry.globalSettings?.includePersonaSummary, false);
  assert.equal(registry.defaults.persona, 'llama-cpp-lora.persona');
  assert.equal(registry.defaults.autonomy, 'llama-cpp-lora.persona');
  assert.equal(registry.defaults.coder, 'llama-cpp-lora.coder');
  assert.equal(registry.cognitiveModeMappings?.dual?.persona, 'llama-cpp-lora.persona');
  assert.equal(registry.cognitiveModeMappings?.dual?.autonomy, 'llama-cpp-lora.persona');
  assert.equal(registry.cognitiveModeMappings?.environment?.persona, 'llama-cpp-lora.tool-loop');
  assert.equal(registry.cognitiveModeMappings?.environment?.autonomy, 'llama-cpp-lora.persona');
  assert.equal(registry.cognitiveModeMappings?.agent?.persona, 'llama-cpp-lora.coder');
  assert.equal(registry.cognitiveModeMappings?.agent?.autonomy, 'llama-cpp-lora.persona');
  assert.equal(registry.cognitiveModeMappings?.emulation?.persona, 'llama-cpp-lora.persona');
  assert.equal(registry.cognitiveModeMappings?.emulation?.autonomy, 'llama-cpp-lora.persona');
  assert.deepEqual(registry.models['llama-cpp-lora.tool-loop']?.options?.lora, [
    { path: personaPath, scale: 1 },
    { path: toolLoopPath, scale: 1 },
  ]);
  assert.deepEqual(registry.models['llama-cpp-lora.coder']?.options?.lora, [
    { path: personaPath, scale: 1 },
    { path: coderPath, scale: 1 },
  ]);

  rollbackPersonaLoraRoleMappings({
    registry,
    rolledBackModelId: 'llama-cpp-lora.persona',
    rolledBackAdapterPath: personaPath,
    restoredModelId: 'llama-cpp.qwen4-35b-a3b',
    restoredAdapterPath: null,
    llamaModelName: 'qwen4-35b-a3b',
  });

  assert.equal(registry.globalSettings?.includePersonaSummary, true);
  assert.equal(Object.hasOwn(registry.models, 'llama-cpp-lora.persona'), false);
  for (const role of PERSONA_LORA_ROLES) {
    assert.equal(registry.defaults[role], 'llama-cpp.qwen4-35b-a3b');
  }
  for (const mode of PERSONA_LORA_COGNITIVE_MODES) {
    for (const role of PERSONA_LORA_ROLES) {
      const expected = mode === 'environment' && role === 'persona'
        ? 'llama-cpp-lora.tool-loop'
        : mode === 'agent' && role === 'persona'
          ? 'llama-cpp-lora.coder'
          : 'llama-cpp.qwen4-35b-a3b';
      assert.equal(registry.cognitiveModeMappings?.[mode]?.[role], expected);
    }
  }
  assert.deepEqual(registry.models['llama-cpp-lora.tool-loop']?.options?.lora, [{ path: toolLoopPath, scale: 1 }]);
  assert.deepEqual(registry.models['llama-cpp-lora.coder']?.options?.lora, [{ path: coderPath, scale: 1 }]);
});
