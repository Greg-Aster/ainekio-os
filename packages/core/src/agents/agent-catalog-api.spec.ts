import assert from 'node:assert/strict';
import * as catalogHandlerModule from '../api/handlers/agent-catalog.js';
import { handleAgentCatalogControl } from '../api/handlers/agent-catalog.js';
import { routeRequest } from '../api/router.js';
import { getAgentCatalogService } from './agent-catalog.js';
import { AGENT_CATALOG_DEFINITIONS } from './agent-catalog-definitions.js';
import { eventBus } from '../infrastructure/event-bus/client.js';
import type { UnifiedRequest } from '../api/types.js';

function request(role?: 'owner' | 'standard' | 'guest', body?: Record<string, unknown>): UnifiedRequest {
  return {
    method: 'POST',
    path: '/api/agent-catalog/control',
    params: {},
    query: {},
    headers: {},
    body,
    user: role
      ? { userId: `${role}-spec`, isAuthenticated: true, username: `${role}-spec`, role }
      : { userId: '', isAuthenticated: false, username: '', role: 'guest' },
  } as UnifiedRequest;
}

// Retired GET /api/agent-catalog must not be exported or routed
assert.equal('handleGetAgentCatalog' in catalogHandlerModule, false, 'retired handleGetAgentCatalog must be removed');
const retiredRoute = await routeRequest({
  method: 'GET',
  path: '/api/agent-catalog',
  user: { userId: 'owner-spec', isAuthenticated: true, username: 'owner-spec', role: 'owner' },
});
assert.equal(retiredRoute.status, 404, 'GET /api/agent-catalog must be retired');

// Catalog service still exposes the canonical built-in definitions
const snapshot = getAgentCatalogService().getSnapshot();
assert.equal(
  snapshot.counts.total,
  Object.values(AGENT_CATALOG_DEFINITIONS).filter(definition => !definition.internalOwner).length,
);

// Control endpoint enforces fail-closed 401 and owner-only 403
const unauthenticated = await handleAgentCatalogControl(request(undefined, { action: 'register', agentId: 'organizer' }));
assert.equal(unauthenticated.status, 401);
const missingUser = await handleAgentCatalogControl({ method: 'POST', path: '/api/agent-catalog/control', body: { action: 'register', agentId: 'organizer' } } as UnifiedRequest);
assert.equal(missingUser.status, 401);
const nonOwner = await handleAgentCatalogControl(request('standard', { action: 'register', agentId: 'organizer' }));
assert.equal(nonOwner.status, 403);
const guest = await handleAgentCatalogControl(request('guest', { action: 'register', agentId: 'organizer' }));
assert.equal(guest.status, 403);

const invalidAction = await handleAgentCatalogControl(request('owner', { action: 'delete-source', agentId: 'organizer' }));
assert.equal(invalidAction.status, 400, 'catalog API must not expose source deletion');
const missingAgent = await handleAgentCatalogControl(request('owner', { action: 'register' }));
assert.equal(missingAgent.status, 400);

eventBus.disconnect();
console.log('agent-catalog-api.spec.ts passed');
