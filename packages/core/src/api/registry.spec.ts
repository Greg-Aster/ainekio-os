import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-api-registry-'));
process.env.METAHUMAN_ROOT = root;
const { setAuditEnabled } = await import('../system/audit.js');
const { eventBus } = await import('../infrastructure/event-bus/client.js');
const { withUserContext } = await import('../storage/context.js');
const { getProfilePaths } = await import('../storage/paths.js');
const { astroHandler } = await import('./adapters/astro.js');
const { routeRequest, listRoutes } = await import('./router.js');
const { storageClient } = await import('../storage/storage-client.js');
setAuditEnabled(false);
eventBus.disconnect();
after(() => {
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

const user = { userId: 'registry-fixture', username: 'registry-fixture', role: 'owner' as const };
function request(endpoint: string, method = 'GET', body?: unknown) {
  const url = new URL(endpoint, 'http://localhost');
  return withUserContext(user, () => astroHandler({
    url, request: new Request(url, { method, ...(body === undefined ? {} : {
      body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
    }) }),
    cookies: {}, params: {}, locals: { authResolved: true, userContext: user },
  }));
}

test('headless routes retain the persisted startup flag after unused lifecycle exports are retired', async () => {
  const runtime = await import('../system/runtime-mode.js');
  assert.equal('enterHeadlessMode' in runtime, false);
  assert.equal('exitHeadlessMode' in runtime, false);
  assert.equal((await (await request('/api/runtime/mode')).json()).headless, false);
  for (const headless of [true, false, true, false]) {
    const response = await request('/api/runtime/mode', 'POST', { headless, claimedBy: 'fixture-controller' });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.success, true); assert.equal(result.mode.headless, headless);
    assert.equal(runtime.isHeadless(), headless);
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'etc/runtime.json'), 'utf8'));
    assert.equal(saved.headless, headless); assert.equal(saved.claimedBy, 'fixture-controller');
    assert.equal(saved.lastChangedBy, 'local');
    assert.equal((await (await request('/api/runtime/mode')).json()).headless, headless);
  }
});

test('retired browser memory sync routes cannot change preserved profile memories', async () => {
  for (const retired of ['apps/site/src/lib/client/memory-sync.ts', 'packages/core/src/api/handlers/memory-sync.ts', 'packages/core/src/api/handlers/memory-sync-item.ts']) {
    assert.equal(fs.existsSync(new URL(`../../../../${retired}`, import.meta.url)), false, retired);
  }
  const episodic = getProfilePaths(user.username).episodic;
  fs.mkdirSync(episodic, { recursive: true });
  const memory = { id: 'sync-fixture-memory', type: 'observation', content: 'Preserved sync fixture', timestamp: '2026-11-04T12:00:00Z' };
  const file = path.join(episodic, `${memory.id}.json`);
  const original = JSON.stringify(memory);
  fs.writeFileSync(file, original);
  for (const [method, endpoint, body] of [
    ['GET', '/api/memory/sync/pull', undefined],
    ['POST', '/api/memory/sync/push', { memory }],
    ['PUT', '/api/memory/sync/push', { memory: { ...memory, content: 'Rejected replacement' } }],
    ['GET', `/api/memory/sync/${memory.id}`, undefined],
    ['DELETE', `/api/memory/sync/${memory.id}`, undefined],
  ] as const) {
    assert.equal((await request(endpoint, method, body)).status, 404, `${method} ${endpoint}`);
    assert.equal(fs.readFileSync(file, 'utf8'), original, 'retirement must preserve the stored record');
  }
  const patterns = listRoutes().map(route => route.pattern);
  assert.ok(patterns.includes('/api/profile-sync/config'));
  assert.ok(patterns.includes('/api/profile-sync/memories'));
  assert.ok(!patterns.some(pattern => pattern.includes('/api/memory/sync')));
});

test('ProjectDashboard requests reach real project and task storage through Astro', async () => {
  const created = await request('/api/projects', 'POST', { title: 'Registry project' });
  assert.equal(created.status, 200);
  const projectId = (await created.json()).project.id;
  const fixture = await withUserContext(user, () => {
    const ready = { id: 'task-ready', title: 'Ready task', status: 'todo', projectId, dependencies: [] };
    const blocked = { id: 'task-blocked', title: 'Blocked task', status: 'todo', projectId, dependencies: [ready.id] };
    const directory = path.join(getProfilePaths(user.username).tasks, 'active');
    fs.mkdirSync(directory, { recursive: true });
    for (const task of [ready, blocked]) fs.writeFileSync(path.join(directory, `${task.id}.json`), JSON.stringify(task));
    return { projectId, ready, blocked };
  });
  for (const [endpoint, key, id] of [
    ['/api/projects', 'projects', fixture.projectId],
    ['/api/tasks/actionable', 'tasks', fixture.ready.id],
    ['/api/tasks/blocked', 'tasks', fixture.blocked.id],
  ]) {
    const response = await request(endpoint);
    assert.equal(response.status, 200, endpoint);
    assert.ok((await response.json())[key].some((item: { id: string }) => item.id === id), endpoint);
  }
  const details = await request(`/api/projects/${fixture.projectId}`);
  assert.equal((await details.json()).tasks.length, 2);
});

test('Site delegates every API request to Core instead of maintaining a second route registry', () => {
  const directory = new URL('../../../../apps/site/src/pages/api/', import.meta.url);
  const files = fs.readdirSync(directory, { recursive: true }).filter(file => String(file).endsWith('.ts'));
  assert.deepEqual(files, ['[...path].ts']);
  const transport = fs.readFileSync(new URL('[...path].ts', directory), 'utf8');
  assert.match(transport, /export const ALL = astroHandler/);
});

test('profile migration POST is registered in Core and keeps its authentication requirement', async () => {
  const response = await routeRequest({ method: 'POST', path: '/api/profile-path', body: {},
    user: { userId: '', username: '', role: 'guest', isAuthenticated: false } });
  assert.equal(response.status, 401);
});

test('Core supplies route parameters and Astro preserves binary data and response cookies', async () => {
  const { savePersonaCore, getDefaultPersonaCore } = await import('../auth/identity.js');
  const personaDir = getProfilePaths(user.username).persona;
  fs.mkdirSync(personaDir, { recursive: true });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  fs.writeFileSync(path.join(personaDir, 'registry-icon.png'), png);
  const core = getDefaultPersonaCore();
  core.identity.icon = 'registry-icon.png';
  savePersonaCore(core, new Date(), user.username);

  const iconResponse = await request('/api/persona-icon');
  assert.equal(iconResponse.status, 200);
  assert.match(iconResponse.headers.get('Content-Type')!, /image\/png/);
  assert.deepEqual(Buffer.from(await iconResponse.arrayBuffer()), png);

  const created = await request('/api/projects', 'POST', { title: 'Encoded Param Project' });
  assert.equal(created.status, 200);
  const projectId = (await created.json()).project.id as string;
  const encodedId = projectId.replace(/-/g, '%2D');
  const encodedProject = await request(`/api/projects/${encodedId}`);
  assert.equal(encodedProject.status, 200);
  assert.equal((await encodedProject.json()).project.id, projectId);

  const logout = await request('/api/auth/logout', 'POST');
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('Set-Cookie')!, /mh_session=; Max-Age=0/);
});

test('retired HTTP surfaces cannot dispatch executable handlers through the catch-all', async () => {
  const paths: Array<[string, string[]]> = [
    ['/api/approvals', ['GET', 'POST']],
    ['/api/operator-proposals/stream', ['GET']],
    ['/api/operator-proposals/respond', ['POST']],
    ['/api/operator-proposals/post-feedback', ['POST']],
    ['/api/active-operator/approvals', ['GET', 'POST']],
    ['/api/active-operator/proposals', ['GET', 'POST']],
    ...['generate-plan', 'outcome-review', 'retry', 'run'].map(action => [`/api/agency/desires/fixture/${action}`, ['POST']] as [string, string[]]),
    ['/api/audit/clear', ['DELETE']], ['/api/big-brother-escalate', ['POST']],
    ['/api/curiosity-config', ['GET', 'POST']], ['/api/encryption', ['GET']],
    ...['lock', 'setup', 'unlock'].map(action => [`/api/encryption/${action}`, ['POST']] as [string, string[]]),
    ['/api/environment-bridge/control', ['POST']], ['/api/environment-bridge/diagnostics', ['GET']],
    ['/api/execute-graph', ['POST']], ['/api/execute', ['POST']], ['/api/export/conversations', ['POST']],
    ['/api/file_operations', ['GET', 'POST']], ['/api/fine-tune/models', ['GET']],
    ['/api/llm-backend/switch', ['POST']], ['/api/memories', ['GET']], ['/api/memories/search', ['GET']],
    ['/api/memory-metrics', ['GET']], ['/api/operator-proposals', ['GET']], ['/api/operator-proposals/review', ['POST']],
    ['/api/pause-state', ['GET', 'POST']],
    ...['persona-decision-rules', 'persona-relationships', 'persona-routines', 'persona', 'persona/summary',
      'profile-sync/user', 'remote-server/models', 'template-watch', 'template/fixture'].map(endpoint => [`/api/${endpoint}`, ['GET']] as [string, string[]]),
    ...['system-operator/backups', 'goal-reviews', 'voice/status', 'voice-samples/sample-1', 'tts', 'calendar/events', 'images/clip-status'].map(endpoint => [`/api/${endpoint}`, ['GET']] as [string, string[]]),
    ...['photos/ingest', 'documents/ingest', 'chats/ingest'].map(endpoint => [`/api/${endpoint}`, ['POST']] as [string, string[]]),
  ];
  for (const [endpoint, methods] of paths) for (const method of methods) {
    assert.equal((await request(endpoint, method, method === 'GET' ? undefined : {})).status, 404, `${method} ${endpoint}`);
  }
});

test('onboarding multipart uploads preserve bytes in the existing profile inbox without executing ingestion', async () => {
  const bytes = Buffer.from([0, 1, 2, 128, 255]);
  const paths: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const form = new FormData();
    form.append('file', new File([bytes], 'context.pdf', { type: 'application/pdf' }));
    const url = new URL('http://localhost/api/ingest');
    const response = await withUserContext(user, () => astroHandler({
      url, request: new Request(url, { method: 'POST', body: form }),
      cookies: {}, params: {}, locals: { authResolved: true, userContext: user },
    }));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.state, 'stored-in-inbox');
    assert.equal(result.path, undefined);
    assert.equal(typeof result.savedAs, 'string');
    const storedPath = path.join(getProfilePaths(user.username).inbox, result.savedAs);
    assert.ok(storedPath.startsWith(getProfilePaths(user.username).inbox + path.sep));
    assert.deepEqual(fs.readFileSync(storedPath), bytes);
    paths.push(storedPath);
  }
  assert.notEqual(paths[0], paths[1], 'repeating a filename must preserve both uploaded originals');
  assert.equal(fs.existsSync(getProfilePaths('other-profile').inbox), false);
});

test('literal browser API requests have a registration in the single Core registry', () => {
  const routes = listRoutes();
  const site = new URL('../../../../apps/site/src/', import.meta.url);
  for (const directory of ['components', 'lib', 'stores']) {
    const root = new URL(directory + '/', site);
    for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(svelte|ts|js)$/.test(entry.name) || /\.(spec|test)\./.test(entry.name)) continue;
      const file = path.join(entry.parentPath, entry.name);
      const source = fs.readFileSync(file, 'utf8');
      for (const match of source.matchAll(/(?:apiFetch|apiEventSource|apiUrl|fetch|EventSource)\(\s*(['"`])(\/api\/[^'"`]+)\1/g)) {
        if (match[2].includes('${')) continue;
        const endpoint = match[2].split('?')[0].replace(/\/$/, '');
        assert.ok(routes.some(route => route.pattern.startsWith('/api/')
          ? route.pattern === endpoint : new RegExp(route.pattern).test(endpoint)), `${file}: ${endpoint}`);
      }
    }
  }
});


test('retired operator proposal observation cannot mutate preserved proposal or feedback history', async () => {
  const state = getProfilePaths(user.username).state;
  const records = [
    ['operator-proposals/legacy.json', { id: 'legacy', status: 'pending', taskType: 'custom', createdAt: '2000-01-01T00:00:00Z', expiresAt: '2000-01-02T00:00:00Z' }],
    ['operator-feedback/2000-01-01.json', [{ proposalId: 'legacy', response: 'rejected' }]],
    ['operator-post-feedback/2000-01-01.json', [{ proposalId: 'legacy', userRating: 'bad' }]],
  ] as const;
  for (const [name, data] of records) {
    const file = path.join(state, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  }
  const abort = new AbortController();
  const result = await withUserContext(user, () => routeRequest({ method: 'GET', path: '/api/operator-proposals/stream',
    user: { ...user, isAuthenticated: true }, signal: abort.signal }));
  if (result.stream) {
    const iterator = result.stream[Symbol.asyncIterator]();
    try { await iterator.next(); await iterator.next(); }
    finally { abort.abort(); await iterator.return?.(); }
  }
  for (const [name, original] of records) assert.deepEqual(JSON.parse(fs.readFileSync(path.join(state, name), 'utf8')), original,
    'retired observation must leave original history untouched');
  assert.equal(result.status, 404);
});

test('Security account forms reach the canonical metadata and password-confirmed username handlers', async () => {
  const { createUser, getUser, getUserByUsername } = await import('../auth/users.js');
  const account = createUser('security-registry-fixture', 'fixture-password', 'standard');
  const context = { userId: account.id, username: account.username, role: account.role };
  const send = (endpoint: string, method: string, body: unknown) => withUserContext(context, () => {
    const url = new URL(endpoint, 'http://localhost');
    return astroHandler({ url, request: new Request(url, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
      cookies: {}, params: {}, locals: { authResolved: true, userContext: context } });
  });
  const metadata = { displayName: 'Fixture Name', email: 'fixture@example.invalid' };
  assert.equal((await send('/api/auth/update-profile', 'POST', metadata)).status, 404);
  const changed = await send('/api/auth/update-profile', 'PUT', metadata);
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).user.metadata.displayName, metadata.displayName);
  const cleared = await send('/api/auth/update-profile', 'PUT', { displayName: '', email: '' });
  assert.equal(cleared.status, 200);
  assert.equal(getUser(account.id)?.metadata?.email, '');
  assert.equal((await send('/api/auth/change-username', 'POST', { newUsername: 'security-renamed-fixture' })).status, 400);
  const wrongUsernamePw = await send('/api/auth/change-username', 'POST', { newUsername: 'security-renamed-fixture', password: 'incorrect' });
  assert.equal(wrongUsernamePw.status, 401);
  assert.equal(wrongUsernamePw.headers.get('X-Auth-Failure-Reason'), 'invalid-password');
  const wrongUsernamePwBody = await wrongUsernamePw.json();
  assert.equal(wrongUsernamePwBody.error, 'Password is incorrect');
  assert.equal(wrongUsernamePwBody.code, 'INVALID_PASSWORD');
  assert.equal(wrongUsernamePwBody.sessionExpired, false);

  const wrongCurrentPw = await send('/api/auth/change-password', 'POST', { currentPassword: 'incorrect', newPassword: 'new-fixture-password' });
  assert.equal(wrongCurrentPw.status, 401);
  assert.equal(wrongCurrentPw.headers.get('X-Auth-Failure-Reason'), 'invalid-password');
  const wrongCurrentPwBody = await wrongCurrentPw.json();
  assert.equal(wrongCurrentPwBody.error, 'Current password is incorrect');
  assert.equal(wrongCurrentPwBody.code, 'INVALID_PASSWORD');
  assert.equal(wrongCurrentPwBody.sessionExpired, false);

  const unauthChangePwUrl = new URL('/api/auth/change-password', 'http://localhost');
  const unauthChangePw = await astroHandler({
    url: unauthChangePwUrl,
    request: new Request(unauthChangePwUrl, {
      method: 'POST',
      body: JSON.stringify({ currentPassword: 'x', newPassword: 'new-fixture-password' }),
      headers: { 'Content-Type': 'application/json' },
    }),
    cookies: {},
    params: {},
    locals: { authResolved: true, userContext: undefined },
  });
  assert.equal(unauthChangePw.status, 401);
  assert.equal(unauthChangePw.headers.get('X-Auth-Failure-Reason'), null);
  assert.equal((await unauthChangePw.json()).sessionExpired, undefined);

  const renamed = await send('/api/auth/change-username', 'POST', { newUsername: 'security-renamed-fixture', password: 'fixture-password' });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).username, 'security-renamed-fixture');
  assert.equal(getUserByUsername('security-renamed-fixture')?.id, account.id);
});

test('retired Function Memory API preserves stored records and canonical history paths', async () => {
  const paths = getProfilePaths(user.username);
  const originals = new Map<string, string>();
  for (const level of ['drafts', 'verified']) {
    const file = path.join(paths.functions, level, 'legacy-function.json');
    const original = JSON.stringify({ id: 'legacy-function', title: 'Historical function', metadata: { trustLevel: level === 'drafts' ? 'draft' : 'verified' } });
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, original);
    originals.set(file, original);
  }
  assert.equal((await request('/api/functions')).status, 404);
  assert.equal((await request('/api/functions?sortBy=qualityScore&sortOrder=desc')).status, 404);
  for (const [file, original] of originals) assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(listRoutes().some(route => route.pattern === '/api/functions'), false);
});

test('retired node-pipeline preference routes preserve stored values without selecting execution behavior', async () => {
  const paths = getProfilePaths(user.username);
  const file = path.join(paths.etc, 'runtime.json');
  const original = JSON.stringify({ headless: false, cognitive: { useNodePipeline: false, changedBy: 'owner' } });
  fs.mkdirSync(paths.etc, { recursive: true });
  fs.writeFileSync(file, original);
  const rootRuntime = path.join(root, 'etc', 'runtime.json');
  const rootOriginal = JSON.stringify({ headless: false, cognitive: { useNodePipeline: true, changedAt: 'preserved', changedBy: 'owner' } });
  fs.mkdirSync(path.dirname(rootRuntime), { recursive: true });
  fs.writeFileSync(rootRuntime, rootOriginal);
  for (const method of ['GET', 'POST'] as const) {
    assert.equal((await request('/api/node-pipeline', method, method === 'POST' ? { enabled: true } : undefined)).status, 404);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.equal(fs.readFileSync(rootRuntime, 'utf8'), rootOriginal);
  }
  assert.equal(listRoutes().some(route => route.pattern === '/api/node-pipeline'), false);
});

test('retired voice training routes and RVC installation preserve existing voice artifacts', async () => {
  const paths = getProfilePaths(user.username);
  const recording = path.join(paths.root, 'out', 'voice-training', 'recordings', 'saved.wav');
  const model = path.join(paths.root, 'out', 'voices', 'rvc-models', 'saved.pth');
  for (const file of [recording, model]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'preserved voice artifact');
  }
  for (const endpoint of ['/api/rvc-training', '/api/voice-training', '/api/voice-profile/upload']) {
    assert.equal(listRoutes().some(route => route.pattern === endpoint), false);
    assert.equal((await request(endpoint)).status, 404);
    assert.equal((await request(endpoint, 'POST', {})).status, 404);
  }
  for (const action of ['install-stream', 'uninstall']) {
    assert.equal((await request(`/api/addons/${action}`, 'POST', { addonId: 'rvc' })).status, 400);
  }
  const catalog = fs.readFileSync(new URL('../../../../etc/addons.json', import.meta.url), 'utf8');
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
  fs.writeFileSync(path.join(root, 'etc', 'addons.json'), catalog);
  const addons = await (await request('/api/addons')).json();
  assert.deepEqual(Object.keys(addons.addons), ['kokoro']);
  for (const file of [recording, model]) assert.equal(fs.readFileSync(file, 'utf8'), 'preserved voice artifact');
});

test('post-login GET endpoints require authentication while public routes stay reachable and status hides private details', async () => {
  const unauthUser = { userId: 'unauthenticated', username: 'unauthenticated', role: 'guest' as const, isAuthenticated: false };
  const gatedRoutes = [
    '/api/persona-icon',
    '/api/remote-server/health',
    '/api/server-info',
    '/api/llm-backend/status',
    '/api/gpu-status',
    '/api/veracrypt/status',
    '/api/event-bus-status',
    '/api/kokoro-server',
    '/api/whisper-server',
    '/api/logging-config',
    '/api/chat-settings',
    '/api/voice-settings',
    '/api/voice-models',
    '/api/voice-status',
    '/api/tts-queue-stream',
    '/api/sleep-status',
    '/api/addons',
    '/api/embeddings',
    '/api/system-status',
    '/api/node-schemas',
    '/api/agency/desires',
    '/api/agency/config',
    '/api/agency/metrics',
    '/api/agency/plans',
    '/api/agency/scratchpad',
    '/api/environment-bridge/status',
    '/api/environment-bridge/diagnostics/media',
    '/api/executions/exec-1/frames/frame-1',
    '/api/buffer-stream?mode=conversation',
    '/api/persona-facet',
    '/api/persona-core-manage',
    '/api/persona-facets-manage',
    '/api/psychoanalyzer-config',
  ];
  for (const endpoint of gatedRoutes) {
    const res = await routeRequest({ method: 'GET', path: endpoint, user: unauthUser });
    assert.equal(res.status, 401, `GET ${endpoint} must require auth`);
  }

  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'metahuman-fixture', version: '1.0.0' }));
  for (const [endpoint, expectedStatus] of [
    ['/api/app-info', 200],
    ['/api/auth/users', 200],
    ['/api/security/policy', 200],
    ['/api/reset-factory', 405],
  ] as const) {
    const res = await routeRequest({ method: 'GET', path: endpoint, user: unauthUser });
    assert.equal(res.status, expectedStatus, `GET ${endpoint} must remain public`);
  }

  // Unauthenticated /api/status must not probe remote servers or leak sensitive config fields
  const llmBackendPath = path.join(root, 'etc', 'llm-backend.json');
  fs.mkdirSync(path.dirname(llmBackendPath), { recursive: true });
  fs.writeFileSync(llmBackendPath, JSON.stringify({
    activeBackend: 'remote',
    remote: {
      provider: 'server',
      serverUrl: 'http://127.0.0.1:1',
      credentials: { sessionId: 'secret-remote-session' },
    },
  }));
  const prevFetch = globalThis.fetch;
  let remoteFetchCalled = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = String(input);
    if (target.startsWith('http://127.0.0.1:1')) {
      remoteFetchCalled = true;
      throw new Error('Unauthenticated status must not probe remote server');
    }
    return prevFetch(input, init);
  }) as typeof fetch;
  try {
    const statusRes = await routeRequest({ method: 'GET', path: '/api/status', user: unauthUser });
    assert.equal(statusRes.status, 200);
    assert.equal(remoteFetchCalled, false);
    assert.equal(statusRes.data.isAuthenticated, false);
    assert.equal('backendEndpoint' in statusRes.data.systemHealth, false);
    assert.equal('auditLogSize' in statusRes.data.systemHealth, false);
    assert.equal('serverUrl' in statusRes.data.systemHealth.backendAvailability.remoteServer, false);
    assert.equal('configured' in statusRes.data.systemHealth.backendAvailability.runpod, false);
    assert.equal('lastChangedBy' in statusRes.data.runtime, false);
  } finally {
    globalThis.fetch = prevFetch;
    fs.rmSync(llmBackendPath, { force: true });
  }
});

test('persona-icon blocks traversal, symlinks, non-images, and serves encrypted icons privately', async () => {
  const { createUser, updateUserMetadata } = await import('../auth/users.js');
  const { initializeEncryption, lockProfile } = await import('../security/encryption.js');
  const { savePersonaCore, getDefaultPersonaCore } = await import('../auth/identity.js');

  const iconOwner = createUser('icon-sec-user', 'fixture-password', 'standard');
  const iconAuth = { userId: iconOwner.id, username: iconOwner.username, role: 'standard' as const, isAuthenticated: true };
  const personaDir = getProfilePaths(iconOwner.username).persona;
  fs.mkdirSync(personaDir, { recursive: true });

  const outsideSecret = path.join(root, 'outside-secret.png');
  fs.writeFileSync(outsideSecret, Buffer.from('SECRET_PNG_BYTES'));
  const escapedLink = path.join(personaDir, 'escape.png');
  fs.symlinkSync(outsideSecret, escapedLink);
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  fs.writeFileSync(path.join(personaDir, 'avatar.png'), validPng);

  const setIcon = (icon: string) => {
    const core = getDefaultPersonaCore();
    core.identity.icon = icon;
    savePersonaCore(core, new Date(), iconOwner.username);
  };

  for (const badIcon of [outsideSecret, '../outside-secret.png', '../../etc/passwd', 'escape.png', 'core.json', 'sessions.sqlite']) {
    setIcon(badIcon);
    const res = await routeRequest({ method: 'GET', path: '/api/persona-icon', user: iconAuth });
    assert.equal(res.status, 403, `Expected 403 for icon=${badIcon}, got ${res.status}`);
  }

  setIcon('avatar.png');
  const okRes = await routeRequest({ method: 'GET', path: '/api/persona-icon', user: iconAuth });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.contentType, 'image/png');
  assert.equal(okRes.headers?.['Cache-Control'], 'private, max-age=300');
  assert.deepEqual(okRes.binary, validPng);

  // AES-256 encrypted profile icon
  const encUser = createUser('icon-aes-user', 'fixture-password', 'standard');
  const encRoot = path.join(root, 'profiles', encUser.username);
  fs.mkdirSync(path.join(encRoot, 'persona'), { recursive: true });
  updateUserMetadata(encUser.id, {
    profileStorage: { path: encRoot, type: 'encrypted', encryption: { type: 'aes256', useLoginPassword: true } },
  });
  initializeEncryption(encRoot, 'fixture-password');
  try {
    const encCore = getDefaultPersonaCore();
    encCore.identity.icon = 'secret-avatar.png';
    savePersonaCore(encCore, new Date(), encUser.username);
    const writeRes = storageClient.writeSync({
      username: encUser.username,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'secret-avatar.png',
      data: validPng,
    });
    assert.equal(writeRes.success, true);
    assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'secret-avatar.png.enc')), true);

    const encRes = await routeRequest({
      method: 'GET',
      path: '/api/persona-icon',
      user: { userId: encUser.id, username: encUser.username, role: 'standard', isAuthenticated: true },
    });
    assert.equal(encRes.status, 200);
    assert.equal(encRes.contentType, 'image/png');
    assert.equal(encRes.headers?.['Cache-Control'], 'private, max-age=300');
    assert.deepEqual(encRes.binary, validPng);
  } finally {
    lockProfile(encRoot);
  }

  // Guest blocked from persona-core-manage & persona-facets-manage; invalid icon rejected on save
  const guestAuth = { userId: 'guest-id', username: 'guest', role: 'guest' as const, isAuthenticated: true };
  assert.equal((await routeRequest({ method: 'POST', path: '/api/persona-core-manage', body: { persona: { identity: { name: 'Hacked' } } }, user: guestAuth })).status, 403);
  assert.equal((await routeRequest({ method: 'POST', path: '/api/persona-facets-manage', body: { facets: {} }, user: guestAuth })).status, 403);
  assert.equal((await routeRequest({ method: 'POST', path: '/api/persona-core-manage', body: { persona: { identity: { name: 'X', icon: '/etc/passwd' } } }, user: iconAuth })).status, 400);
  assert.equal((await routeRequest({ method: 'POST', path: '/api/persona-core-manage', body: { persona: { identity: { name: 'X', icon: '../users.json' } } }, user: iconAuth })).status, 400);
});

test('reserved usernames, password reset validation, SSRF, and outcome-review CSRF guards hold', async () => {
  const { createUser } = await import('../auth/users.js');
  for (const reserved of ['unauthenticated', 'anonymous', '_template']) {
    assert.throws(() => createUser(reserved, 'fixture-password', 'standard'), /reserved/i);
  }

  const resetUser = createUser('reset-oracle-user', 'fixture-password', 'standard');
  const guestUser = createUser('guest', '', 'guest');
  assert.ok(resetUser.id && guestUser.id);

  // Type confusion before lookup: must return 400 (never 500) for existing and nonexistent users alike
  for (const body of [
    { username: 'reset-oracle-user', recoveryCode: 12345, newPassword: 'new-password' },
    { username: 'reset-oracle-user', recoveryCode: 'AAAA-BBBB-CCCC-DDDD', newPassword: ['a', 'b', 'c', 'd', 'e', 'f'] },
    { username: ['reset-oracle-user'], recoveryCode: 'AAAA-BBBB-CCCC-DDDD', newPassword: 'new-password' },
    { username: 'guest', recoveryCode: 'AAAA-BBBB-CCCC-DDDD', newPassword: 'new-password' },
  ]) {
    const res = await routeRequest({
      method: 'POST',
      path: '/api/auth/reset-password',
      body,
      user: { userId: 'unauthenticated', username: 'unauthenticated', role: 'guest', isAuthenticated: false },
    });
    assert.equal(res.status, 400, `Unexpected status for reset body=${JSON.stringify(body)}`);
  }

  // SSRF validation & role gate on remote-server/health
  const guestAuth = { userId: guestUser.id, username: 'guest', role: 'guest' as const, isAuthenticated: true };
  const ownerAuth = { ...user, isAuthenticated: true };
  assert.equal((await routeRequest({ method: 'GET', path: '/api/remote-server/health', query: { serverUrl: 'http://127.0.0.1:4321' }, user: guestAuth })).status, 403);
  for (const badUrl of [
    'file:///etc/passwd',
    'http://user:pass@127.0.0.1:4321',
    'http://127.0.0.1:4321?x=1',
    'http://127.0.0.1:4321#frag',
    'http://127.0.0.1:4321/custom/path',
    'http://169.254.169.254',
    'http://[fe80::1]',
    'http://0.0.0.0:4321',
  ]) {
    const res = await routeRequest({ method: 'GET', path: '/api/remote-server/health', query: { serverUrl: badUrl }, user: ownerAuth });
    assert.equal(res.status, 400, `Expected 400 for SSRF url=${badUrl}, got ${res.status}`);
  }

  // Outcome-review stream: POST-only (GET retired), real HTTP 401/403/404 before streaming
  const stdAuth = { userId: resetUser.id, username: resetUser.username, role: 'standard' as const, isAuthenticated: true };
  assert.equal((await routeRequest({ method: 'GET', path: '/api/agency/desires/d1/outcome-review-stream', user: ownerAuth })).status, 404);
  assert.equal((await routeRequest({ method: 'POST', path: '/api/agency/desires/d1/outcome-review-stream', user: { userId: '', username: '', role: 'guest', isAuthenticated: false } })).status, 401);
  assert.equal((await routeRequest({ method: 'POST', path: '/api/agency/desires/d1/outcome-review-stream', user: stdAuth })).status, 403);
  assert.equal((await routeRequest({ method: 'POST', path: '/api/agency/desires/d1/outcome-review-stream', user: guestAuth })).status, 403);
  const missingOutcomeStream = await routeRequest({
    method: 'POST',
    path: '/api/agency/desires/d1/outcome-review-stream',
    headers: { host: 'localhost:4321', origin: 'http://localhost:4321' },
    user: ownerAuth,
  });
  assert.equal(missingOutcomeStream.status, 404);
  assert.equal(missingOutcomeStream.stream, undefined);
  assert.equal(missingOutcomeStream.headers?.['Cache-Control'], 'no-store');
});

test('profiles, sleep-status, voice-models, gpu-status, and storage handlers enforce role, cookie, and encryption contracts', async () => {
  const { createUser, updateUserMetadata, getUserByUsername } = await import('../auth/users.js');
  const { initializeEncryption, lockProfile } = await import('../security/encryption.js');
  const { verifyRecoveryCode } = await import('../security/recovery-codes.js');

  const ownerAccount = createUser('owner-policy-fixture', 'fixture-password', 'owner');
  const ownerAuth = { userId: ownerAccount.id, username: ownerAccount.username, role: 'owner' as const, isAuthenticated: true };
  const guestAccount = getUserByUsername('guest') || createUser('guest', '', 'guest');
  const guestAuth = { userId: guestAccount.id, username: 'guest', role: 'guest' as const, isAuthenticated: true };

  // Guest blocked from profile visibility, gpu-status, storage-devices, storage-status
  assert.equal((await routeRequest({ method: 'POST', path: '/api/profiles/visibility', body: { visibility: 'public' }, user: guestAuth })).status, 403);
  assert.equal((await routeRequest({ method: 'GET', path: '/api/gpu-status', user: guestAuth })).status, 403);
  assert.equal((await routeRequest({ method: 'GET', path: '/api/profile-path/devices', user: guestAuth })).status, 403);
  assert.equal((await routeRequest({ method: 'GET', path: '/api/storage-status', user: guestAuth })).status, 403);

  // Guest /api/profiles/list never appends private guest account
  const guestProfiles = await routeRequest({ method: 'GET', path: '/api/profiles/list', user: guestAuth });
  assert.equal(guestProfiles.status, 200);
  assert.equal(guestProfiles.data.profiles.some((p: { username: string }) => p.username === 'guest'), false);

  // POST /api/profiles/create: rejects second owner & reserved usernames; saves & returns recoveryCodes
  assert.equal((await routeRequest({
    method: 'POST',
    path: '/api/profiles/create',
    body: { username: 'second-owner', password: 'fixture-password', role: 'owner' },
    user: ownerAuth,
  })).status, 400);
  for (const reserved of ['_template', 'guest', 'unauthenticated', 'anonymous']) {
    assert.equal((await routeRequest({
      method: 'POST',
      path: '/api/profiles/create',
      body: { username: reserved, password: 'fixture-password', role: 'standard' },
      user: ownerAuth,
    })).status, 400, `Expected 400 for reserved username=${reserved}`);
  }
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
  fs.writeFileSync(path.join(root, 'etc', 'models.json'), JSON.stringify({ version: '1.0.0', defaults: {}, models: {} }));
  fs.copyFileSync(new URL('../../../../etc/training.json', import.meta.url), path.join(root, 'etc', 'training.json'));

  const created = await routeRequest({
    method: 'POST',
    path: '/api/profiles/create',
    body: { username: 'created-with-codes', password: 'fixture-password', role: 'standard' },
    user: ownerAuth,
  });
  assert.equal(created.status, 201);
  assert.equal(Array.isArray(created.data.recoveryCodes), true);
  assert.equal(created.data.recoveryCodes.length, 10);
  assert.equal(verifyRecoveryCode('created-with-codes', created.data.recoveryCodes[0]), true);
  assert.equal(verifyRecoveryCode('created-with-codes', created.data.recoveryCodes[0]), false);

  // Self-delete clears mh_session cookie
  const selfDelete = await routeRequest({
    method: 'POST',
    path: '/api/profiles/delete',
    body: { username: 'created-with-codes', confirmUsername: 'created-with-codes' },
    user: { userId: created.data.user.id, username: 'created-with-codes', role: 'standard', isAuthenticated: true },
  });
  assert.equal(selfDelete.status, 200);
  assert.deepEqual(selfDelete.cookies, [{ action: 'delete', name: 'mh_session', options: { path: '/' } }]);

  // GET /api/sleep-status must NOT write etc/sleep.json to disk
  const systemSleepPath = path.join(root, 'etc', 'sleep.json');
  fs.rmSync(systemSleepPath, { force: true });
  const sleepRes = await routeRequest({ method: 'GET', path: '/api/sleep-status', user: ownerAuth });
  assert.equal(sleepRes.status, 200);
  assert.equal(fs.existsSync(systemSleepPath), false, 'GET /api/sleep-status must not write etc/sleep.json');

  // GET /api/storage-status marks paths unavailable when profile AES-256 storage is locked
  const lockedUser = createUser('storage-locked-user', 'fixture-password', 'standard');
  const lockedRoot = path.join(root, 'profiles', lockedUser.username);
  fs.mkdirSync(lockedRoot, { recursive: true });
  updateUserMetadata(lockedUser.id, {
    profileStorage: { path: lockedRoot, type: 'encrypted', encryption: { type: 'aes256', useLoginPassword: true } },
  });
  initializeEncryption(lockedRoot, 'fixture-password');
  lockProfile(lockedRoot);
  const storageRes = await routeRequest({
    method: 'GET',
    path: '/api/storage-status',
    user: { userId: lockedUser.id, username: lockedUser.username, role: 'standard', isAuthenticated: true },
  });
  assert.equal(storageRes.status, 200);
  assert.equal(storageRes.data.status.available, false);
  for (const [name, entry] of Object.entries(storageRes.data.paths) as Array<[string, { available: boolean }]>) {
    assert.equal(entry.available, false, `Expected paths.${name}.available === false while locked`);
  }

  // GET /api/voice-models rejects expired/invalid session cookies even if sent in Cookie header
  const { handleHttpRequest } = await import('./adapters/http.js');
  const voiceModelsExpired = await handleHttpRequest({
    path: '/api/voice-models',
    method: 'GET',
    headers: { cookie: 'mh_session=expired-or-unknown-session-id' },
    cookieHeader: 'mh_session=expired-or-unknown-session-id',
  });
  assert.equal(voiceModelsExpired.status, 401);

  // Retired voice-samples, whisper-server.ts duplicate, and GET /api/tts are removed
  assert.equal(fs.existsSync(new URL('./handlers/voice-samples.ts', import.meta.url)), false);
  assert.equal(fs.existsSync(new URL('./handlers/whisper-server.ts', import.meta.url)), false);
  assert.equal((await routeRequest({
    method: 'GET',
    path: '/api/voice-samples/sample-enc',
    user: ownerAuth,
  })).status, 404);
  assert.equal((await routeRequest({
    method: 'GET',
    path: '/api/tts',
    user: ownerAuth,
  })).status, 404);

  // Voice models returns logical voice IDs without raw host paths
  const voiceModelsOk = await routeRequest({
    method: 'GET',
    path: '/api/voice-models',
    user: ownerAuth,
  });
  assert.equal(voiceModelsOk.status, 200);
  assert.equal(voiceModelsOk.data.multiVoice, false);
  assert.ok(Array.isArray(voiceModelsOk.data.models) && voiceModelsOk.data.models.length === 1);
  assert.equal(voiceModelsOk.data.models[0].includes('/'), false);
  assert.equal(voiceModelsOk.data.models[0].includes('\\'), false);
});

test('server auth gates protect execute-graph-stream, conversation-buffer, queue/training reads, guest triggers, and password-reverification 401 contract', async () => {
  const { createUser, getUserByUsername } = await import('../auth/users.js');
  const { initializeEncryption, lockProfile } = await import('../security/encryption.js');

  const unauthUser = { userId: 'unauthenticated', username: 'unauthenticated', role: 'guest' as const, isAuthenticated: false };
  const guestAccount = getUserByUsername('guest') || createUser('guest', '', 'guest');
  const guestAuth = { userId: guestAccount.id, username: 'guest', role: 'guest' as const, isAuthenticated: true };
  const stdAccount = createUser('gate-std-user', 'fixture-password', 'standard');
  const stdAuth = { userId: stdAccount.id, username: stdAccount.username, role: 'standard' as const, isAuthenticated: true };

  // POST /api/execute-graph-stream requires authenticated owner
  assert.equal((await routeRequest({ method: 'POST', path: '/api/execute-graph-stream', body: {}, user: unauthUser })).status, 401);
  assert.equal((await routeRequest({ method: 'POST', path: '/api/execute-graph-stream', body: {}, user: guestAuth })).status, 403);
  assert.equal((await routeRequest({ method: 'POST', path: '/api/execute-graph-stream', body: {}, user: stdAuth })).status, 403);

  // GET /api/conversation-buffer and GET /api/unified-queue/tasks/:id/stream require auth; retired /api/training/:id is 404
  assert.equal((await routeRequest({ method: 'GET', path: '/api/conversation-buffer', user: unauthUser })).status, 401);
  assert.equal((await routeRequest({ method: 'GET', path: '/api/unified-queue/tasks/task-1/stream', user: unauthUser })).status, 401);
  assert.equal((await routeRequest({ method: 'GET', path: '/api/training/op-1', user: unauthUser })).status, 404);
  assert.equal((await routeRequest({ method: 'GET', path: '/api/training/op-1', user: stdAuth })).status, 404);
  assert.equal((await routeRequest({ method: 'GET', path: '/api/training/op-1', user: guestAuth })).status, 404);

  // Guests cannot trigger profile-sync or environment-training-trainer; standard users cannot trigger environment-training-trainer
  assert.equal((await routeRequest({ method: 'POST', path: '/api/unified-queue/trigger/profile-sync', body: {}, user: guestAuth })).status, 403);
  assert.equal((await routeRequest({ method: 'POST', path: '/api/unified-queue/trigger/environment-training-trainer', body: {}, user: guestAuth })).status, 403);
  assert.equal((await routeRequest({ method: 'POST', path: '/api/unified-queue/trigger/environment-training-trainer', body: {}, user: stdAuth })).status, 403);

  // Profile encrypt/decrypt wrong-password 401s include non-session-expiry metadata via HTTP adapter
  const sendAsStd = (endpoint: string, body: unknown) => withUserContext(stdAuth, () => {
    const url = new URL(endpoint, 'http://localhost');
    return astroHandler({
      url,
      request: new Request(url, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
      cookies: {},
      params: {},
      locals: { authResolved: true, userContext: { userId: stdAuth.userId, username: stdAuth.username, role: stdAuth.role } },
    });
  });

  const encWrongPw = await sendAsStd('/api/profile-path/encrypt', {
    password: 'wrong-password',
    type: 'aes256',
    useLoginPassword: true,
  });
  assert.equal(encWrongPw.status, 401);
  assert.equal(encWrongPw.headers.get('X-Auth-Failure-Reason'), 'invalid-password');
  const encWrongPwBody = await encWrongPw.json();
  assert.equal(encWrongPwBody.error, 'Incorrect login password');
  assert.equal(encWrongPwBody.code, 'INVALID_PASSWORD');
  assert.equal(encWrongPwBody.sessionExpired, false);

  const stdRoot = getProfilePaths(stdAccount.username).root;
  fs.mkdirSync(stdRoot, { recursive: true });
  initializeEncryption(stdRoot, 'real-enc-password');
  try {
    const decWrongPw = await sendAsStd('/api/profile-path/decrypt', { password: 'wrong-password' });
    assert.equal(decWrongPw.status, 401);
    assert.equal(decWrongPw.headers.get('X-Auth-Failure-Reason'), 'invalid-password');
    const decWrongPwBody = await decWrongPw.json();
    assert.equal(decWrongPwBody.error, 'Incorrect password');
    assert.equal(decWrongPwBody.code, 'INVALID_PASSWORD');
    assert.equal(decWrongPwBody.sessionExpired, false);
  } finally {
    lockProfile(stdRoot);
  }

  // Unauthenticated 401 on encrypt/decrypt must NOT set invalid-password metadata
  for (const endpoint of ['/api/profile-path/encrypt', '/api/profile-path/decrypt']) {
    const url = new URL(endpoint, 'http://localhost');
    const unauthRes = await astroHandler({
      url,
      request: new Request(url, { method: 'POST', body: JSON.stringify({ password: 'password123' }), headers: { 'Content-Type': 'application/json' } }),
      cookies: {},
      params: {},
      locals: { authResolved: true, userContext: undefined },
    });
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.headers.get('X-Auth-Failure-Reason'), null);
    assert.equal((await unauthRes.json()).sessionExpired, undefined);
  }

  // Retired persona-toggle, model-info, ollama-loras, and training-log-file/operation routes are completely removed
  assert.equal(fs.existsSync(new URL('./handlers/persona-toggle.ts', import.meta.url)), false);
  assert.equal(fs.existsSync(new URL('./handlers/model-info.ts', import.meta.url)), false);
  assert.equal(fs.existsSync(new URL('./handlers/ollama-loras.ts', import.meta.url)), false);
  assert.equal(fs.existsSync(new URL('./handlers/training-log-file.ts', import.meta.url)), false);
  assert.equal(listRoutes().some(route => route.pattern === '/api/persona-toggle'), false);
  assert.equal(listRoutes().some(route => route.pattern === '/api/model-info'), false);
  assert.equal(listRoutes().some(route => route.pattern === '/api/ollama/loras'), false);
  assert.equal(listRoutes().some(route => route.pattern === '/api/training/log-file'), false);
  assert.equal(listRoutes().some(route => route.pattern.includes('/api/training/(?<id>')), false);
  assert.equal((await routeRequest({ method: 'GET', path: '/api/persona-toggle', user: { ...user, isAuthenticated: true } })).status, 404);
  assert.equal((await routeRequest({ method: 'POST', path: '/api/persona-toggle', body: { enabled: false }, user: { ...user, isAuthenticated: true } })).status, 404);
  assert.equal((await routeRequest({ method: 'GET', path: '/api/model-info', user: { ...user, isAuthenticated: true } })).status, 404);
  assert.equal((await routeRequest({ method: 'GET', path: '/api/ollama/loras', user: { ...user, isAuthenticated: true } })).status, 404);
  assert.equal((await routeRequest({ method: 'PUT', path: '/api/ollama/loras', body: {}, user: { ...user, isAuthenticated: true } })).status, 404);
  assert.equal((await routeRequest({ method: 'GET', path: '/api/training/log-file', user: { ...user, isAuthenticated: true } })).status, 404);
  assert.equal((await routeRequest({ method: 'GET', path: '/api/training/op-1', user: { ...user, isAuthenticated: true } })).status, 404);

  // Owner-only guards on psychoanalyzer-config GET, destructive persona-generator actions,
  // server-info, addons, remote-server, and model/backend/GPU/Big-Brother/RunPod/Training endpoints
  for (const [method, endpoint] of [
    ['GET', '/api/psychoanalyzer-config'],
    ['POST', '/api/persona/generator/reset-persona'],
    ['POST', '/api/persona/generator/purge-sessions'],
    ['GET', '/api/server-info'],
    ['GET', '/api/addons'],
    ['GET', '/api/remote-server/health'],
    ['POST', '/api/remote-server/test'],
    ['POST', '/api/remote-server/connect'],
    ['DELETE', '/api/remote-server/disconnect'],
    ['POST', '/api/kokoro-server'],
    ['POST', '/api/whisper-server'],
    ['POST', '/api/llm/chat'],
    ['GET', '/api/gpu-status'],
    ['GET', '/api/system/gpu-info'],
    ['GET', '/api/training-models'],
    ['GET', '/api/training-data'],
    ['GET', '/api/training/dataset-stats'],
    ['GET', '/api/training/stream'],
    ['GET', '/api/environment-training'],
    ['POST', '/api/environment-training/review'],
    ['GET', '/api/big-brother-config'],
    ['POST', '/api/big-brother-config'],
    ['GET', '/api/big-brother-status'],
    ['POST', '/api/big-brother-status'],
    ['GET', '/api/llm-backend/config'],
    ['PUT', '/api/llm-backend/config'],
    ['POST', '/api/llm-backend/ollama'],
    ['GET', '/api/runpod/config'],
    ['POST', '/api/runpod/validate'],
    ['GET', '/api/agency/desires'],
    ['POST', '/api/agency/desires'],
    ['GET', '/api/agency/config'],
    ['PUT', '/api/agency/config'],
    ['GET', '/api/agency/metrics'],
    ['GET', '/api/agency/plans'],
    ['GET', '/api/agency/scratchpad'],
    ['POST', '/api/agency/desires/d1/generate-plan-stream'],
    ['POST', '/api/agency/desires/d1/run-stream'],
    ['POST', '/api/agency/desires/d1/outcome-review-stream'],
    ['GET', '/api/environment-bridge/status'],
    ['GET', '/api/environment-bridge/diagnostics/media'],
    ['GET', '/api/executions/exec-1/frames/frame-1'],
  ] as const) {
    assert.equal((await routeRequest({ method, path: endpoint, body: {}, user: unauthUser })).status, 401, `${method} ${endpoint} unauth`);
    assert.equal((await routeRequest({ method, path: endpoint, body: {}, user: guestAuth })).status, 403, `${method} ${endpoint} guest`);
    assert.equal((await routeRequest({ method, path: endpoint, body: {}, user: stdAuth })).status, 403, `${method} ${endpoint} standard`);
  }

  // Case-insensitive request boundary header lookup (Title-Case Host / Origin)
  const prevExposure = process.env.MH_EXPOSURE_MODE;
  delete process.env.MH_EXPOSURE_MODE;
  try {
    const titleHostRes = await routeRequest({
      method: 'GET',
      path: '/api/app-info',
      headers: { Host: 'evil.example:4321' },
      user: unauthUser,
    });
    assert.equal(titleHostRes.status, 403, 'Title-Case Host header must be enforced in local mode');

    const titleOriginRes = await routeRequest({
      method: 'POST',
      path: '/api/tasks',
      headers: { Host: 'localhost:4321', Origin: 'https://evil.example' },
      body: { title: 'blocked' },
      user: { ...user, isAuthenticated: true },
    });
    assert.equal(titleOriginRes.status, 403, 'Title-Case Origin header must be enforced on mutating routes');
  } finally {
    if (prevExposure !== undefined) process.env.MH_EXPOSURE_MODE = prevExposure;
  }
});
