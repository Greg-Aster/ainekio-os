import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CanonicalBufferMode } from './conversation-buffer.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-buffer-spec-'));
assert.equal(fs.realpathSync(isolatedRoot), isolatedRoot);
process.env.METAHUMAN_ROOT = isolatedRoot;
globalThis.fetch = async () => { throw new Error('Network access is forbidden in buffer contract tests'); };
const { ROOT, registerProfileStorageConfigGetter, systemPaths } = await import('../storage/path-builder.js');
assert.equal(ROOT, isolatedRoot);
assert.ok(systemPaths.logs.startsWith(isolatedRoot + path.sep));
const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);
const {
  clearBufferForUser,
  getBufferNotificationPath,
  getBufferPathForUser,
  loadBufferForUser,
  writeBufferEntry,
  retireBufferAdmissions,
} = await import('./conversation-buffer.js');
const { loadChatSettingsForUser } = await import('../settings/chat-settings.js');
const { submitRobotBridgeRecord } = await import('./buffer-admission.js');

const username = 'buffer-spec-user';
const root = path.join(isolatedRoot, 'profiles', username);
fs.mkdirSync(path.join(isolatedRoot, 'etc', 'cognitive-graphs'), { recursive: true });
fs.copyFileSync(path.join(repo, 'etc', 'chat-settings.json'), path.join(isolatedRoot, 'etc', 'chat-settings.json'));
registerProfileStorageConfigGetter(candidate => candidate === username
  ? { path: root, type: 'internal' }
  : undefined);

try {
  const globalConfig = JSON.parse(fs.readFileSync(path.join(systemPaths.root, 'etc/chat-settings.json'), 'utf8'));
  const legacyConfig = JSON.parse(JSON.stringify(globalConfig));
  delete legacyConfig.settings.conversationBufferLimit;
  delete legacyConfig.settings.innerBufferLimit;
  delete legacyConfig.settings.systemBufferLimit;
  delete legacyConfig.settings.robotBufferLimit;
  legacyConfig.settings.maxHistoryMessages = { value: 6 };
  legacyConfig.settings.innerDialogHistoryLimit = { value: 21 };
  legacyConfig.settings.innerDialogHistoryDays = { value: 7 };
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
  fs.writeFileSync(path.join(root, 'etc/chat-settings.json'), JSON.stringify(legacyConfig, null, 2));
  const migratedSettings = loadChatSettingsForUser(username);
  assert.equal(migratedSettings.conversationBufferLimit, 6);
  assert.equal(migratedSettings.innerBufferLimit, 21);
  assert.equal(migratedSettings.systemBufferLimit, 6);
  assert.equal(migratedSettings.robotBufferLimit, 100);

  globalConfig.settings.conversationBufferLimit.value = 5;
  globalConfig.settings.innerBufferLimit.value = 20;
  globalConfig.settings.systemBufferLimit.value = 20;
  globalConfig.settings.robotBufferLimit.value = 20;
  fs.writeFileSync(path.join(root, 'etc/chat-settings.json'), JSON.stringify(globalConfig, null, 2));

  const counts: Record<CanonicalBufferMode, number> = {
    conversation: 7,
    terminal: 7,
    inner: 22,
    system: 22,
    robot: 22,
  };
  const roles = {
    conversation: 'assistant',
    terminal: 'assistant',
    inner: 'thought',
    system: 'system',
    robot: 'robot',
  } as const;

  for (const mode of Object.keys(counts) as CanonicalBufferMode[]) {
    for (let index = 0; index < counts[mode]; index++) {
      assert.equal(await writeBufferEntry(username, mode, {
        role: roles[mode],
        content: `${mode}-${index}`,
      }), true);
    }
    const expected = mode === 'conversation' || mode === 'terminal' ? 5 : 20;
    const buffer = loadBufferForUser(username, mode);
    assert.equal(buffer.messages.length, expected, `${mode} uses its independent retention limit`);
    assert.equal(buffer.messages.at(-1)?.content, `${mode}-${counts[mode] - 1}`);
    assert.equal(fs.existsSync(getBufferNotificationPath(username, mode)), true, `${mode} emits a notification`);
  }

  assert.equal(await writeBufferEntry(username, 'conversation', { role: 'user', content: 'first counted message' }), true);
  assert.equal(await writeBufferEntry(username, 'conversation', { role: 'user', content: 'second counted message' }), true);
  assert.equal(loadBufferForUser(username, 'conversation').userMessageCount, 2);
  assert.equal(await clearBufferForUser(username, 'conversation'), true);
  const clearedConversation = loadBufferForUser(username, 'conversation');
  assert.deepEqual(clearedConversation.messages, []);
  assert.equal(clearedConversation.userMessageCount, 2, 'clearing retained messages must preserve the admission counter');
  assert.equal(await writeBufferEntry(username, 'conversation', { role: 'user', content: 'message after clear' }), true);
  assert.equal(loadBufferForUser(username, 'conversation').userMessageCount, 3);

  const corruptedPath = getBufferPathForUser(username, 'system');
  fs.writeFileSync(corruptedPath, '{invalid json');
  const loadedCorrupt = loadBufferForUser(username, 'system');
  assert.deepEqual(loadedCorrupt.messages, []);
  assert.equal(
    fs.readFileSync(corruptedPath, 'utf8'),
    '{invalid json',
    'Read-only loadBufferForUser must not mutate disk on corrupt JSON',
  );
  assert.equal(
    fs.readdirSync(path.dirname(corruptedPath)).some(name => name.startsWith('conversation-buffer-system.json.corrupted-')),
    false,
    'Read-only loadBufferForUser must not create unlocked recovery backups',
  );
  assert.equal(await writeBufferEntry(username, 'system', { role: 'system', content: 'recovered entry' }), true);
  assert.equal(
    fs.readdirSync(path.dirname(corruptedPath)).some(name => name.startsWith('conversation-buffer-system.json.corrupted-')),
    true,
    'Locked write path backs up corrupt buffer before resetting and appending',
  );
  assert.deepEqual(loadBufferForUser(username, 'system').messages.map(m => m.content), ['recovered entry']);

  assert.equal(await clearBufferForUser(username, 'robot'), true);
  assert.deepEqual(loadBufferForUser(username, 'robot').messages, []);

  const completedRecord = {
    direction: 'inbound',
    status: 'completed',
    message: 'done',
    targetSessionId: 'robot-1',
    actionId: 'action-1',
    feedback: {
      id: 'feedback-1',
      timestamp: new Date().toISOString(),
      type: 'completed',
      message: 'done',
      actionId: 'action-1',
    },
  };
  assert.equal(await submitRobotBridgeRecord(username, completedRecord), true);
  assert.equal(await submitRobotBridgeRecord(username, completedRecord), true);
  const robotMessages = loadBufferForUser(username, 'robot').messages;
  assert.equal(robotMessages.length, 1, 'replayed bridge feedback must remain idempotent');
  assert.equal(robotMessages[0]?.content, 'Robot action completed: done');
  assert.equal(robotMessages[0]?.meta?.direction, 'inbound');
  assert.equal(await submitRobotBridgeRecord(username, {
    ...completedRecord, action: { type: 'stop' },
  }), true, 'Adding the action detail to a replay must not prevent acknowledgement of the same receipt');
  assert.deepEqual(loadBufferForUser(username, 'robot').messages, robotMessages,
    'A receipt replay preserves the original entry instead of rewriting or duplicating it');
  await submitRobotBridgeRecord(username, {
    ...completedRecord, feedback: { ...completedRecord.feedback, id: 'feedback-2' },
  });
  assert.equal(loadBufferForUser(username, 'robot').messages.length, 2,
    'Different receipt identities remain separate even when their rendered text is identical');

  const replayed = { role: 'assistant' as const, content: 'One committed reply.',
    meta: { idempotencyKey: 'buffer-replay', executionId: 'buffer-execution' } };
  await writeBufferEntry(username, 'conversation', replayed);
  const conversationPath = getBufferPathForUser(username, 'conversation');
  const legacyBuffer = JSON.parse(fs.readFileSync(conversationPath, 'utf8'));
  legacyBuffer.executionAdmissions['buffer-replay'] = { executionId: 'buffer-execution',
    contentHash: 'obsolete-rendered-text-hash' };
  fs.writeFileSync(conversationPath, JSON.stringify(legacyBuffer));
  assert.deepEqual(loadBufferForUser(username, 'conversation').executionAdmissions?.['buffer-replay'].executionIds,
    ['buffer-execution'], 'Existing persisted singular receipts migrate at the buffer owner');
  assert.deepEqual(loadBufferForUser(username, 'conversation').executionAdmissions?.['buffer-replay'],
    { executionIds: ['buffer-execution'] }, 'Old text hashes are no longer part of admission state');
  for (let index = 0; index < 8; index++) await writeBufferEntry(username, 'conversation', { role: 'assistant', content: `later-${index}` });
  const beforeReplay = loadBufferForUser(username, 'conversation').messages;
  assert.equal(beforeReplay.some(message => message.content === replayed.content), false);
  await writeBufferEntry(username, 'conversation', replayed);
  assert.deepEqual(loadBufferForUser(username, 'conversation').messages, beforeReplay,
    'An evicted entry is not republished by a recovered committed delivery');
  const referencedAgain = { ...replayed, meta: { ...replayed.meta, executionId: 'another-execution' } };
  await writeBufferEntry(username, 'conversation', referencedAgain);
  await retireBufferAdmissions(username, 'buffer-execution');
  assert.deepEqual(loadBufferForUser(username, 'conversation').executionAdmissions?.['buffer-replay'].executionIds,
    ['another-execution'], 'Retiring one execution cannot erase another execution\'s admission receipt');
  await writeBufferEntry(username, 'conversation', { ...referencedAgain, content: 'Updated display wording.' });
  assert.deepEqual(loadBufferForUser(username, 'conversation').messages, beforeReplay,
    'Changed display wording cannot republish an evicted admission');
  await clearBufferForUser(username, 'conversation');
  await writeBufferEntry(username, 'conversation', referencedAgain);
  assert.deepEqual(loadBufferForUser(username, 'conversation').messages, [], 'Clearing the feed does not replay an old execution');
  await retireBufferAdmissions(username, 'another-execution');
  assert.deepEqual(loadBufferForUser(username, 'conversation').executionAdmissions, {});

  // Monotonic bufferSeq survives pruning and clearBufferForUser
  const seqBeforeClear = loadBufferForUser(username, 'conversation').nextMessageSeq ?? 0;
  assert.ok(seqBeforeClear > 0, 'nextMessageSeq tracks appended sequence numbers');
  await writeBufferEntry(username, 'conversation', { role: 'user', content: 'seq-after-clear-1' });
  await writeBufferEntry(username, 'conversation', { role: 'assistant', content: 'seq-after-clear-2' });
  const seqCheckBuffer = loadBufferForUser(username, 'conversation');
  assert.equal(seqCheckBuffer.messages[0]?.meta?.bufferSeq, seqBeforeClear);
  assert.equal(seqCheckBuffer.messages[1]?.meta?.bufferSeq, seqBeforeClear + 1);
  assert.equal(seqCheckBuffer.nextMessageSeq, seqBeforeClear + 2);

  // Inner buffer strictly caps raw 'reasoning' (<think>) entries at <= 25% of retained messages (max 16) so thoughts/dreams/reflections survive
  globalConfig.settings.innerBufferLimit.value = 80;
  fs.writeFileSync(path.join(root, 'etc/chat-settings.json'), JSON.stringify(globalConfig, null, 2));
  await clearBufferForUser(username, 'inner');
  for (let i = 0; i < 30; i += 1) {
    const role = i % 3 === 0 ? 'reflection' : i % 3 === 1 ? 'dream' : 'thought';
    await writeBufferEntry(username, 'inner', { role, content: `meaningful-${i}` });
  }
  for (let i = 0; i < 60; i += 1) {
    await writeBufferEntry(username, 'inner', { role: 'reasoning', content: `raw-think-${i}` });
  }
  const innerAfterBurst = loadBufferForUser(username, 'inner');
  const retainedReasoning = innerAfterBurst.messages.filter(m => m.role === 'reasoning');
  const retainedMeaningful = innerAfterBurst.messages.filter(m => m.role !== 'reasoning');
  assert.equal(retainedReasoning.length, 10, 'inner buffer bounds raw reasoning entries to <= 25% of retained messages (10 of 40)');
  assert.equal(retainedReasoning[0]?.content, 'raw-think-50');
  assert.equal(retainedReasoning.at(-1)?.content, 'raw-think-59');
  assert.equal(retainedMeaningful.length, 30, '60 raw reasoning traces must never crowd out 30 reflections/dreams/thoughts');
  console.log('conversation-buffer.spec.ts: all assertions passed');
} finally {
  eventBus.disconnect();
  fs.rmSync(isolatedRoot, { recursive: true, force: true });
}
