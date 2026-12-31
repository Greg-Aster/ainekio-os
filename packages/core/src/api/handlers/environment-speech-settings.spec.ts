import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { UnifiedRequest } from '../types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-speech-output-'));
process.env.METAHUMAN_ROOT = root;
process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'speech-fixture-token';
globalThis.fetch = async () => { throw new Error('Speech preference tests prohibit network'); };
const { ROOT, getProfilePaths } = await import('../../storage/path-builder.js');
assert.equal(ROOT, root);
const { setAuditEnabled } = await import('../../system/audit.js');
setAuditEnabled(false);
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { createUser } = await import('../../auth/users.js');
const { beginAuthenticatedRuntime, createSession, selectAuthenticatedSession } = await import('../../auth/sessions.js');
const { handleEnvironmentBridgeBehaviorSettings } = await import('./environment-bridge.js');
const { handleSaveVoiceSettings } = await import('./voice-settings.js');
const { getSpeechOutputSettings } = await import('../../tts/robot-speech.js');
const owner = createUser('speech-owner', 'fixture-password', 'owner');
beginAuthenticatedRuntime();
const session = createSession(owner.id, 'owner');
const request = (body = {}, token = 'speech-fixture-token'): UnifiedRequest => ({
  path: '/api/environment-bridge/behavior-settings', method: 'POST', body,
  headers: { authorization: `Bearer ${token}` },
  user: { userId: '', username: '', role: 'guest', isAuthenticated: false },
});

test('Voice Settings persists each main UI speech state without changing voice preferences', async () => {
  selectAuthenticatedSession(session.id);
  const voiceRequest = (body: object): UnifiedRequest => ({ ...request(body),
    user: { userId: owner.id, username: owner.username, role: 'owner', isAuthenticated: true } });
  assert.equal((await handleSaveVoiceSettings(voiceRequest({ outputTarget: 'local' }))).status, 200);
  const filename = getProfilePaths(owner.username).voiceConfig;
  const original = JSON.parse(fs.readFileSync(filename, 'utf8'));
  original.tts.provider = 'kokoro';
  original.tts.kokoro.voice = 'af_heart';
  original.tts.robotVolumePercent = 23;
  fs.writeFileSync(filename, JSON.stringify(original));
  for (const [body, target, disabled] of [
    [{ outputTarget: 'robot', speechDisabled: false }, 'robot', false],
    [{ speechDisabled: true }, 'robot', true],
    [{ outputTarget: 'local', speechDisabled: false }, 'local', false],
  ] as const) {
    assert.equal((await handleSaveVoiceSettings(voiceRequest(body))).status, 200);
    assert.equal(getSpeechOutputSettings(owner.username).outputTarget, target);
    assert.equal(getSpeechOutputSettings(owner.username).speechDisabled, disabled);
    const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
    assert.equal(saved.tts.kokoro.voice, 'af_heart');
    assert.equal(saved.tts.robotVolumePercent, 23);
    assert.equal('wakeWord' in (saved.stt ?? {}), false);
    assert.equal('autoStart' in (saved.stt ?? {}), false);
    assert.equal('model' in (saved.stt?.whisper ?? {}), false);
    assert.equal('device' in (saved.stt?.whisper ?? {}), false);
    assert.equal('computeType' in (saved.stt?.whisper ?? {}), false);
    assert.deepEqual(saved.stt?.whisper?.server, { useServer: true, autoStart: true });
  }
  const bridgeModule = await import('./environment-bridge.js');
  assert.equal('handleEnvironmentBridgeDiagnostics' in bridgeModule, false);
  assert.equal('handleEnvironmentBridgeControl' in bridgeModule, false);
});

test('robot control persists, cancels its existing execution, and preserves unknown commands and unrelated work', async () => {
  selectAuthenticatedSession(session.id);
  assert.equal((await handleEnvironmentBridgeBehaviorSettings(request({}, 'wrong'))).status, 401);
  assert.equal((await handleEnvironmentBridgeBehaviorSettings(request({ enabled: 'yes' }))).status, 400);
  const { openExecutionStore } = await import('../../durable-execution/storage.js');
  const { getQueueSystem } = await import('../../queue/queue-system.js');
  const { getQueueManager } = await import('../../queue/unified-queue-manager.js');
  const { readEnvironmentBridgeState } = await import('../../environment-interface/store.js');
  const store = openExecutionStore(owner.username);
  try {
    const definition = { graphId: 'control-fixture', graphHash: 'fixture', runtimeVersion: 'fixture', checkpointSchemaVersion: 1, nodeVersions: {} };
    for (let index = 0; index < 20; index++) {
      const historical = store.create(owner.username, definition);
      store.db.prepare("UPDATE executions SET status='completed', definition='not JSON' WHERE execution_id=?").run(historical.executionId);
    }
    const active = store.enter(owner.username, definition, 'robot', { graph: { cognitiveMode: 'environment' } });
    const autonomous = store.enter(owner.username, definition, 'autonomy-exec', { context: { origin: 'autonomy' } });
    const unrelated = store.enter(owner.username, definition, 'other', { graph: { cognitiveMode: 'dual' } });
    const manager = getQueueManager();
    const command = manager.enqueue({ type: 'environment_command', handler: 'environment.command', username: owner.username,
      input: { id: 'unknown-command', type: 'requestMotion', description: 'walk forward', sessionId: 'fixture-robot' } });
    const queuedAutonomy = manager.enqueue({ type: 'generic', handler: 'workflow.robot-autonomy-controller',
      source: 'autonomy', username: owner.username, input: { agentId: 'robot-autonomy-controller' } });
    assert.ok(manager.claim(command.id));
    manager.wait(command.id, 'outcome_unknown: terminal receipt absent');
    let response = await handleEnvironmentBridgeBehaviorSettings(request({ enabled: false }));
    assert.equal(response.status, 200);
    assert.equal(response.data.enabled, false);
    assert.equal(readEnvironmentBridgeState().enabled, false);
    assert.equal(store.get(active.executionId).status, 'cancelled');
    assert.equal(store.get(autonomous.executionId).status, 'cancelled');
    assert.equal(store.get(unrelated.executionId).status, 'running');
    assert.equal(manager.getTask(queuedAutonomy.id)!.state, 'cancelled');
    assert.ok(manager.getTask(command.id)!.cancellationRequestedAt);
    assert.equal(manager.getTask(command.id)!.state, 'waiting');
    assert.ok(response.data.unresolvedActions.some((action: any) => action.id === command.id));
    response = await handleEnvironmentBridgeBehaviorSettings(request({ enabled: true }));
    assert.equal(response.status, 200);
    assert.equal((await handleEnvironmentBridgeBehaviorSettings(request())).data.enabled, true);
    assert.equal(store.get(active.executionId).status, 'cancelled');
    assert.throws(() => store.deliverEvent(active.executionId, { eventId: 'late', kind: 'user_steering', payload: {} }), /finished before input admission/);
    const resumes = store.dispatches(active.executionId).filter(effect => effect.kind === 'graph_resume').length;
    store.deliverEvent(active.executionId, { eventId: 'late-receipt', kind: 'work_result', payload: { status: 'completed' } });
    assert.equal(store.dispatches(active.executionId).filter(effect => effect.kind === 'graph_resume').length, resumes);
    assert.equal(manager.getTask(command.id)!.state, 'waiting');
  } finally { store.close(); await getQueueSystem().dispose(); }
});

test.after(() => { eventBus.disconnect(); fs.rmSync(root, { recursive: true, force: true }); });
