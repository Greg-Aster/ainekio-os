import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setAuditEnabled } from '../system/audit.js';
import { withUserContext } from '../storage/context.js';
import { initializeEncryption, lockProfile, unlockProfile } from '../security/encryption.js';
import { eventBus } from '../infrastructure/event-bus/client.js';
import { registerProfileStorageConfigGetter, systemPaths } from '../storage/path-builder.js';
import { storageClient } from '../storage/storage-client.js';
import { getProfileStorageConfig } from '../auth/users.js';
import {
  addQuestion,
  applyAnswerToSession,
  applyQuestionToSession,
  applySessionLifecycleTimestamps,
  archiveSession,
  discardSession,
  getPersonaSessionStoragePaths,
  isCompletedPersonaSession,
  listSessions,
  loadSession,
  purgeAllSessions,
  readSessionSummary,
  recordAnswer,
  removeSessionRecord,
  resolvePersonaInterviewsPath,
  saveSession,
  startSession,
  updateAnswer,
  withPersonaSessionLock,
  writeSessionSummary,
  type Session,
  type SessionIndex,
} from './session-manager.js';

setAuditEnabled(false);
eventBus.disconnect();

interface ProfileFixture {
  root: string;
  runDir: string;
  username: string;
  userId: string;
}

function createProfileFixture(
  t: TestContext,
  options: {
    username?: string;
    encrypted?: boolean;
    fallbackReadonly?: boolean;
  } = {},
): ProfileFixture {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-session-spec-'));
  const root = path.join(base, 'profile');
  const runDir = path.join(base, 'run');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });

  const username = options.username ?? 'session-owner';
  const userId = `user-${username}`;
  const prevUsersDb = systemPaths.usersDb;
  const prevRun = systemPaths.run;
  const usersDb = path.join(base, 'users.json');

  const profileStorage = options.fallbackReadonly
    ? {
      path: path.join(base, 'missing-external-drive'),
      type: 'external',
      fallbackBehavior: 'readonly',
    }
    : options.encrypted
      ? {
        path: root,
        type: 'encrypted',
        encryption: { type: 'aes256' },
      }
      : {
        path: root,
        type: 'internal',
      };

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
    initializeEncryption(root, 'fixture-only-password');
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

const session = (status: Session['status']): Session => ({
  sessionId: 'session-test',
  userId: 'user-test',
  username: 'tester',
  status,
  createdAt: '2026-08-24T00:00:00.000Z',
  updatedAt: '2026-08-24T00:00:00.000Z',
  questions: [],
  answers: [],
  categoryCoverage: {
    values: 0,
    goals: 0,
    style: 0,
    biography: 0,
    current_focus: 0,
  },
});

test('uses one session file and artifact layout', () => {
  assert.deepEqual(getPersonaSessionStoragePaths('/profiles/tester/persona/therapy', 'session-test'), {
    session: '/profiles/tester/persona/therapy/session-test.json',
    artifacts: '/profiles/tester/persona/therapy/session-test',
  });
});

test('records timestamps for canonical terminal lifecycle states', () => {
  const completed = session('completed');
  applySessionLifecycleTimestamps(completed, '2026-08-24T01:00:00.000Z');
  assert.equal(completed.completedAt, '2026-08-24T01:00:00.000Z');

  const finalized = { ...completed, status: 'finalized' as const };
  applySessionLifecycleTimestamps(finalized, '2026-08-24T02:00:00.000Z');
  assert.equal(finalized.completedAt, '2026-08-24T01:00:00.000Z');
  assert.equal(finalized.finalizedAt, '2026-08-24T02:00:00.000Z');

  const applied = { ...finalized, status: 'applied' as const };
  applySessionLifecycleTimestamps(applied, '2026-08-24T03:00:00.000Z');
  assert.equal(applied.finalizedAt, '2026-08-24T02:00:00.000Z');
  assert.equal(applied.appliedAt, '2026-08-24T03:00:00.000Z');
});

test('counts completed lifecycle states consistently', () => {
  assert.equal(isCompletedPersonaSession('active'), false);
  assert.equal(isCompletedPersonaSession('completed'), true);
  assert.equal(isCompletedPersonaSession('finalized'), true);
  assert.equal(isCompletedPersonaSession('applied'), true);
  assert.equal(isCompletedPersonaSession('aborted'), false);
});

test('keeps question and answer retries idempotent without creating parallel turns', () => {
  const current = session('active');
  const firstQuestion = {
    id: 'q1',
    prompt: 'What principles guide your choices?',
    category: 'values' as const,
  };
  assert.equal(applyQuestionToSession(current, firstQuestion).created, true);
  assert.equal(applyQuestionToSession(current, firstQuestion).created, false);
  assert.throws(
    () => applyQuestionToSession(current, { ...firstQuestion, prompt: 'A conflicting retry' }),
    /conflicts/,
  );
  assert.deepEqual(
    applyQuestionToSession(current, { id: 'q2', prompt: 'What is next?', category: 'goals' }),
    { question: firstQuestion, created: false },
  );

  const limits = { minLength: 3, maxLength: 100 };
  const firstAnswer = applyAnswerToSession(
    current,
    'q1',
    '  Autonomy and care.  ',
    limits,
    '2026-09-04T00:00:00.000Z',
  );
  assert.equal(firstAnswer.created, true);
  assert.equal(firstAnswer.answer.content, 'Autonomy and care.');
  assert.equal(current.categoryCoverage.values, 50);
  assert.equal(applyAnswerToSession(
    current,
    'q1',
    'Autonomy and care.',
    limits,
    '2026-09-04T00:01:00.000Z',
  ).created, false);
  assert.throws(
    () => applyAnswerToSession(current, 'q1', 'A different answer.', limits, '2026-09-04T00:02:00.000Z'),
    /already been recorded/,
  );
  assert.equal(
    applyQuestionToSession(current, { id: 'q2', prompt: 'What is next?', category: 'goals' }).created,
    true,
  );
});

test('validates answer limits and permits an exact completed-session retry only', () => {
  const current = session('active');
  applyQuestionToSession(current, {
    id: 'q1',
    prompt: 'What principles guide your choices?',
    category: 'values',
  });
  const limits = { minLength: 3, maxLength: 10 };
  assert.throws(
    () => applyAnswerToSession(current, 'q1', 'x', limits, '2026-09-04T00:00:00.000Z'),
    /between 3 and 10/,
  );
  applyAnswerToSession(current, 'q1', 'Care', limits, '2026-09-04T00:00:00.000Z');
  current.status = 'completed';
  assert.equal(
    applyAnswerToSession(current, 'q1', 'Care', limits, '2026-09-04T00:01:00.000Z').created,
    false,
  );
  current.questions.push({ id: 'q2', prompt: 'What is next?', category: 'goals' });
  assert.throws(
    () => applyAnswerToSession(current, 'q2', 'Later', limits, '2026-09-04T00:02:00.000Z'),
    /not active/,
  );
});

test('rejects unsafe session identifiers before resolving storage paths', async () => {
  await assert.rejects(loadSession('tester', '../other-profile'), /Invalid persona interview session ID/);
  for (const invalid of [
    '../escape',
    'session-ok/../../etc',
    'session-ok\\evil',
    'session-ok\0null',
    'index',
    'session-',
    '',
  ]) {
    assert.throws(
      () => getPersonaSessionStoragePaths('/profiles/tester/persona/therapy', invalid),
      /Invalid persona interview session ID/,
    );
  }
});

test('blocks guest users and removes activeProfile ownership fallback across session operations', async t => {
  const { username, userId } = createProfileFixture(t, { username: 'alice-owner' });
  const ownerCtx = { userId, username, role: 'owner' };

  const created = await withUserContext(ownerCtx, () => startSession(userId, username));
  await withUserContext(ownerCtx, () => writeSessionSummary(username, created.sessionId, {
    extracted: { confidence: { overall: 80, categories: {} } },
    diff: { changes: [], summary: { additions: 1 } },
    diffText: 'Summary',
  }));

  const guestWithActiveProfile = {
    userId: 'guest-id',
    username: 'guest',
    role: 'guest',
    activeProfile: username,
  };

  await withUserContext(guestWithActiveProfile, async () => {
    await assert.rejects(startSession('guest-id', username), /Guest users cannot access/);
    await assert.rejects(loadSession(username, created.sessionId), /Guest users cannot access/);
    await assert.rejects(listSessions(username), /Guest users cannot access/);
    await assert.rejects(saveSession(username, created), /Guest users cannot access/);
    await assert.rejects(discardSession(username, created.sessionId), /Guest users cannot access/);
    await assert.rejects(
      addQuestion(username, created.sessionId, { id: 'q1', prompt: 'Hi?', category: 'values' }),
      /Guest users cannot access/,
    );
    await assert.rejects(readSessionSummary(username, created.sessionId), /Guest users cannot access/);
    await assert.rejects(writeSessionSummary(username, created.sessionId, {}), /Guest users cannot access/);
    await assert.rejects(removeSessionRecord(username, created.sessionId, true), /Guest users cannot access/);
    await assert.rejects(purgeAllSessions(username), /Guest users cannot access/);
    await assert.rejects(withPersonaSessionLock(username, async () => 'nope'), /Guest users cannot access/);
    assert.throws(() => resolvePersonaInterviewsPath(username), /Guest users cannot access/);
  });

  // Even a non-guest viewing another profile via activeProfile cannot pass ownership checks.
  await withUserContext({
    userId,
    username: 'bob-viewer',
    role: 'standard',
    activeProfile: username,
  }, async () => {
    await assert.rejects(startSession(userId, username), /User context mismatch/);
    await assert.rejects(saveSession(username, created), /User context mismatch/);
    await assert.rejects(purgeAllSessions(username), /User context mismatch/);
  });

  // Explicit 'guest' username is blocked even outside a user context.
  await assert.rejects(loadSession('guest', created.sessionId), /Guest users cannot access/);
  await assert.rejects(purgeAllSessions('guest'), /Guest users cannot access/);
});

test('encrypts summaries and archives on AES-256 profiles and fails closed when locked or in fallback', async t => {
  const { root, username, userId } = createProfileFixture(t, { username: 'aes-owner', encrypted: true });
  const ownerCtx = { userId, username, role: 'owner' };

  const created = await withUserContext(ownerCtx, async () => {
    const s = await startSession(userId, username);
    await writeSessionSummary(username, s.sessionId, {
      sessionId: s.sessionId,
      extracted: { background: 'SECRET_PRIVATE_BACKGROUND', confidence: { overall: 90, categories: {} } },
      diff: { changes: [], summary: { additions: 1 } },
      diffText: 'SECRET_DIFF_TEXT',
    });
    return s;
  });

  const therapyDir = path.join(root, 'persona', 'therapy');
  const summaryEncPath = path.join(therapyDir, created.sessionId, 'summary.json.enc');
  const summaryPlainPath = path.join(therapyDir, created.sessionId, 'summary.json');
  assert.equal(fs.existsSync(summaryEncPath), true, 'summary must be stored encrypted');
  assert.equal(fs.existsSync(summaryPlainPath), false, 'summary must not leave plaintext shadow');
  assert.doesNotMatch(fs.readFileSync(summaryEncPath, 'utf8'), /SECRET_PRIVATE_BACKGROUND|SECRET_DIFF_TEXT/);

  const loadedSummary = await withUserContext(ownerCtx, () => readSessionSummary(username, created.sessionId));
  assert.equal(loadedSummary?.diffText, 'SECRET_DIFF_TEXT');

  // Lock the profile: every read, write, path resolution, removal, and purge must fail closed.
  lockProfile(root);
  await withUserContext(ownerCtx, async () => {
    assert.throws(() => resolvePersonaInterviewsPath(username), /unavailable|locked/i);
    await assert.rejects(startSession(userId, username), /unavailable|locked/i);
    await assert.rejects(saveSession(username, created), /unavailable|locked/i);
    await assert.rejects(loadSession(username, created.sessionId), /locked/i);
    await assert.rejects(readSessionSummary(username, created.sessionId), /locked/i);
    await assert.rejects(writeSessionSummary(username, created.sessionId, {}), /unavailable|locked/i);
    await assert.rejects(removeSessionRecord(username, created.sessionId, true), /unavailable|locked/i);
    await assert.rejects(purgeAllSessions(username), /unavailable|locked/i);
  });

  // Unlock and verify archiveSession encrypts archived session AND artifacts via storageClient.
  assert.equal(unlockProfile(root, 'fixture-only-password'), true);
  await withUserContext(ownerCtx, () => archiveSession(username, created.sessionId));

  assert.equal(fs.existsSync(path.join(therapyDir, `${created.sessionId}.json.enc`)), false);
  assert.equal(fs.existsSync(path.join(therapyDir, created.sessionId)), false);
  const archivedSessionEnc = path.join(therapyDir, '_archive', created.sessionId, 'session.json.enc');
  const archivedArtifactEnc = path.join(therapyDir, '_archive', created.sessionId, 'artifacts', 'summary.json.enc');
  assert.equal(fs.existsSync(archivedSessionEnc), true);
  assert.equal(fs.existsSync(archivedArtifactEnc), true);
  assert.equal(fs.existsSync(path.join(therapyDir, '_archive', created.sessionId, 'artifacts', 'summary.json')), false);
  assert.doesNotMatch(fs.readFileSync(archivedArtifactEnc, 'utf8'), /SECRET_PRIVATE_BACKGROUND/);

  const decryptedArtifact = await storageClient.read({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: `therapy/_archive/${created.sessionId}/artifacts/summary.json`,
    encoding: 'utf8',
  });
  assert.equal(decryptedArtifact.success, true);
  assert.equal(JSON.parse(String(decryptedArtifact.data)).diffText, 'SECRET_DIFF_TEXT');

  // Read-only fallback profiles must fail closed on all writes and path resolution.
  const fallback = createProfileFixture(t, { username: 'fallback-owner', fallbackReadonly: true });
  await withUserContext({ userId: fallback.userId, username: fallback.username, role: 'owner' }, async () => {
    assert.throws(() => resolvePersonaInterviewsPath(fallback.username), /unavailable|fallback/i);
    await assert.rejects(startSession(fallback.userId, fallback.username), /unavailable|fallback/i);
    await assert.rejects(writeSessionSummary(fallback.username, 'session-1', {}), /unavailable|fallback/i);
    await assert.rejects(purgeAllSessions(fallback.username), /unavailable|fallback/i);
  });
});

test('removeSessionRecord leaves artifacts intact if record deletion fails and refuses symlinks', async t => {
  const { root, username, userId } = createProfileFixture(t, { username: 'ordering-owner' });
  const ownerCtx = { userId, username, role: 'owner' };

  const created = await withUserContext(ownerCtx, async () => {
    const s = await startSession(userId, username);
    await writeSessionSummary(username, s.sessionId, {
      extracted: { confidence: { overall: 50, categories: {} } },
      diff: { changes: [], summary: {} },
      diffText: 'Keep me on failure',
    });
    return s;
  });

  const therapyDir = path.join(root, 'persona', 'therapy');
  const summaryPath = path.join(therapyDir, created.sessionId, 'summary.json');
  assert.equal(fs.existsSync(summaryPath), true);

  // If storageClient.delete fails while removing the session record, artifacts must NOT be deleted first.
  const origDelete = storageClient.delete;
  t.mock.method(storageClient, 'delete', async () => ({ success: false, error: 'simulated delete failure' }));
  await assert.rejects(
    removeSessionRecord(username, created.sessionId, false),
    /simulated delete failure/,
  );
  assert.equal(fs.existsSync(summaryPath), true, 'artifacts must remain intact if record removal fails');
  storageClient.delete = origDelete;

  // Symlink planted inside artifacts directory must abort BEFORE deleting session record or target.
  const outsideTarget = path.join(root, 'outside-secret.txt');
  fs.writeFileSync(outsideTarget, 'do-not-touch');
  fs.symlinkSync(outsideTarget, path.join(therapyDir, created.sessionId, 'evil-link.json'));

  await assert.rejects(
    removeSessionRecord(username, created.sessionId, false),
    /symbolic link/i,
  );
  assert.equal(fs.existsSync(outsideTarget), true);
  assert.equal(fs.existsSync(path.join(therapyDir, `${created.sessionId}.json`)), true);
});

test('purgeAllSessions removes sessions, index, artifact dirs, and archive, excludes index.json from count, and rejects symlinks', async t => {
  const { root, username, userId } = createProfileFixture(t, { username: 'purge-aes', encrypted: true });
  const ownerCtx = { userId, username, role: 'owner' };

  const [s1, s2, s3] = await withUserContext(ownerCtx, async () => {
    const first = await startSession(userId, username);
    await writeSessionSummary(username, first.sessionId, {
      extracted: { confidence: { overall: 70, categories: {} } },
      diff: { changes: [], summary: {} },
      diffText: 'First summary',
    });
    const second = await startSession(userId, username);
    const third = await startSession(userId, username);
    await archiveSession(username, third.sessionId);
    return [first, second, third];
  });

  const therapyDir = path.join(root, 'persona', 'therapy');
  assert.equal(fs.existsSync(path.join(therapyDir, `${s1.sessionId}.json.enc`)), true);
  assert.equal(fs.existsSync(path.join(therapyDir, s1.sessionId, 'summary.json.enc')), true);
  assert.equal(fs.existsSync(path.join(therapyDir, `${s2.sessionId}.json.enc`)), true);
  assert.equal(fs.existsSync(path.join(therapyDir, 'index.json.enc')), true);
  assert.equal(fs.existsSync(path.join(therapyDir, '_archive', s3.sessionId, 'session.json.enc')), true);

  // Plant a symlink inside s1 artifacts first: purgeAllSessions must refuse before deleting anything.
  const outsideFile = path.join(root, 'precious.txt');
  fs.writeFileSync(outsideFile, 'keep');
  const symlinkPath = path.join(therapyDir, s1.sessionId, 'escape-link');
  fs.symlinkSync(outsideFile, symlinkPath);

  await withUserContext(ownerCtx, async () => {
    await assert.rejects(purgeAllSessions(username), /symbolic link/i);
  });
  assert.equal(fs.existsSync(outsideFile), true);
  assert.equal(fs.existsSync(path.join(therapyDir, `${s1.sessionId}.json.enc`)), true);
  assert.equal(fs.existsSync(path.join(therapyDir, `${s2.sessionId}.json.enc`)), true);
  fs.unlinkSync(symlinkPath);

  // Now purge cleanly: must count exactly 2 active sessions (NOT index.json!).
  const deletedCount = await withUserContext(ownerCtx, () => purgeAllSessions(username));
  assert.equal(deletedCount, 2);
  assert.deepEqual(fs.readdirSync(therapyDir), []);
  assert.deepEqual(await withUserContext(ownerCtx, () => listSessions(username)), []);

  // Second purge on empty therapy dir returns 0.
  assert.equal(await withUserContext(ownerCtx, () => purgeAllSessions(username)), 0);
});

test('withPersonaSessionLock serializes concurrent mutations, supports re-entrancy, and releases on error', async t => {
  const { username, userId } = createProfileFixture(t, { username: 'lock-owner' });
  const ownerCtx = { userId, username, role: 'owner' };

  // 1. Concurrent startSession calls must not lose entries in index.json.
  const started = await withUserContext(ownerCtx, () => Promise.all([
    startSession(userId, username),
    startSession(userId, username),
    startSession(userId, username),
    startSession(userId, username),
  ]));
  const listed = await withUserContext(ownerCtx, () => listSessions(username));
  assert.equal(listed.length, 4);
  for (const s of started) {
    assert.ok(listed.some(item => item.sessionId === s.sessionId));
  }

  // 2. Overlapping critical sections strictly serialize and never interleave.
  const events: string[] = [];
  await Promise.all([
    withPersonaSessionLock(username, async () => {
      events.push('start-1');
      await new Promise(resolve => setTimeout(resolve, 40));
      events.push('end-1');
    }),
    withPersonaSessionLock(username, async () => {
      events.push('start-2');
      await new Promise(resolve => setTimeout(resolve, 10));
      events.push('end-2');
    }),
  ]);
  assert.ok(
    (events[0] === 'start-1' && events[1] === 'end-1' && events[2] === 'start-2' && events[3] === 'end-2')
    || (events[0] === 'start-2' && events[1] === 'end-2' && events[2] === 'start-1' && events[3] === 'end-1'),
    `Expected serialized lock order, got ${JSON.stringify(events)}`,
  );

  // 3. Re-entrancy within the same async chain must not deadlock.
  await withUserContext(ownerCtx, () => withPersonaSessionLock(username, async () => {
    const q = await addQuestion(username, started[0].sessionId, {
      id: 'q1',
      prompt: 'What matters most to you?',
      category: 'values',
    });
    await recordAnswer(username, started[0].sessionId, q.id, 'Autonomy and honesty', { minLength: 3, maxLength: 200 });
    await updateAnswer(username, started[0].sessionId, q.id, 'Autonomy, honesty, and craft', { minLength: 3, maxLength: 200 });
  }));

  // 4. Errors release the lock cleanly so subsequent callers acquire it immediately.
  await assert.rejects(
    withPersonaSessionLock(username, async () => {
      throw new Error('boom inside lock');
    }),
    /boom inside lock/,
  );
  const afterError = await withPersonaSessionLock(username, async () => 'acquired');
  assert.equal(afterError, 'acquired');
});

test('updateSessionIndex keeps latestSessionId pointing to newest createdAt when editing or aborting an older session', async t => {
  const { username, userId } = createProfileFixture(t, { username: 'sort-owner' });
  const ownerCtx = { userId, username, role: 'owner' };

  const older: Session = {
    ...session('active'),
    sessionId: 'session-older',
    userId,
    username,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
  };
  const newer: Session = {
    ...session('active'),
    sessionId: 'session-newer',
    userId,
    username,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
  };

  await withUserContext(ownerCtx, async () => {
    await saveSession(username, older);
    await saveSession(username, newer);
    // Edit/abort the older session: must NOT hijack latestSessionId.
    await discardSession(username, older.sessionId);
  });

  const indexRead = await storageClient.read({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'therapy/index.json',
    encoding: 'utf8',
  });
  assert.equal(indexRead.success, true);
  const index = JSON.parse(String(indexRead.data)) as SessionIndex;
  assert.equal(index.latestSessionId, 'session-newer');
  assert.equal(index.sessions[0]?.sessionId, 'session-newer');
  assert.equal(index.sessions[1]?.sessionId, 'session-older');
  assert.equal(index.sessions[1]?.status, 'aborted');
});
