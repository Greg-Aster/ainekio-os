import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const previousRoot = process.env.METAHUMAN_ROOT;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-graph-traces-'));
process.env.METAHUMAN_ROOT = root;

const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../../system/audit.js');
setAuditEnabled(false);
const { registerProfileStorageConfigGetter } = await import('../../storage/path-builder.js');
const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../../auth/users.js');
registerProfileStorageConfigGetter(getProfileStorageConfig);
const { initializeEncryption, lockProfile } = await import('../../security/encryption.js');
const { handleGetGraphTraces } = await import('./graph-traces.js');

const ownerUser = createUser('fixture', 'owner-pass', 'owner');
const standardUser = createUser('trace-std', 'std-pass', 'standard');
const guestUser = createUser('guest', '', 'guest');
const encUser = createUser('trace-enc-owner', 'enc-pass', 'standard');
const encRoot = path.join(root, 'profiles', encUser.username);
fs.mkdirSync(encRoot, { recursive: true });
updateProfileStorage(encUser.id, {
  path: encRoot,
  type: 'encrypted',
  encryption: { type: 'aes256', useLoginPassword: true, unlocked: true },
});
initializeEncryption(encRoot, 'enc-pass');
lockProfile(encRoot);

after(() => {
  lockProfile(encRoot);
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.METAHUMAN_ROOT;
  else process.env.METAHUMAN_ROOT = previousRoot;
});

test('trace history distinguishes an absent file from an unreadable store and retains valid historical records', async () => {
  const request = {
    path: '/api/graph-traces',
    method: 'GET' as const,
    query: { limit: '12' },
    user: { username: ownerUser.username, userId: ownerUser.id, role: 'owner' as const, isAuthenticated: true },
  };
  const missing = await handleGetGraphTraces(request);
  assert.equal(missing.status, 200);
  assert.deepEqual(missing.data.traces, []);
  const file = path.join(root, 'logs', 'graph-traces.ndjson');
  fs.mkdirSync(file, { recursive: true });
  const unreadable = await handleGetGraphTraces(request);
  assert.equal(unreadable.status, 500, 'a real EISDIR read failure must not appear as empty successful history');
  assert.equal(unreadable.error, 'Failed to load graph traces');
  assert.ok(!String(unreadable.error).includes(root), '500 error must not leak filesystem path');
  fs.rmdirSync(file);
  const trace = { timestamp: '2026-11-05T00:00:00Z', graph: 'Fixture graph', status: 'failed', error: 'Recorded failure' };
  fs.writeFileSync(file, JSON.stringify(trace) + '\nmalformed historical line\n');
  const restored = await handleGetGraphTraces(request);
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.data.traces, [trace]);
});

test('graph traces enforce fail-closed 401/403/423, handle limit=abc NaN, and use bounded tail reads', async () => {
  const file = path.join(root, 'logs', 'graph-traces.ndjson');
  fs.mkdirSync(path.dirname(file), { recursive: true });

  // Unauthenticated / anonymous / empty username -> 401
  assert.equal((await handleGetGraphTraces({
    path: '/api/graph-traces',
    method: 'GET',
    user: { username: 'fixture', userId: 'fixture', role: 'owner', isAuthenticated: false },
  })).status, 401);
  assert.equal((await handleGetGraphTraces({
    path: '/api/graph-traces',
    method: 'GET',
    user: { username: '', userId: 'fixture', role: 'owner', isAuthenticated: true },
  })).status, 401);
  assert.equal((await handleGetGraphTraces({
    path: '/api/graph-traces',
    method: 'GET',
    user: { username: 'anonymous', userId: 'anon', role: 'owner', isAuthenticated: true },
  })).status, 401);

  // Standard and guest -> 403
  assert.equal((await handleGetGraphTraces({
    path: '/api/graph-traces',
    method: 'GET',
    user: { username: standardUser.username, userId: standardUser.id, role: 'standard', isAuthenticated: true },
  })).status, 403);
  assert.equal((await handleGetGraphTraces({
    path: '/api/graph-traces',
    method: 'GET',
    user: { username: guestUser.username, userId: guestUser.id, role: 'guest', isAuthenticated: true },
  })).status, 403);

  // Locked AES-256 profile -> 423
  assert.equal((await handleGetGraphTraces({
    path: '/api/graph-traces',
    method: 'GET',
    user: { username: encUser.username, userId: encUser.id, role: 'owner', isAuthenticated: true },
  })).status, 423);

  // Write >600 KB of trace lines to verify bounded tail read + NaN limit fallback to 20
  const lines: string[] = [];
  const padding = 'x'.repeat(250);
  for (let i = 1; i <= 2500; i += 1) {
    lines.push(JSON.stringify({
      timestamp: `2026-11-05T00:00:${String(i % 60).padStart(2, '0')}Z`,
      graph: `graph-${i}`,
      status: 'completed',
      sessionId: `sess-${i}-${padding}`,
    }));
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  assert.ok(fs.statSync(file).size > 600 * 1024, 'fixture trace log should exceed 512 KB tail window');

  const nanLimitRes = await handleGetGraphTraces({
    path: '/api/graph-traces',
    method: 'GET',
    query: { limit: 'abc' },
    user: { username: ownerUser.username, userId: ownerUser.id, role: 'owner', isAuthenticated: true },
  });
  assert.equal(nanLimitRes.status, 200);
  assert.equal(nanLimitRes.data.traces.length, 20, 'limit=abc must fall back to default 20');
  assert.equal(nanLimitRes.data.traces[0].graph, 'graph-2500');
  assert.equal(nanLimitRes.data.traces[19].graph, 'graph-2481');

  const clampedRes = await handleGetGraphTraces({
    path: '/api/graph-traces',
    method: 'GET',
    query: { limit: '999' },
    user: { username: ownerUser.username, userId: ownerUser.id, role: 'owner', isAuthenticated: true },
  });
  assert.equal(clampedRes.status, 200);
  assert.equal(clampedRes.data.traces.length, 100, 'limit must clamp to 100');
  assert.equal(clampedRes.data.traces[0].graph, 'graph-2500');
});
