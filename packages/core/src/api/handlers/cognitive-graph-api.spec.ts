import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import type { UnifiedRequest, UnifiedUser } from '../types.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const previousRoot = process.env.METAHUMAN_ROOT;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-slice2-api-'));
process.env.METAHUMAN_ROOT = root;

fs.mkdirSync(path.join(root, 'etc', 'cognitive-graphs', 'custom'), { recursive: true });
fs.mkdirSync(path.join(root, 'etc', 'cognitive-graphs', 'backups'), { recursive: true });
fs.mkdirSync(path.join(root, 'logs', 'audit'), { recursive: true });
fs.copyFileSync(path.join(repo, 'etc', 'chat-settings.json'), path.join(root, 'etc', 'chat-settings.json'));
fs.copyFileSync(
  path.join(repo, 'etc', 'cognitive-graphs', 'dual-mode.json'),
  path.join(root, 'etc', 'cognitive-graphs', 'dual-mode.json'),
);

const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled, queryAuditLog } = await import('../../system/audit.js');
setAuditEnabled(false);
const { registerProfileStorageConfigGetter } = await import('../../storage/path-builder.js');
const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../../auth/users.js');
registerProfileStorageConfigGetter(getProfileStorageConfig);
const { initializeEncryption, lockProfile, unlockProfile } = await import('../../security/encryption.js');
const { closeSessionDatabase, createSession, deleteSession } = await import('../../auth/sessions.js');
const { getTTSQueueState } = await import('../../tts/delivery-queue.js');
const { loadGraphForMode } = await import('../../graph/graph-streaming.js');
const { routeRequest } = await import('../router.js');
const { handleGetCognitiveGraph, handleCreateCognitiveGraph } = await import('./cognitive-graph.js');
const { handleListCognitiveGraphs } = await import('./cognitive-graphs.js');
const { handleGetNodeSchemas } = await import('./node-schemas.js');
const { handleGetChatSettings, handleUpdateChatSettings, handleApplyChatPreset } = await import('./chat-settings.js');
const chatSettingsModule = await import('../../settings/chat-settings.js');
const { handleEnqueueTask } = await import('./unified-queue.js');
const { handleExecuteGraphStream } = await import('./execute-graph-stream.js');
const { executeChatTurn } = await import('./persona-chat.js');
const { saveCognitiveMode } = await import('../../graph/cognitive-mode.js');

const ownerAccount = createUser('cg-owner', 'owner-pass', 'owner');
const standardAccount = createUser('cg-standard', 'std-pass', 'standard');
const guestAccount = createUser('guest', '', 'guest');

const encAccount = createUser('cg-enc-owner', 'enc-pass', 'standard');
const encRoot = path.join(root, 'profiles', encAccount.username);
fs.mkdirSync(encRoot, { recursive: true });
updateProfileStorage(encAccount.id, {
  path: encRoot,
  type: 'encrypted',
  encryption: { type: 'aes256', useLoginPassword: true, unlocked: true },
});
initializeEncryption(encRoot, 'enc-pass');

const ownerUser: UnifiedUser = { userId: ownerAccount.id, username: ownerAccount.username, role: 'owner', isAuthenticated: true };
const standardUser: UnifiedUser = { userId: standardAccount.id, username: standardAccount.username, role: 'standard', isAuthenticated: true };
const guestUser: UnifiedUser = { userId: guestAccount.id, username: guestAccount.username, role: 'guest', isAuthenticated: true };
const unauthUser: UnifiedUser = { userId: 'anonymous', username: 'anonymous', role: 'guest', isAuthenticated: false };
const encOwnerUser: UnifiedUser = { userId: encAccount.id, username: encAccount.username, role: 'owner', isAuthenticated: true };

const sampleValidGraph = () => ({
  version: '1.0',
  format: 'svelte-flow',
  name: 'Dual Mode Fixture',
  description: 'Fixture description',
  cognitiveMode: 'dual',
  last_modified: '1999-01-01T00:00:00.000Z',
  scheduler: {
    version: 1,
    activation: 'demand',
    skippedState: 'explicit',
    sideEffectOrder: 'serial-topological',
    maxLoopIterations: 5,
  },
  nodes: [
    {
      id: 'group-frame-1',
      type: 'noteNode',
      position: { x: 10, y: 20 },
      width: 400,
      height: 300,
      zIndex: -1,
      data: { label: 'Pipeline Group', nodeType: 'graph_note', properties: { title: 'Pipeline Group', frame: true } },
    },
    {
      id: 'input-1',
      type: 'inputNode',
      position: { x: 40, y: 60 },
      parentId: 'group-frame-1',
      extent: 'parent',
      expandParent: true,
      zIndex: 2,
      data: { label: 'User Input', nodeType: 'user_input', properties: {} },
    },
    {
      id: 'out-1',
      type: 'outputNode',
      position: { x: 220, y: 60 },
      parentId: 'group-frame-1',
      extent: 'parent',
      expandParent: true,
      zIndex: 2,
      data: { label: 'Stream Writer', nodeType: 'stream_writer', properties: {} },
    },
  ],
  edges: [
    { id: 'e-1', source: 'input-1', target: 'out-1', sourceHandle: 'message', targetHandle: 'response', data: {} },
  ],
});

after(() => {
  lockProfile(encRoot);
  closeSessionDatabase();
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.METAHUMAN_ROOT;
  else process.env.METAHUMAN_ROOT = previousRoot;
});

test('router enforces owner guard on cognitive graphs, auth on GET cognitive-mode, retires dead routes, and blocks guest response-pipeline queue submissions', async () => {
  const baseHeaders = { host: '127.0.0.1:4321', origin: 'http://127.0.0.1:4321' };

  // Owner RBAC on /api/cognitive-graphs and /api/cognitive-graph
  for (const [method, routePath] of [
    ['GET', '/api/cognitive-graphs'],
    ['GET', '/api/cognitive-graph?name=dual-mode'],
    ['POST', '/api/cognitive-graph'],
  ] as const) {
    assert.equal((await routeRequest({ method, path: routePath, headers: baseHeaders, user: unauthUser })).status, 401);
    assert.equal((await routeRequest({ method, path: routePath, headers: baseHeaders, user: standardUser })).status, 403);
    assert.equal((await routeRequest({ method, path: routePath, headers: baseHeaders, user: guestUser })).status, 403);
  }

  // GET /api/cognitive-mode requires authentication at the router boundary
  assert.equal((await routeRequest({ method: 'GET', path: '/api/cognitive-mode', headers: baseHeaders, user: unauthUser })).status, 401);

  // Retired routes return 404
  for (const [method, routePath] of [
    ['DELETE', '/api/cognitive-graph?name=dual-mode'],
    ['POST', '/api/cancel-chat'],
    ['DELETE', '/api/persona_chat'],
    ['POST', '/api/response-pipeline'],
  ] as const) {
    assert.equal((await routeRequest({ method, path: routePath, headers: baseHeaders, user: ownerUser })).status, 404);
  }

  // Unified queue rejects guest submission for kind: 'response-pipeline' with 403
  const guestPipelineQueue = await handleEnqueueTask({
    method: 'POST',
    path: '/api/unified-queue',
    user: guestUser,
    body: {
      type: 'user_message',
      input: {
        kind: 'response-pipeline',
        responsePipeline: {
          message: 'Attempt',
          cardType: 'curiosity_response',
          cardData: { questionId: 'q-1' },
          sessionId: 'sess-guest',
        },
      },
    },
  });
  assert.equal(guestPipelineQueue.status, 403);
});

test('cognitive-graph handlers enforce 401/403/423, preserve group frames, fix backup prefix collision, resolve scopes consistently, clear cache, and audit saves', async () => {
  // Auth / RBAC / 423 checks
  assert.equal((await handleGetCognitiveGraph({ method: 'GET', path: '/api/cognitive-graph', query: { name: 'dual-mode' }, user: unauthUser })).status, 401);
  assert.equal((await handleGetCognitiveGraph({ method: 'GET', path: '/api/cognitive-graph', query: { name: 'dual-mode' }, user: standardUser })).status, 403);
  assert.equal((await handleListCognitiveGraphs({ method: 'GET', path: '/api/cognitive-graphs', user: standardUser })).status, 403);

  lockProfile(encRoot);
  try {
    assert.equal((await handleGetCognitiveGraph({ method: 'GET', path: '/api/cognitive-graph', query: { name: 'dual-mode' }, user: encOwnerUser })).status, 423);
    assert.equal((await handleCreateCognitiveGraph({ method: 'POST', path: '/api/cognitive-graph', body: { name: 'dual-mode', graph: sampleValidGraph() }, user: encOwnerUser })).status, 423);
    assert.equal((await handleListCognitiveGraphs({ method: 'GET', path: '/api/cognitive-graphs', user: encOwnerUser })).status, 423);
  } finally {
    assert.equal(unlockProfile(encRoot, 'enc-pass'), true);
  }

  // Symlink traversal containment on GET, POST, and list
  const outsideSecret = path.join(root, 'outside-secret.json');
  fs.writeFileSync(outsideSecret, JSON.stringify({ secret: true }), 'utf8');
  const symlinkGraph = path.join(root, 'etc', 'cognitive-graphs', 'symlink-escape.json');
  fs.symlinkSync(outsideSecret, symlinkGraph);

  assert.equal((await handleGetCognitiveGraph({ method: 'GET', path: '/api/cognitive-graph', query: { name: 'symlink-escape' }, user: ownerUser })).status, 403);
  assert.equal((await handleCreateCognitiveGraph({ method: 'POST', path: '/api/cognitive-graph', body: { name: 'symlink-escape', graph: sampleValidGraph() }, user: ownerUser })).status, 403);
  const listedWithSymlink = await handleListCognitiveGraphs({ method: 'GET', path: '/api/cognitive-graphs', user: ownerUser });
  assert.equal(listedWithSymlink.status, 200);
  assert.equal(listedWithSymlink.data.graphs.some((g: any) => g.name === 'symlink-escape'), false);
  fs.unlinkSync(symlinkGraph);

  // Backup prefix collision: unrelated dual-mode-v2 and dual-mode_v2 backups must NOT suppress dual-mode backup
  const backupsDir = path.join(root, 'etc', 'cognitive-graphs', 'backups');
  fs.writeFileSync(path.join(backupsDir, 'dual-mode-v2_2026-09-02T19-46-37-269Z.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(backupsDir, 'dual-mode_v2_2026-09-02T19-46-37-269Z.json'), '{}', 'utf8');

  // Prime runtime graph cache BEFORE saving
  const beforeLoaded = await loadGraphForMode('dual');
  assert.ok(beforeLoaded.graph);

  // Save builtin dual-mode with group-frame properties and spoofed last_modified
  setAuditEnabled(true);
  try {
    const saveBuiltin = await handleCreateCognitiveGraph({
      method: 'POST',
      path: '/api/cognitive-graph',
      user: ownerUser,
      body: { name: 'dual-mode', scope: 'builtin', graph: sampleValidGraph() },
    });
    assert.equal(saveBuiltin.status, 200);
    assert.equal(saveBuiltin.data.scope, 'builtin');
    assert.ok(saveBuiltin.data.backupCreated, 'prefix-colliding backups must not block creating backup for dual-mode');
    assert.match(saveBuiltin.data.backupCreated, /^dual-mode_\d{4}-\d{2}-\d{2}T.+\.json$/);

    const builtinFile = path.join(root, 'etc', 'cognitive-graphs', 'dual-mode.json');
    const backupFile = path.join(backupsDir, saveBuiltin.data.backupCreated);
    assert.equal(fs.statSync(builtinFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(backupFile).mode & 0o777, 0o600);

    // Server-side last_modified ignores spoofed 1999 timestamp
    const savedOnDisk = JSON.parse(fs.readFileSync(builtinFile, 'utf8'));
    assert.notEqual(savedOnDisk.last_modified, '1999-01-01T00:00:00.000Z');
    assert.equal(savedOnDisk.last_modified, saveBuiltin.data.updatedAt);

    // Group frames (parentId, extent, expandParent, zIndex) preserved on round-trip
    const reloaded = await handleGetCognitiveGraph({
      method: 'GET',
      path: '/api/cognitive-graph',
      query: { name: 'dual-mode', scope: 'builtin' },
      user: ownerUser,
    });
    assert.equal(reloaded.status, 200);
    const groupNode = reloaded.data.graph.nodes.find((n: any) => n.id === 'group-frame-1');
    const childNode = reloaded.data.graph.nodes.find((n: any) => n.id === 'input-1');
    assert.equal(groupNode.zIndex, -1);
    assert.equal(childNode.parentId, 'group-frame-1');
    assert.equal(childNode.extent, 'parent');
    assert.equal(childNode.expandParent, true);
    assert.equal(childNode.zIndex, 2);

    // clearGraphCache() refreshed runtime graph immediately
    const afterLoaded = await loadGraphForMode('dual');
    assert.equal(afterLoaded.graph.name, 'Dual Mode Fixture');

    // Audit event recorded with authenticated owner actor
    const today = new Date().toISOString().slice(0, 10);
    const saveAudit = queryAuditLog({
      date: today,
      match: entry => entry.event === 'cognitive_graph_saved' && entry.actor === ownerUser.username,
    }).entries;
    assert.ok(saveAudit.length >= 1);

    // Scope split-brain fix: create custom dual-mode override; unscoped GET and POST both target custom without touching builtin
    const customGraph = { ...sampleValidGraph(), name: 'Custom Override V1' };
    const saveCustom = await handleCreateCognitiveGraph({
      method: 'POST',
      path: '/api/cognitive-graph',
      user: ownerUser,
      body: { name: 'dual-mode', scope: 'custom', graph: customGraph },
    });
    assert.equal(saveCustom.status, 200);
    assert.equal(saveCustom.data.scope, 'custom');

    const unscopedGet = await handleGetCognitiveGraph({
      method: 'GET',
      path: '/api/cognitive-graph',
      query: { name: 'dual-mode' },
      user: ownerUser,
    });
    assert.equal(unscopedGet.status, 200);
    assert.equal(unscopedGet.data.scope, 'custom');
    assert.equal(unscopedGet.data.graph.name, 'Custom Override V1');

    const unscopedPost = await handleCreateCognitiveGraph({
      method: 'POST',
      path: '/api/cognitive-graph',
      user: ownerUser,
      body: { name: 'dual-mode', graph: { ...sampleValidGraph(), name: 'Custom Override V2' } },
    });
    assert.equal(unscopedPost.status, 200);
    assert.equal(unscopedPost.data.scope, 'custom', 'unscoped POST must update custom override rather than silently overwriting builtin');

    const builtinStillUntouched = await handleGetCognitiveGraph({
      method: 'GET',
      path: '/api/cognitive-graph',
      query: { name: 'dual-mode', scope: 'builtin' },
      user: ownerUser,
    });
    assert.equal(builtinStillUntouched.data.graph.name, 'Dual Mode Fixture');

    // Invalid scope returns 400
    assert.equal((await handleGetCognitiveGraph({
      method: 'GET',
      path: '/api/cognitive-graph',
      query: { name: 'dual-mode', scope: 'invalid' },
      user: ownerUser,
    })).status, 400);
    assert.equal((await handleCreateCognitiveGraph({
      method: 'POST',
      path: '/api/cognitive-graph',
      body: { name: 'dual-mode', scope: 'backup', graph: sampleValidGraph() },
      user: ownerUser,
    })).status, 400);
  } finally {
    setAuditEnabled(false);
  }
});

test('node-schemas and chat-settings fail closed on missing/anonymous usernames, set 0o600, and retire resetToDefaults', async () => {
  // node-schemas rejects missing req.user, unauthenticated, empty, and anonymous username
  assert.equal((await handleGetNodeSchemas({ method: 'GET', path: '/api/node-schemas' } as UnifiedRequest)).status, 401);
  assert.equal((await handleGetNodeSchemas({ method: 'GET', path: '/api/node-schemas', user: unauthUser })).status, 401);
  assert.equal((await handleGetNodeSchemas({ method: 'GET', path: '/api/node-schemas', user: { ...ownerUser, username: '' } })).status, 401);
  assert.equal((await handleGetNodeSchemas({ method: 'GET', path: '/api/node-schemas', user: { ...ownerUser, username: 'anonymous' } })).status, 401);
  assert.equal((await handleGetNodeSchemas({ method: 'GET', path: '/api/node-schemas', user: standardUser })).status, 200);

  // chat-settings rejects anonymous and empty username with 401
  for (const badUser of [
    { ...ownerUser, username: '' },
    { ...ownerUser, username: 'anonymous' },
  ]) {
    assert.equal((await handleGetChatSettings({ method: 'GET', path: '/api/chat-settings', user: badUser })).status, 401);
    assert.equal((await handleUpdateChatSettings({ method: 'PUT', path: '/api/chat-settings', body: { updates: { conversationBufferLimit: 40 } }, user: badUser })).status, 401);
    assert.equal((await handleApplyChatPreset({ method: 'POST', path: '/api/chat-settings', body: { preset: 'focused' }, user: badUser })).status, 401);
  }

  // chat-settings writes with 0o600 mode and retired resetToDefaults is absent
  assert.equal('resetToDefaults' in chatSettingsModule, false);
  const putRes = await handleUpdateChatSettings({
    method: 'PUT',
    path: '/api/chat-settings',
    body: { updates: { conversationBufferLimit: 40 } },
    user: ownerUser,
  });
  assert.equal(putRes.status, 200);
  const settingsPath = path.join(root, 'profiles', ownerAccount.username, 'etc', 'chat-settings.json');
  assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
});

test('execute-graph-stream and chat queue/runner validate 401/403/423/400 before TTS/SSE and abort cleanly on mid-stream revocation or lock', async () => {
  const validSession = createSession(encAccount.id, 'owner');
  const revokedSession = createSession(encAccount.id, 'owner');
  deleteSession(revokedSession.id);

  // Pre-stream 401 on revoked session (must NOT mutate TTS generation or open stream)
  const ttsBefore = getTTSQueueState(encAccount.username).generation;
  const revokedExec = await handleExecuteGraphStream({
    method: 'POST',
    path: '/api/execute-graph-stream',
    sessionId: revokedSession.id,
    user: encOwnerUser,
    body: { graph: sampleValidGraph(), sessionId: 's-1', userMessage: 'Hello' },
  });
  assert.equal(revokedExec.status, 401);
  assert.equal(revokedExec.stream, undefined);
  assert.equal(getTTSQueueState(encAccount.username).generation, ttsBefore, 'denied execute-graph-stream must not bump TTS turn');

  // Pre-enqueue 400 on blank user_message submissions (both chat and card reply) BEFORE TTS bump
  for (const blankInput of [
    { kind: 'persona-chat', personaChat: { message: '   ', mode: 'conversation', sessionId: 's-blank' } },
    { kind: 'response-pipeline', responsePipeline: { message: '\n\t ', cardType: 'curiosity_response', cardData: { questionId: 'q-1' }, sessionId: 's-blank' } },
  ]) {
    const blankRes = await handleEnqueueTask({
      method: 'POST',
      path: '/api/unified-queue',
      user: encOwnerUser,
      body: { type: 'user_message', input: blankInput },
    });
    assert.equal(blankRes.status, 400);
    assert.equal(blankRes.data?.error, 'Message is required');
    assert.equal(getTTSQueueState(encAccount.username).generation, ttsBefore, 'blank user_message must not bump TTS turn');
  }

  // Pre-stream 400 on invalid graph structure BEFORE opening SSE or bumping TTS
  const badGraphRes = await handleExecuteGraphStream({
    method: 'POST',
    path: '/api/execute-graph-stream',
    sessionId: validSession.id,
    user: encOwnerUser,
    body: { graph: { nodes: 'not-an-array' }, sessionId: 's-1', userMessage: 'Hello' },
  });
  assert.equal(badGraphRes.status, 400);
  assert.equal(badGraphRes.stream, undefined);
  assert.equal(getTTSQueueState(encAccount.username).generation, ttsBefore);

  // Pre-stream 423 on locked AES-256 profile BEFORE opening SSE or bumping TTS
  lockProfile(encRoot);
  try {
    const lockedExec = await handleExecuteGraphStream({
      method: 'POST',
      path: '/api/execute-graph-stream',
      sessionId: validSession.id,
      user: encOwnerUser,
      body: { graph: sampleValidGraph(), sessionId: 's-1', userMessage: 'Hello' },
    });
    assert.equal(lockedExec.status, 423);
    assert.equal(lockedExec.stream, undefined);

    const lockedQueuePipeline = await handleEnqueueTask({
      method: 'POST',
      path: '/api/unified-queue',
      user: encOwnerUser,
      body: {
        type: 'user_message',
        input: {
          kind: 'response-pipeline',
          responsePipeline: { message: 'Hello', cardType: 'curiosity_response', cardData: { questionId: 'q-1' }, sessionId: 's-1' },
        },
      },
    });
    assert.equal(lockedQueuePipeline.status, 423);

    await assert.rejects(
      () => executeChatTurn('response-pipeline', {
        id: 'locked-card-task',
        type: 'user_message',
        handler: 'chat.response-pipeline',
        state: 'leased',
        priority: 'critical',
        source: 'user',
        username: encAccount.username,
        resource: 'local-llm',
        createdAt: new Date().toISOString(),
        attempt: 1,
        maxAttempts: 1,
        input: {
          kind: 'response-pipeline',
          responsePipeline: { message: 'Hello', cardType: 'curiosity_response', cardData: { questionId: 'q-1' }, sessionId: 's-1' },
        },
      }, {
        signal: new AbortController().signal,
        emit: () => {},
        enqueue: () => { throw new Error('unused'); },
      }),
      (err: any) => err?.status === 423 && /locked|unlock/i.test(err?.message || ''),
    );
  } finally {
    assert.equal(unlockProfile(encRoot, 'enc-pass'), true);
  }
  assert.equal(getTTSQueueState(encAccount.username).generation, ttsBefore);

  // Mid-stream session revocation closes execute-graph-stream cleanly with Cache-Control: no-store
  saveCognitiveMode('agent', encAccount.username, encAccount.username);
  const liveSession = createSession(encAccount.id, 'owner');
  const streamRes = await handleExecuteGraphStream({
    method: 'POST',
    path: '/api/execute-graph-stream',
    sessionId: liveSession.id,
    user: encOwnerUser,
    metadata: { streamHeartbeatMs: 15 },
    body: { graph: { nodes: [], edges: [] }, sessionId: 's-live' },
  });
  assert.equal(streamRes.status, 200);
  assert.equal(streamRes.headers?.['Cache-Control'], 'no-store');
  deleteSession(liveSession.id);
  const frames: string[] = [];
  for await (const chunk of streamRes.stream!) {
    frames.push(chunk);
  }
  assert.ok(
    frames.some(frame => frame.includes('event: graph_error') && frame.includes('Session expired or revoked')),
    `Expected revocation error frame, got: ${JSON.stringify(frames)}`,
  );
});
