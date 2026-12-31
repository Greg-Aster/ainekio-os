import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { EnvironmentBridgeSummary } from '../../environment-interface/index.js';
import type { UnifiedRequest } from '../types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-bridge-status-'));
process.env.METAHUMAN_ROOT = root;
globalThis.fetch = async () => { throw new Error('Network access is forbidden in status tests'); };

const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../../system/audit.js');
setAuditEnabled(false);
const { writeEnvironmentBridgeState } = await import('../../environment-interface/store.js');
const {
  environmentBridgeSessionOptions,
  handleEnvironmentBridgeStatus,
} = await import('./environment-bridge.js');

after(() => {
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

test('session-options view omits stored observation payloads', () => {
  const summary: EnvironmentBridgeSummary = {
    enabled: true,
    updatedAt: '2026-09-02T12:00:00.000Z',
    sessionCount: 1,
    pendingCommandCount: 2,
    sessions: [{
      pendingCommandCount: 0,
      sessionId: 'robot-1',
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      status: 'connected',
      firstSeenAt: '2026-09-02T11:00:00.000Z',
      lastSeenAt: '2026-09-02T12:00:00.000Z',
      latestObservation: {
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        sessionId: 'robot-1',
        timestamp: '2026-09-02T12:00:00.000Z',
        capabilities: { actions: [] },
        visual: {
          id: 'frame-1',
          timestamp: '2026-09-02T12:00:00.000Z',
          dataUrl: 'data:image/jpeg;base64,large-payload',
        },
      },
    }],
  };

  assert.deepEqual(environmentBridgeSessionOptions(summary), {
    enabled: true,
    updatedAt: '2026-09-02T12:00:00.000Z',
    sessionCount: 1,
    sessions: [{
      sessionId: 'robot-1',
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      status: 'connected',
      lastSeenAt: '2026-09-02T12:00:00.000Z',
    }],
  });
});

test('GET /api/environment-bridge/status enforces owner auth, rejects omitted/unknown views, and serves allowed views with no-store', async () => {
  const timestamp = new Date().toISOString();
  writeEnvironmentBridgeState({
    enabled: true,
    updatedAt: timestamp,
    feedback: [],
    sessions: {
      'robot-1': {
        sessionId: 'robot-1',
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        status: 'connected',
        firstSeenAt: timestamp,
        lastSeenAt: timestamp,
        latestObservation: {
          environmentId: 'ainekio',
          adapter: 'ainekio-gateway',
          sessionId: 'robot-1',
          timestamp,
          capabilities: {
            actions: ['faceExpression'],
            expressionLibrary: [{ name: 'happy', label: 'Happy' }],
          },
          visual: {
            id: 'frame-secret',
            timestamp,
            dataUrl: 'data:image/jpeg;base64,c2VjcmV0',
          },
          text: [{ id: 't1', source: 'player', text: 'Private room audio', timestamp }],
        },
      },
    },
  });

  const ownerReq = (query?: Record<string, string>): UnifiedRequest => ({
    path: '/api/environment-bridge/status',
    method: 'GET',
    query,
    user: { userId: 'owner-1', username: 'status-owner', role: 'owner', isAuthenticated: true },
  });

  const unauth = await handleEnvironmentBridgeStatus({
    ...ownerReq({ view: 'session-options' }),
    user: { userId: '', username: '', role: 'guest', isAuthenticated: false },
  });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers?.['Cache-Control'], 'no-store');

  const guest = await handleEnvironmentBridgeStatus({
    ...ownerReq({ view: 'session-options' }),
    user: { userId: 'guest-1', username: 'guest', role: 'guest', isAuthenticated: true },
  });
  assert.equal(guest.status, 403);
  assert.equal(guest.headers?.['Cache-Control'], 'no-store');

  const standard = await handleEnvironmentBridgeStatus({
    ...ownerReq({ view: 'session-options' }),
    user: { userId: 'std-1', username: 'standard-user', role: 'standard', isAuthenticated: true },
  });
  assert.equal(standard.status, 403);
  assert.equal(standard.headers?.['Cache-Control'], 'no-store');

  // Omitted and unknown views are rejected with 400 (raw summary dump retired)
  const badQueries: Array<Record<string, string> | undefined> = [
    undefined,
    {},
    { view: '' },
    { view: 'raw' },
    { view: 'summary' },
  ];
  for (const query of badQueries) {
    const res = await handleEnvironmentBridgeStatus(ownerReq(query));
    assert.equal(res.status, 400);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
    assert.equal(res.data, undefined);
  }

  const sessionOptions = await handleEnvironmentBridgeStatus(ownerReq({ view: 'session-options' }));
  assert.equal(sessionOptions.status, 200);
  assert.equal(sessionOptions.headers?.['Cache-Control'], 'no-store');
  assert.equal(sessionOptions.data.sessionCount, 1);
  assert.equal(sessionOptions.data.sessions[0].sessionId, 'robot-1');
  assert.equal('latestObservation' in sessionOptions.data.sessions[0], false);
  assert.equal(JSON.stringify(sessionOptions.data).includes('Private room audio'), false);
  assert.equal(JSON.stringify(sessionOptions.data).includes('c2VjcmV0'), false);

  const expressionOptions = await handleEnvironmentBridgeStatus(ownerReq({ view: 'expression-options' }));
  assert.equal(expressionOptions.status, 200);
  assert.equal(expressionOptions.headers?.['Cache-Control'], 'no-store');
  assert.equal(expressionOptions.data.sessionId, 'robot-1');
  assert.deepEqual(expressionOptions.data.expressionLibrary, [{ name: 'happy', label: 'Happy' }]);
});
