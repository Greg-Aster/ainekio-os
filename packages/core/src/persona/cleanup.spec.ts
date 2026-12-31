import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setAuditEnabled } from '../system/audit.js';
import { withUserContext } from '../storage/context.js';
import { initializeEncryption, lockProfile } from '../security/encryption.js';
import { eventBus } from '../infrastructure/event-bus/client.js';
import { registerProfileStorageConfigGetter, systemPaths } from '../storage/path-builder.js';
import { storageClient } from '../storage/storage-client.js';
import { getProfileStorageConfig } from '../auth/users.js';
import { cleanupSessions } from './cleanup.js';
import {
  saveSession,
  writeSessionSummary,
  type Session,
  type SessionIndex,
} from './session-manager.js';

setAuditEnabled(false);
eventBus.disconnect();

function createCleanupFixture(
  t: TestContext,
  options: { username?: string; encrypted?: boolean; fallbackReadonly?: boolean } = {},
) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-cleanup-spec-'));
  const root = path.join(base, 'profile');
  const runDir = path.join(base, 'run');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });

  const username = options.username ?? 'cleanup-owner';
  const userId = `user-${username}`;
  const prevUsersDb = systemPaths.usersDb;
  const prevRun = systemPaths.run;
  const usersDb = path.join(base, 'users.json');

  const profileStorage = options.fallbackReadonly
    ? { path: path.join(base, 'missing-drive'), type: 'external', fallbackBehavior: 'readonly' }
    : options.encrypted
      ? { path: root, type: 'encrypted', encryption: { type: 'aes256' } }
      : { path: root, type: 'internal' };

  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: userId,
      username,
      role: 'owner',
      metadata: { profileStorage },
    }],
  }));
  systemPaths.usersDb = usersDb;
  systemPaths.run = runDir;
  registerProfileStorageConfigGetter(getProfileStorageConfig);

  if (options.encrypted) {
    initializeEncryption(root, 'cleanup-fixture-password');
  }

  t.after(() => {
    eventBus.disconnect();
    if (options.encrypted) lockProfile(root);
    systemPaths.usersDb = prevUsersDb;
    systemPaths.run = prevRun;
    fs.rmSync(base, { recursive: true, force: true });
  });

  return { root, runDir, username, userId };
}

function makeSession(
  username: string,
  userId: string,
  sessionId: string,
  status: Session['status'],
  daysAgo: number,
): Session {
  const createdAt = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
  return {
    sessionId,
    userId,
    username,
    status,
    createdAt,
    updatedAt: createdAt,
    questions: [],
    answers: [],
    categoryCoverage: { values: 0, goals: 0, style: 0, biography: 0, current_focus: 0 },
  };
}

test('normalizes options per-field so partial options default to archiving and preserve active sessions', async t => {
  const { root, username, userId } = createCleanupFixture(t, { username: 'partial-opts' });

  const oldAborted = makeSession(username, userId, 'session-old-aborted', 'aborted', 15);
  const oldActive = makeSession(username, userId, 'session-old-active', 'active', 20);
  const recentCompleted = makeSession(username, userId, 'session-recent', 'completed', 2);

  await saveSession(username, oldAborted);
  await writeSessionSummary(username, oldAborted.sessionId, {
    extracted: { confidence: { overall: 40, categories: {} } },
    diff: { changes: [], summary: {} },
    diffText: 'Old summary',
  });
  await saveSession(username, oldActive);
  await saveSession(username, recentCompleted);

  // Passing ONLY { maxAgeInDays: 7 } must archive (NOT permanently delete) and keep active sessions!
  const dry = await cleanupSessions(username, { maxAgeInDays: 7, dryRun: true });
  assert.equal(dry.archived, 1);
  assert.equal(dry.cleaned, 0);
  assert.equal(fs.existsSync(path.join(root, 'persona', 'therapy', `${oldAborted.sessionId}.json`)), true);

  const res = await cleanupSessions(username, { maxAgeInDays: 7 });
  assert.equal(res.archived, 1);
  assert.equal(res.cleaned, 0);
  assert.equal(res.errors, 0);

  const therapyDir = path.join(root, 'persona', 'therapy');
  assert.equal(fs.existsSync(path.join(therapyDir, `${oldAborted.sessionId}.json`)), false);
  assert.equal(fs.existsSync(path.join(therapyDir, oldAborted.sessionId)), false);
  assert.equal(fs.existsSync(path.join(therapyDir, '_archive', oldAborted.sessionId, 'session.json')), true);
  assert.equal(fs.existsSync(path.join(therapyDir, '_archive', oldAborted.sessionId, 'artifacts', 'summary.json')), true);
  // Active and recent sessions remain intact.
  assert.equal(fs.existsSync(path.join(therapyDir, `${oldActive.sessionId}.json`)), true);
  assert.equal(fs.existsSync(path.join(therapyDir, `${recentCompleted.sessionId}.json`)), true);

  // Explicit archiveBeforeDelete: false permanently deletes without creating an archive entry.
  const oldFinalized = makeSession(username, userId, 'session-perm-delete', 'finalized', 15);
  await saveSession(username, oldFinalized);
  await writeSessionSummary(username, oldFinalized.sessionId, {
    extracted: { confidence: { overall: 80, categories: {} } },
    diff: { changes: [], summary: {} },
    diffText: 'Delete permanently',
  });
  const deleted = await cleanupSessions(username, { maxAgeInDays: 7, archiveBeforeDelete: false });
  assert.equal(deleted.cleaned, 1);
  assert.equal(deleted.archived, 0);
  assert.equal(fs.existsSync(path.join(therapyDir, `${oldFinalized.sessionId}.json`)), false);
  assert.equal(fs.existsSync(path.join(therapyDir, oldFinalized.sessionId)), false);
  assert.equal(fs.existsSync(path.join(therapyDir, '_archive', oldFinalized.sessionId)), false);
});

test('rejects guests and fails closed on locked encrypted and read-only fallback profiles', async t => {
  const { root, username, userId } = createCleanupFixture(t, { username: 'locked-cleanup', encrypted: true });
  const oldSession = makeSession(username, userId, 'session-locked-old', 'aborted', 45);
  await saveSession(username, oldSession);

  await withUserContext(
    { userId: 'guest-id', username: 'guest', role: 'guest', activeProfile: username },
    async () => {
      await assert.rejects(cleanupSessions(username, { maxAgeInDays: 7 }), /Guest users cannot clean up/);
      await assert.rejects(cleanupSessions(username, { maxAgeInDays: 7, dryRun: true }), /Guest users cannot clean up/);
    },
  );
  await assert.rejects(cleanupSessions('guest', { maxAgeInDays: 7 }), /Guest users cannot clean up/);

  await withUserContext(
    { userId: 'other-id', username: 'other-user', role: 'standard', activeProfile: username },
    async () => {
      await assert.rejects(cleanupSessions(username, { maxAgeInDays: 7 }), /User context mismatch/);
    },
  );

  lockProfile(root);
  await assert.rejects(cleanupSessions(username, { maxAgeInDays: 7 }), /unavailable|locked/i);

  const fallback = createCleanupFixture(t, { username: 'fallback-cleanup', fallbackReadonly: true });
  await assert.rejects(cleanupSessions(fallback.username, { maxAgeInDays: 7 }), /unavailable|fallback/i);
});

test('isolates malformed sessionIds, corrupt JSON, invalid createdAt, orphans, and symlinks without aborting valid cleanup on AES-256', async t => {
  const { root, username, userId } = createCleanupFixture(t, { username: 'resilient-aes', encrypted: true });

  const validOld = makeSession(username, userId, 'session-valid-old', 'aborted', 45);
  const badDate = makeSession(username, userId, 'session-bad-date', 'aborted', 45);
  const symlinkSession = makeSession(username, userId, 'session-symlink', 'aborted', 45);

  await saveSession(username, validOld);
  await writeSessionSummary(username, validOld.sessionId, {
    extracted: { background: 'ENCRYPTED_ARCHIVE_SECRET', confidence: { overall: 75, categories: {} } },
    diff: { changes: [], summary: {} },
    diffText: 'Encrypted archive summary',
  });
  await saveSession(username, badDate);
  await saveSession(username, symlinkSession);

  const therapyDir = path.join(root, 'persona', 'therapy');

  // Plant a corrupt non-JSON session file.
  await storageClient.write({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'therapy/session-corrupt.json',
    data: '{ not valid json',
    encoding: 'utf8',
  });

  // Plant a symlink for session-symlink's artifact directory pointing outside therapy/.
  const outsideTarget = path.join(root, 'outside-keep.txt');
  fs.writeFileSync(outsideTarget, 'protected');
  fs.symlinkSync(outsideTarget, path.join(therapyDir, symlinkSession.sessionId));

  // Inject malformed traversal ID, corrupt file, invalid createdAt, and orphaned missing file into index.json.
  const index: SessionIndex = {
    latestSessionId: validOld.sessionId,
    totalSessions: 6,
    completedCount: 0,
    sessions: [
      {
        sessionId: '../escape-attempt',
        status: 'aborted',
        createdAt: validOld.createdAt,
        updatedAt: validOld.updatedAt,
        questionCount: 0,
        answerCount: 0,
      },
      {
        sessionId: 'session-corrupt',
        status: 'aborted',
        createdAt: validOld.createdAt,
        updatedAt: validOld.updatedAt,
        questionCount: 0,
        answerCount: 0,
      },
      {
        sessionId: badDate.sessionId,
        status: 'aborted',
        createdAt: 'not-a-valid-date',
        updatedAt: badDate.updatedAt,
        questionCount: 0,
        answerCount: 0,
      },
      {
        sessionId: 'session-orphan-missing',
        status: 'aborted',
        createdAt: validOld.createdAt,
        updatedAt: validOld.updatedAt,
        questionCount: 0,
        answerCount: 0,
      },
      {
        sessionId: symlinkSession.sessionId,
        status: 'aborted',
        createdAt: symlinkSession.createdAt,
        updatedAt: symlinkSession.updatedAt,
        questionCount: 0,
        answerCount: 0,
      },
      {
        sessionId: validOld.sessionId,
        status: 'aborted',
        createdAt: validOld.createdAt,
        updatedAt: validOld.updatedAt,
        questionCount: 0,
        answerCount: 0,
      },
    ],
  };
  await storageClient.write({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'therapy/index.json',
    data: JSON.stringify(index, null, 2),
    encoding: 'utf8',
  });

  const result = await cleanupSessions(username, { maxAgeInDays: 30 });

  assert.equal(result.archived, 1, 'valid old session must still be archived despite earlier corrupt entries');
  assert.equal(result.errors, 5);
  assert.equal(result.sessions.every(entry => !Number.isNaN(entry.age)), true, 'ages must never be NaN');

  const byId = new Map(result.sessions.map(entry => [entry.sessionId, entry]));
  assert.equal(byId.get('../escape-attempt')?.action, 'error');
  assert.match(byId.get('../escape-attempt')?.reason ?? '', /Invalid persona interview session ID/);
  assert.equal(byId.get('session-corrupt')?.action, 'error');
  assert.match(byId.get('session-corrupt')?.reason ?? '', /not valid JSON/);
  assert.equal(byId.get(badDate.sessionId)?.action, 'error');
  assert.equal(byId.get(badDate.sessionId)?.age, 0);
  assert.match(byId.get(badDate.sessionId)?.reason ?? '', /Invalid session createdAt/);
  assert.equal(byId.get('session-orphan-missing')?.action, 'error');
  assert.match(byId.get('session-orphan-missing')?.reason ?? '', /Session file not found/);
  assert.equal(byId.get(symlinkSession.sessionId)?.action, 'error');
  assert.match(byId.get(symlinkSession.sessionId)?.reason ?? '', /symbolic link/i);
  assert.equal(byId.get(validOld.sessionId)?.action, 'archived');

  // Symlink target and symlinked session record must remain untouched.
  assert.equal(fs.existsSync(outsideTarget), true);
  assert.equal(fs.existsSync(path.join(therapyDir, `${symlinkSession.sessionId}.json.enc`)), true);

  // Valid old session & its summary artifact were archived encrypted on AES-256 with no plaintext shadows.
  const archivedSummaryEnc = path.join(therapyDir, '_archive', validOld.sessionId, 'artifacts', 'summary.json.enc');
  assert.equal(fs.existsSync(archivedSummaryEnc), true);
  assert.equal(fs.existsSync(path.join(therapyDir, '_archive', validOld.sessionId, 'artifacts', 'summary.json')), false);
  assert.doesNotMatch(fs.readFileSync(archivedSummaryEnc, 'utf8'), /ENCRYPTED_ARCHIVE_SECRET/);
});
