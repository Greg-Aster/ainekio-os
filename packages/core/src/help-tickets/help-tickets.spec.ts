import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { UnifiedUser } from '../api/types.js';

const previousRoot = process.env.METAHUMAN_ROOT;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-help-tickets-spec-'));
process.env.METAHUMAN_ROOT = root;

fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
fs.mkdirSync(path.join(root, 'logs', 'audit'), { recursive: true });

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);
const { registerProfileStorageConfigGetter } = await import('../storage/path-builder.js');
const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../auth/users.js');
registerProfileStorageConfigGetter(getProfileStorageConfig);
const { initializeEncryption, lockProfile, unlockProfile } = await import('../security/encryption.js');
const {
  createHelpTicket,
  getTicket,
  listTickets,
  recordSystemError,
  resolveTicket,
  startTicketReview,
  updateTicket,
  wontFixTicket,
} = await import('./index.js');
const { handleSubmitFeedback } = await import('../api/handlers/feedback.js');
const { getDesireFolderPath } = await import('../agency/storage.js');

const ownerAccount = createUser('ht-owner', 'owner-pass', 'owner');
const guestAccount = createUser('guest', '', 'guest');
const encAccount = createUser('ht-enc-user', 'enc-pass', 'standard');
const encRoot = path.join(root, 'profiles', encAccount.username);
fs.mkdirSync(encRoot, { recursive: true });
updateProfileStorage(encAccount.id, {
  path: encRoot,
  type: 'encrypted',
  encryption: { type: 'aes256', useLoginPassword: true, unlocked: true },
});
initializeEncryption(encRoot, 'enc-pass');

const ownerUser: UnifiedUser = { userId: ownerAccount.id, username: ownerAccount.username, role: 'owner', isAuthenticated: true };
const guestUser: UnifiedUser = { userId: guestAccount.id, username: guestAccount.username, role: 'guest', isAuthenticated: true };
const encUser: UnifiedUser = { userId: encAccount.id, username: encAccount.username, role: 'standard', isAuthenticated: true };

after(() => {
  lockProfile(encRoot);
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.METAHUMAN_ROOT;
  else process.env.METAHUMAN_ROOT = previousRoot;
});

test('help-tickets routes AES-256 profiles through storageClient with 0o600 and fails closed when locked', () => {
  const ticket = createHelpTicket(encAccount.username, 'Encrypted negative feedback', 'conversation', 'msg-42');
  const plainPath = path.join(encRoot, 'state', 'help-tickets', `${ticket.id}.json`);
  const encPath = `${plainPath}.enc`;

  assert.equal(fs.existsSync(plainPath), false, 'AES-256 profile must not write plaintext help ticket');
  assert.equal(fs.existsSync(encPath), true, 'AES-256 profile must write .enc help ticket');
  assert.equal(fs.statSync(encPath).mode & 0o777, 0o600);

  assert.equal(getTicket(encAccount.username, ticket.id)?.feedbackComment, 'Encrypted negative feedback');
  assert.equal(listTickets(encAccount.username).length, 1);

  const updated = updateTicket(encAccount.username, ticket.id, { priority: 'high' });
  assert.equal(updated?.priority, 'high');
  assert.equal(fs.existsSync(plainPath), false);

  const errTicket = recordSystemError(encAccount.username, {
    source: 'chat',
    eventId: 'enc-err-1',
    message: 'Encrypted failure',
    occurredAt: new Date().toISOString(),
  });
  assert.equal(fs.existsSync(path.join(encRoot, 'state', 'help-tickets', `${errTicket.id}.json`)), false);
  assert.equal(fs.existsSync(path.join(encRoot, 'state', 'help-tickets', `${errTicket.id}.json.enc`)), true);

  // Lock profile -> direct reads/writes fail closed and listTickets purges cache instead of leaking decrypted data
  lockProfile(encRoot);
  try {
    assert.throws(() => getTicket(encAccount.username, ticket.id), /locked/i);
    assert.throws(() => updateTicket(encAccount.username, ticket.id, { status: 'resolved' }), /locked/i);
    assert.throws(() => createHelpTicket(encAccount.username, 'Blocked', 'task'), /locked/i);
    assert.deepEqual(listTickets(encAccount.username), []);
  } finally {
    assert.equal(unlockProfile(encRoot, 'enc-pass'), true);
  }

  assert.equal(getTicket(encAccount.username, ticket.id)?.priority, 'high');
  assert.equal(listTickets(encAccount.username).length, 2);
});

test('help-tickets and agency storage enforce strict identifier validation against path traversal', () => {
  const invalidIds = ['', '../escape', '../../etc/passwd', 'nested/id', 'id with space', 'a'.repeat(129)];

  for (const badId of invalidIds) {
    assert.throws(() => getTicket(ownerAccount.username, badId), /Invalid ticket ID/);
    assert.throws(() => updateTicket(ownerAccount.username, badId, { status: 'resolved' }), /Invalid ticket ID/);
    assert.throws(() => startTicketReview(ownerAccount.username, badId), /Invalid ticket ID/);
    assert.throws(() => resolveTicket(ownerAccount.username, badId, { resolvedAt: new Date().toISOString(), resolvedBy: 'manual', summary: 'ok' }), /Invalid ticket ID/);
    assert.throws(() => wontFixTicket(ownerAccount.username, badId, 'nope'), /Invalid ticket ID/);

    assert.throws(() => getDesireFolderPath(badId), /Invalid desire ID/);
  }

  assert.equal(getDesireFolderPath('desire_valid-123'), 'folders/desire_valid-123');
});

test('feedback API enforces 401, guest 403, string type validation, explicit username capture, and locked AES-256 423', async () => {
  // Unauthenticated / anonymous / empty username -> 401
  assert.equal((await handleSubmitFeedback({
    path: '/api/feedback',
    method: 'POST',
    body: { rating: -1, targetType: 'conversation', comment: 'bad' },
    user: { userId: 'anon', username: 'anonymous', role: 'guest', isAuthenticated: false },
  })).status, 401);
  assert.equal((await handleSubmitFeedback({
    path: '/api/feedback',
    method: 'POST',
    body: { rating: -1, targetType: 'conversation', comment: 'bad' },
    user: { userId: 'anon', username: 'anonymous', role: 'standard', isAuthenticated: true },
  })).status, 401);

  // Guest -> 403
  assert.equal((await handleSubmitFeedback({
    path: '/api/feedback',
    method: 'POST',
    body: { rating: -1, targetType: 'conversation', comment: 'guest try' },
    user: guestUser,
  })).status, 403);

  // Non-string comment / targetId -> 400
  assert.equal((await handleSubmitFeedback({
    path: '/api/feedback',
    method: 'POST',
    body: { rating: -1, targetType: 'conversation', comment: { injected: true } },
    user: ownerUser,
  })).status, 400);
  assert.equal((await handleSubmitFeedback({
    path: '/api/feedback',
    method: 'POST',
    body: { rating: -1, targetType: 'conversation', targetId: 12345 },
    user: ownerUser,
  })).status, 400);

  // Works for AES-256 user WITHOUT ambient withUserContext (explicit username passed to captureEvent)
  const okRes = await handleSubmitFeedback({
    path: '/api/feedback',
    method: 'POST',
    body: { rating: -1, targetType: 'memory', targetId: 'mem-1', comment: 'Needs fix' },
    user: encUser,
  });
  assert.equal(okRes.status, 200);
  assert.ok(okRes.data?.ticketId);
  assert.equal(
    fs.existsSync(path.join(encRoot, 'state', 'help-tickets', `${okRes.data.ticketId}.json.enc`)),
    true,
  );
  assert.equal(
    fs.existsSync(path.join(encRoot, 'state', 'help-tickets', `${okRes.data.ticketId}.json`)),
    false,
  );

  // Locked AES-256 profile -> 423
  lockProfile(encRoot);
  try {
    const lockedRes = await handleSubmitFeedback({
      path: '/api/feedback',
      method: 'POST',
      body: { rating: -1, targetType: 'conversation', comment: 'Should lock-fail' },
      user: encUser,
    });
    assert.equal(lockedRes.status, 423);
  } finally {
    assert.equal(unlockProfile(encRoot, 'enc-pass'), true);
  }
});
