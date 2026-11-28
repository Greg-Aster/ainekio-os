import assert from 'node:assert/strict';
import test from 'node:test';
import { routeRequest } from '../router.js';
import {
  buildLiveArchitectureSnapshot,
  isSafeInspectableRepoPath,
} from './architecture-live.js';

const ownerUser = {
  userId: 'arch-owner',
  username: 'arch-owner',
  role: 'owner' as const,
  isAuthenticated: true,
};

const guestUser = {
  userId: 'arch-guest',
  username: 'arch-guest',
  role: 'guest' as const,
  isAuthenticated: true,
};

test('isSafeInspectableRepoPath blocks secrets, profiles, logs, and traversal', () => {
  assert.equal(isSafeInspectableRepoPath('packages/core/src/index.ts'), true);
  assert.equal(isSafeInspectableRepoPath('profiles/README.md'), true);
  assert.equal(isSafeInspectableRepoPath('profiles/alice/persona/core.json'), false);
  assert.equal(isSafeInspectableRepoPath('../etc/passwd'), false);
  assert.equal(isSafeInspectableRepoPath('.env.local'), false);
  assert.equal(isSafeInspectableRepoPath('credentials.txt'), false);
  assert.equal(isSafeInspectableRepoPath('logs/audit/today.log'), false);
  assert.equal(isSafeInspectableRepoPath('AGENTS.md'), false);
});

test('/api/architecture/live requires owner role and returns live introspected facts', async () => {
  const unauth = await routeRequest({
    method: 'GET',
    path: '/api/architecture/live',
    user: { userId: '', username: '', role: 'guest', isAuthenticated: false },
  });
  assert.equal(unauth.status, 401);

  const guest = await routeRequest({
    method: 'GET',
    path: '/api/architecture/live',
    user: guestUser,
  });
  assert.equal(guest.status, 403);

  const allowed = await routeRequest({
    method: 'GET',
    path: '/api/architecture/live',
    user: ownerUser,
  });
  assert.equal(allowed.status, 200);
  const snapshot = allowed.data as ReturnType<typeof buildLiveArchitectureSnapshot>;
  assert.ok(snapshot.liveByNode.CORE);
  assert.ok(snapshot.liveByNode.TASKS);
  assert.ok(snapshot.liveByNode.WORKFLOWS);
  assert.ok(snapshot.liveByNode.TRIGGERS);
  assert.equal(typeof snapshot.gate.healthy, 'boolean');
});

test('/api/architecture/diff rejects unsafe paths and invalid commits', async () => {
  for (const badPath of ['../secret.txt', 'profiles/user/memory.json', '.env', 'logs/run/app.log']) {
    const res = await routeRequest({
      method: 'GET',
      path: '/api/architecture/diff',
      query: { repo: 'metahuman', path: badPath, commit: 'working' },
      user: ownerUser,
    });
    assert.equal(res.status, 400, `expected 400 for ${badPath}`);
  }

  const badCommit = await routeRequest({
    method: 'GET',
    path: '/api/architecture/diff',
    query: { repo: 'metahuman', path: 'package.json', commit: 'not-a-valid-sha!' },
    user: ownerUser,
  });
  assert.equal(badCommit.status, 400);
});
