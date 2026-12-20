import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { compile } from 'svelte/compiler';
import { writable } from 'svelte/store';
import { readJsonSafe } from '../lib/client/api-config.js';
import { readServerEvents } from '../lib/client/sse';

const componentRequire = createRequire(import.meta.url);
const componentUrl = new URL('./AgencyDashboard.svelte', import.meta.url);
const subDirUrl = new URL('./agency-dashboard/', import.meta.url);
const component = readFileSync(componentUrl, 'utf8');
const subFiles = readdirSync(subDirUrl).sort();
const allSources = [component, ...subFiles.map(name => readFileSync(new URL(name, subDirUrl), 'utf8'))].join('\n');
const allTemplateMarkup = [component, ...subFiles.filter(name => name.endsWith('.svelte')).map(name => readFileSync(new URL(name, subDirUrl), 'utf8'))]
  .map(src => src.split('</script>')[1] || '').join('\n');
const ast = ts.createSourceFile('AgencyDashboard.ts', component.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1], ts.ScriptTarget.Latest, true);
const transpile = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const handlers = ast.statements.filter(ts.isFunctionDeclaration).map(node => node.getText(ast)).join('\n');
const helperGlobals: Record<string, unknown> = {};
for (const node of ast.statements) {
  if (!ts.isImportDeclaration(node) || node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) continue;
  const spec = (node.moduleSpecifier as ts.StringLiteral).text;
  if (!spec.startsWith('./agency-dashboard/') || spec.endsWith('.svelte')) continue;
  const mod = componentRequire(spec);
  const bindings = node.importClause?.namedBindings;
  if (bindings && ts.isNamedImports(bindings)) {
    for (const el of bindings.elements) if (!el.isTypeOnly) helperGlobals[el.name.text] = mod[(el.propertyName ?? el.name).text];
  }
}
function dashboard(extra: Record<string, unknown> = {}) {
  const state = vm.createContext({ ...helperGlobals, AbortController, URLSearchParams, console, readServerEvents, readJsonSafe,
    $isOwner: true,
    streamObservation: new AbortController(), listRead: null, executionRead: null, operationRead: null,
    agentProcessingId: null, processingId: null, agentOperation: null,
    creatingDesire: false, savingAgencyConfig: false, revisingId: null,
    currentLoadingMessage: '', streamingPhase: '', streamingOutput: '', streamingSteps: 0,
    desires: [], metrics: null, summary: null, agencyConfig: null, agencyConfigDirty: false, activationThreshold: null,
    statusFilter: 'open', loading: true, dataError: '', error: '', executionData: {}, expandedCardId: null,
    showScratchpadFor: null, scratchpadOffset: 0,
    scratchpadRead: null, fileRead: null, planListRead: null, planRead: null,
    scratchpadLimit: 10, scratchpadEntries: [], scratchpadFiles: [], scratchpadTotal: 0, scratchpadError: '',
    planVersions: [], planListError: '', planError: '', selectedPlanVersion: null, viewingPlan: null,
    selectedFileName: null, selectedFileContent: null, fileError: '', executionErrors: {},
    setInterval() { throw new Error('Agency must not use timer-driven progress or refresh'); }, ...extra });
  vm.runInContext(transpile(handlers), state);
  return state;
}
const payload = (url: string, label: string) => url.includes('/desires?')
  ? { desires: [{ id: label }] } : url.endsWith('/metrics')
    ? { metrics: { totalGenerated: 1 }, counts: {}, summary: { total: 1 } } : { config: { mode: label } };

test('rapid filter changes discard old reads, preserve settings drafts and expose read failures', async () => {
  const requests: { url: string; signal: AbortSignal; resolve: (response: Response) => void }[] = [];
  const state = dashboard({ apiFetch: (url: string, { signal }: { signal: AbortSignal }) =>
    new Promise<Response>(resolve => requests.push({ url, signal, resolve })) });
  const first = state.loadAll();
  state.statusFilter = 'completed';
  const second = state.loadAll(false);
  assert.equal(requests.length, 6, 'a newer filter must not be suppressed by an elapsed-time throttle');
  assert(requests.slice(0, 3).every(request => request.signal.aborted));
  for (const request of requests.slice(3)) request.resolve(Response.json(payload(request.url, 'new')));
  await second;
  assert.equal(state.desires[0].id, 'new');
  for (const request of requests.slice(0, 3)) request.resolve(Response.json(payload(request.url, 'old')));
  await first;
  assert.equal(state.desires[0].id, 'new', 'a late response must not replace the selected filter');
  state.agencyConfigDirty = true;
  state.agencyConfig = { mode: 'unsaved' };
  const draft = state.loadAll(false);
  for (const request of requests.slice(6)) request.resolve(Response.json(payload(request.url, 'remote')));
  await draft;
  assert.equal(state.agencyConfig.mode, 'unsaved');
  const failed = state.loadAll(false);
  for (const request of requests.slice(9)) request.resolve(Response.json({ error: 'Storage locked' }, { status: 423 }));
  await failed;
  assert.equal(state.dataError, 'Storage locked');
  assert.equal(state.loading, false);
  state.streamObservation.abort();
  await state.loadAll();
  assert.equal(requests.length, 12, 'disposed views must not start more reads');
});

test('planning EOF and error receipts preserve critique drafts and the open card', async () => {
  for (const frames of ['', 'event: error\ndata: {"error":"Planner failed"}\n\n']) {
    const state = dashboard({ critiqueText: { desire: 'Keep critique' }, expandedCardId: 'desire', apiFetch: async () => new Response(frames) });
    let reloads = 0;
    state.loadAll = async () => { reloads++; };
    await state.handleGeneratePlan('desire');
    assert.equal(state.critiqueText.desire, 'Keep critique');
    assert.equal(state.expandedCardId, 'desire');
    assert.match(state.error, frames ? /Planner failed/ : /unconfirmed|outcome|interrupted/i);
    assert.equal(reloads, 0);
  }
});

test('execution HTTP rejection exposes the real error without treating the response as a stream', async () => {
  const state = dashboard({ confirm: () => true, apiFetch: async () => Response.json({ error: 'Desire not executable' }, { status: 409 }) });
  state.loadAll = async () => {};
  await state.handleExecute('desire');
  assert.equal(state.error, 'Desire not executable');
});

test('creation acknowledgement preserves a newer form draft', async () => {
  let reply!: (response: Response) => void;
  const state = dashboard({ newDesire: { title: 'Submitted', description: 'First', reason: '', risk: 'low', goalType: 'one_time', strength: 0.8, status: 'pending', decayRate: 0.03, tags: '' },
    showNewDesire: true, showAdvancedOptions: true, apiFetch: () => new Promise(resolve => { reply = resolve; }) });
  state.loadAll = async () => {};
  const saving = state.handleCreateDesire();
  state.newDesire = { ...state.newDesire, title: 'Newer draft' };
  reply(Response.json({ success: true }));
  await saving;
  assert.equal(state.newDesire.title, 'Newer draft');
  assert.equal(state.showNewDesire, true);
});

test('revision and clarifying-answer acknowledgements do not discard newer drafts', async () => {
  for (const kind of ['revision', 'answers']) {
    let reply!: (response: Response) => void;
    const state = dashboard({ critiqueText: { desire: 'Submitted critique' }, questionAnswers: { desire: { question: 'Submitted answer' } }, revisingId: null,
      apiFetch: () => new Promise(resolve => { reply = resolve; }) });
    state.loadAll = async () => {};
    const saving = kind === 'revision' ? state.handleRevise('desire') : state.handleAnswerQuestions({ id: 'desire', clarifyingQuestions: { questions: [{ id: 'question', required: true }] } });
    if (kind === 'revision') state.critiqueText.desire = 'Newer critique';
    else state.setQuestionAnswer('desire', 'question', 'Newer answer');
    reply(Response.json({ success: true }));
    await saving;
    assert.equal(kind === 'revision' ? state.critiqueText.desire : state.questionAnswers.desire?.question, kind === 'revision' ? 'Newer critique' : 'Newer answer');
  }
});

test('a late scratchpad response cannot replace the currently selected desire', async () => {
  const reads: Array<(response: Response) => void> = [];
  const state = dashboard({ scratchpadLimit: 10, expandedEntryIndex: null, scratchpadEntries: [], scratchpadFiles: [], scratchpadTotal: 0,
    apiFetch: () => new Promise(resolve => reads.push(resolve)) });
  state.showScratchpadFor = 'first';
  const first = state.loadScratchpadEntries('first');
  state.showScratchpadFor = 'second';
  const second = state.loadScratchpadEntries('second');
  reads[1](Response.json({ entries: [{ description: 'Second' }], files: [], total: 1 }));
  await second;
  reads[0](Response.json({ entries: [{ description: 'First' }], files: [], total: 1 }));
  await first;
  assert.equal(state.scratchpadEntries[0].description, 'Second');
});

test('scratchpad and plan catalog failures retain prior evidence and recover through their existing loaders', async () => {
  for (const kind of ['scratchpad', 'plans']) {
    let fail = false;
    const state = dashboard({ apiFetch: async () => fail ? Response.json({ error: 'Evidence unavailable' }, { status: 503 })
      : Response.json(kind === 'scratchpad' ? { entries: [{ description: 'Recorded' }], files: ['record.json'], total: 1 } : { versions: ['v1.json'] }) });
    const load = () => kind === 'scratchpad' ? state.loadScratchpadEntries('desire') : state.loadPlanVersions('desire');
    await load();
    fail = true;
    await load();
    assert.equal(kind === 'scratchpad' ? state.scratchpadError : state.planListError, 'Evidence unavailable');
    assert.equal(kind === 'scratchpad' ? state.scratchpadEntries[0].description : state.planVersions[0], kind === 'scratchpad' ? 'Recorded' : 'v1.json');
    fail = false;
    await load();
    assert.equal(kind === 'scratchpad' ? state.scratchpadError : state.planListError, '');
  }
});

test('file and selected-plan reads cannot overwrite replacements or closed views', async () => {
  for (const kind of ['file', 'plan']) {
    const reads: Array<(response: Response) => void> = [];
    const state = dashboard({ apiFetch: () => new Promise(resolve => reads.push(resolve)) });
    const first = kind === 'file' ? state.loadScratchpadFile('desire', 'one.json') : state.loadPlanVersion('desire', 1);
    const second = kind === 'file' ? state.loadScratchpadFile('desire', 'two.json') : state.loadPlanVersion('desire', 2);
    reads[1](Response.json(kind === 'file' ? { entry: { description: 'Second' } } : { plan: { version: 2 } }));
    await second;
    reads[0](Response.json(kind === 'file' ? { entry: { description: 'First' } } : { plan: { version: 1 } }));
    await first;
    assert.equal(kind === 'file' ? state.selectedFileContent.description : state.viewingPlan.version, kind === 'file' ? 'Second' : 2);
    const closing = kind === 'file' ? state.loadScratchpadFile('desire', 'late.json') : state.loadPlanVersion('desire', 3);
    state.closeScratchpadView();
    reads[2](Response.json(kind === 'file' ? { entry: { description: 'Late' } } : { plan: { version: 3 } }));
    await closing;
    assert.equal(kind === 'file' ? state.selectedFileContent : state.viewingPlan, null);
  }
});

test('reopening a desire retains unsent answers rather than replacing them with persisted answers', () => {
  const state = dashboard({ questionAnswers: { desire: { question: 'Unsent draft' } }, desires: [{ id: 'desire', clarifyingQuestions: {
    questions: [{ id: 'question' }], answers: [{ questionId: 'question', answer: 'Persisted answer' }] } }] });
  state.loadExecutionData = async () => {};
  state.toggleCardExpand('desire');
  state.toggleCardExpand('desire');
  state.toggleCardExpand('desire');
  assert.equal(state.questionAnswers.desire.question, 'Unsent draft');
});

test('planning completion comes from the explicit receipt and leaves unsubmitted critique text alone', async () => {
  const state = dashboard({ critiqueText: { desire: 'Unsubmitted revision draft' }, expandedCardId: 'desire',
    apiFetch: async () => new Response('event: complete\ndata: {"success":true,"awaitingQuestions":true}\n\n') });
  let reloads = 0;
  state.loadAll = async () => { reloads++; };
  await state.handleGeneratePlan('desire');
  assert.equal(state.error, '');
  assert.equal(state.critiqueText.desire, 'Unsubmitted revision draft');
  assert.equal(state.expandedCardId, null);
  assert.equal(reloads, 1);
});

test('threshold status uses acknowledged configuration while newer configuration edits remain drafts', async () => {
  let reply!: (response: Response) => void;
  const state = dashboard({ agencyConfig: { thresholds: { activation: 0.2 } }, agencyConfigDirty: true,
    apiFetch: (url: string, options?: RequestInit) => options?.method === 'PUT' ? new Promise(resolve => { reply = resolve; })
      : Promise.resolve(Response.json(url.endsWith('/config') ? { config: { thresholds: { activation: 0.83 } } } : payload(url, 'loaded'))) });
  await state.loadAll(false);
  assert.equal(state.activationThreshold, 0.83);
  assert.equal(state.agencyConfig.thresholds.activation, 0.2);
  const saving = state.saveAgencySettings();
  state.agencyConfig = { thresholds: { activation: 0.31 } };
  reply(Response.json({ config: { thresholds: { activation: 0.2 } } }));
  await saving;
  assert.equal(state.activationThreshold, 0.2);
  assert.equal(state.agencyConfig.thresholds.activation, 0.31);
  assert.equal(state.agencyConfigDirty, true);
});

test('a superseded progress observer cannot close or reset its replacement', () => {
  const state = dashboard();
  const first = state.beginOperation('first', 'planning', 'Requesting a plan');
  const second = state.beginOperation('second', 'executing', 'Requesting execution');
  assert.equal(first.signal.aborted, true);
  state.finishOperation(first);
  assert.equal(second.signal.aborted, false);
  assert.equal(state.processingId, 'second');
  state.finishOperation(second);
  assert.equal(second.signal.aborted, true);
  assert.equal(state.processingId, null);
  assert.equal(state.currentLoadingMessage, '');
});

test('Agency subscribes to committed changes and reconnects, then releases observation on navigation', async () => {
  const snapshots = writable<any>(null);
  const connections = writable('live');
  let retained = 0;
  const destroy: (() => void)[] = [];
  const requests: string[] = [];
  const state = dashboard({
    $isOwner: true, $coordinatorSnapshot: null, coordinatorSnapshot: snapshots, coordinatorConnection: connections,
    useWorkCoordinator: () => { retained++; return () => retained--; },
    onMount: (start: () => () => void) => destroy.push(start()), onDestroy: (end: () => void) => destroy.push(end),
    apiFetch: async (url: string) => { requests.push(url); return Response.json(payload(url, 'current')); },
  });
  const lifecycle = ast.statements.filter(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && ['onMount', 'onDestroy'].includes(node.expression.expression.getText(ast))).map(node => node.getText(ast)).join('\n');
  vm.runInContext(transpile(lifecycle), state);
  const settled = () => new Promise<void>(resolve => setImmediate(resolve));
  await settled();
  assert.equal(requests.length, 3);
  snapshots.set({ agencyChange: { revision: 'one' } });
  await settled();
  assert.equal(requests.length, 6);
  snapshots.set({ agencyChange: { revision: 'one' } });
  await settled();
  assert.equal(requests.length, 6, 'unrelated queue snapshots must not reload Agency');
  connections.set('reconnecting'); connections.set('live');
  await settled();
  assert.equal(requests.length, 9);
  for (const stop of destroy) stop();
  assert.equal(retained, 0);
  assert.equal(state.streamObservation.signal.aborted, true);
  snapshots.set({ agencyChange: { revision: 'two' } });
  connections.set('reconnecting'); connections.set('live');
  await settled();
  assert.equal(requests.length, 9);
});

test('saving Agency settings preserves edits made while the request is in flight', async () => {
  let reply!: (response: Response) => void;
  const state = dashboard({ agencyConfig: { mode: 'supervised' }, agencyConfigDirty: true,
    savingAgencyConfig: false, apiFetch: () => new Promise<Response>(resolve => { reply = resolve; }) });
  const save = state.saveAgencySettings();
  state.agencyConfig = { mode: 'off' };
  reply(Response.json({ config: { mode: 'supervised' } }));
  await save;
  assert.equal(state.agencyConfig.mode, 'off');
  assert.equal(state.agencyConfigDirty, true);
  assert.equal(state.savingAgencyConfig, false);
});

test('outcome review uses POST + readServerEvents, preserves stream errors without clobbering, and removes EventSource', async () => {
  assert.doesNotMatch(allSources, /\bapiEventSource\b/, 'AgencyDashboard must not import or use GET apiEventSource');
  assert.doesNotMatch(allSources, /\bstreamEventSource\b/, 'dead streamEventSource state must be removed');
  assert.doesNotMatch(allSources, /\.json\(/, 'AgencyDashboard must use readJsonSafe instead of raw .json()');
  assert.doesNotMatch(allSources, /\bsetInterval\b/, 'AgencyDashboard must not use setInterval polling');
  assert.doesNotMatch(allSources, /\{@html\b|innerHTML/, 'AgencyDashboard must not use HTML sinks');

  const requests: Array<{ url: string; method?: string; hasSignal: boolean }> = [];
  let reloads = 0;
  const successState = dashboard({
    apiFetch: async (url: string, init?: RequestInit) => {
      requests.push({ url, method: init?.method, hasSignal: Boolean(init?.signal) });
      return new Response([
        'data: {"type":"phase","phase":"Loading desire..."}\n\n',
        'data: {"type":"log","message":"Queued review task"}\n\n',
        'data: {"type":"result","data":{"outcomeReview":{"verdict":"achieved"}}}\n\n',
        'data: {"type":"done"}\n\n',
      ].join(''));
    },
  });
  successState.loadAll = async () => { reloads++; };
  await successState.handleOutcomeReview('desire-1');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/agency/desires/desire-1/outcome-review-stream');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].hasSignal, true);
  assert.equal(successState.error, '');
  assert.equal(reloads, 1);
  assert.equal(successState.processingId, null);

  // Stream error frame followed by EOF must NOT be clobbered by a generic connection-lost error.
  let errorReloads = 0;
  const errState = dashboard({
    apiFetch: async () => new Response('data: {"type":"error","message":"Outcome verifier rejected"}\n\n'),
  });
  errState.loadAll = async () => { errorReloads++; };
  await errState.handleOutcomeReview('desire-2');
  assert.equal(errState.error, 'Outcome verifier rejected');
  assert.equal(errorReloads, 0);
  assert.equal(errState.processingId, null);

  // Unexpected EOF with neither error nor done reports unconfirmed outcome.
  const eofState = dashboard({ apiFetch: async () => new Response('') });
  eofState.loadAll = async () => { assert.fail('must not reload on unconfirmed EOF'); };
  await eofState.handleOutcomeReview('desire-3');
  assert.match(eofState.error, /unconfirmed|outcome/i);

  // Non-JSON 502 HTTP rejection surfaces HTTP status via readJsonSafe.
  const badGatewayState = dashboard({
    apiFetch: async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
  });
  await badGatewayState.handleOutcomeReview('desire-4');
  assert.match(badGatewayState.error, /502/);
  assert.doesNotMatch(badGatewayState.error, /Unexpected token|JSON/i);
});

test('in-flight guards prevent duplicate creation, concurrent saves/actions, non-JSON crashes, and post-unmount alerts', async () => {
  // Duplicate desire submission blocked while creatingDesire is true.
  let finishCreate!: (res: Response) => void;
  let createCalls = 0;
  const createState = dashboard({
    newDesire: { title: 'Test', description: 'Desc', reason: '', risk: 'low', goalType: 'one_time', strength: 0.8, status: 'pending', decayRate: 0.03, tags: '' },
    showNewDesire: true,
    apiFetch: () => { createCalls++; return new Promise<Response>(resolve => { finishCreate = resolve; }); },
  });
  createState.loadAll = async () => {};
  const firstCreate = createState.handleCreateDesire();
  assert.equal(createState.creatingDesire, true);
  await createState.handleCreateDesire();
  assert.equal(createCalls, 1, 'duplicate create click while in flight must be ignored');
  finishCreate(new Response('<html>502 Bad Gateway</html>', { status: 502 }));
  await firstCreate;
  assert.equal(createState.creatingDesire, false);
  assert.match(createState.error, /502/);

  // Concurrent cross-card actions and saves are rejected while busy.
  let finishApprove!: (res: Response) => void;
  const actionUrls: string[] = [];
  const busyState = dashboard({
    confirm: () => true,
    critiqueText: { b: 'Revise step 1' },
    apiFetch: (url: string) => {
      actionUrls.push(url);
      return new Promise<Response>(resolve => { finishApprove = resolve; });
    },
  });
  busyState.loadAll = async () => {};
  const approving = busyState.handleApprove('a');
  assert.equal(busyState.processingId, 'a');
  await busyState.handleDelete('b');
  await busyState.handleRevise('b');
  await busyState.handlePause('b');
  assert.deepEqual(actionUrls, ['/api/agency/desires/a/approve']);
  finishApprove(new Response('<html>503 Service Unavailable</html>', { status: 503 }));
  await approving;
  assert.equal(busyState.processingId, null);
  assert.match(busyState.error, /503/);

  // Post-unmount abort prevents alert() and state writes after requestCheckin resolves.
  let finishCheckin!: (res: Response) => void;
  let alertCount = 0;
  const unmountState = dashboard({
    alert: () => { alertCount++; },
    apiFetch: () => new Promise<Response>(resolve => { finishCheckin = resolve; }),
  });
  const pendingCheckin = unmountState.requestCheckin('long-goal');
  unmountState.streamObservation.abort();
  finishCheckin(Response.json({ message: 'Queued' }));
  await pendingCheckin;
  assert.equal(alertCount, 0, 'aborted/unmounted view must not call alert()');

  // Non-owner calls to reads & mutations must never hit network.
  let nonOwnerFetches = 0;
  const nonOwnerState = dashboard({
    $isOwner: false,
    confirm: () => true,
    agencyConfig: { mode: 'supervised' },
    newDesire: { title: 'Blocked', description: 'Desc', reason: '', risk: 'low', goalType: 'one_time', strength: 0.8, status: 'pending', decayRate: 0.03, tags: '' },
    apiFetch: async () => { nonOwnerFetches++; return Response.json({ success: true }); },
  });
  await nonOwnerState.loadAll();
  await nonOwnerState.handleCreateDesire();
  await nonOwnerState.saveAgencySettings();
  await nonOwnerState.handleApprove('d1');
  await nonOwnerState.handleOutcomeReview('d1');
  assert.equal(nonOwnerFetches, 0, 'non-owner must not trigger Agency API calls');
});

test('dead minStrength/reinforcementBoost fields are stripped from config payloads, progress widths clamp to 0..100, and non-owners see restricted notice', async () => {
  // Stripping dead decay fields from PUT /api/agency/config payload
  let sentBody = '';
  const saveState = dashboard({
    agencyConfig: {
      mode: 'supervised',
      thresholds: {
        activation: 0.6,
        autoApprove: 0.9,
        decay: { enabled: true, ratePerDay: 0.02, initialStrength: 0.5, minStrength: 0.1, reinforcementBoost: 0.08 },
      },
    },
    apiFetch: async (_url: string, init?: RequestInit) => {
      sentBody = String(init?.body || '');
      return Response.json({ config: JSON.parse(sentBody) });
    },
  });
  await saveState.saveAgencySettings();
  const parsed = JSON.parse(sentBody);
  assert.equal('minStrength' in parsed.thresholds.decay, false, 'minStrength must not be sent');
  assert.equal('reinforcementBoost' in parsed.thresholds.decay, false, 'reinforcementBoost must not be sent');
  assert.equal(parsed.thresholds.decay.ratePerDay, 0.02);
  assert.equal(parsed.thresholds.decay.initialStrength, 0.5);

  // clampPercent bounds
  assert.equal(saveState.clampPercent(-25), 0);
  assert.equal(saveState.clampPercent(0), 0);
  assert.equal(saveState.clampPercent(42), 42);
  assert.equal(saveState.clampPercent(145), 100);
  assert.equal(saveState.clampPercent(Number.NaN), 0);
  assert.equal(saveState.clampPercent(Number.POSITIVE_INFINITY), 0);

  // Template verification via real Svelte SSR compilation
  assert.doesNotMatch(allTemplateMarkup, /minStrength|reinforcementBoost|Minimum strength|Reinforcement boost/, 'dead decay config inputs must be removed from AgencyDashboard.svelte template');
  const { render } = componentRequire('svelte/server');
  function compileSvelteServer(fileUrl: URL, deps: Record<string, unknown>, sourceOverride?: string): any {
    const compiled = compile(sourceOverride ?? readFileSync(fileUrl, 'utf8'), { filename: fileUrl.pathname, generate: 'server' }).js.code;
    const code = ts.transpileModule(compiled, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    const mod = { exports: {} as any };
    const localReq = createRequire(fileUrl);
    const ctx = vm.createContext({
      AbortController, __renderState: deps.__renderState, module: mod, exports: mod.exports,
      require: (id: string) => Object.hasOwn(deps, id) ? deps[id] : (id.startsWith('.') && id.endsWith('.svelte') ? compileSvelteServer(new URL(id, fileUrl), deps) : localReq(id)),
    });
    vm.runInContext(code, ctx);
    return mod.exports;
  }
  function renderAgency(owner: boolean, initialState: Record<string, unknown> = {}) {
    let source = component;
    const match = source.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)!;
    const offset = match.index! + match[0].indexOf('>') + 1;
    const scriptAst = ts.createSourceFile('AgencyDashboard.svelte', match[1], ts.ScriptTarget.Latest, true);
    const edits: Array<{ start: number; end: number; value: string }> = [];
    for (const statement of scriptAst.statements.filter(ts.isVariableStatement)) {
      for (const declaration of statement.declarationList.declarations) {
        const name = declaration.name.getText(scriptAst);
        if (!Object.hasOwn(initialState, name) || !declaration.initializer) continue;
        edits.push({ start: offset + declaration.initializer.getStart(scriptAst), end: offset + declaration.initializer.end, value: `__renderState[${JSON.stringify(name)}]` });
      }
    }
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      source = source.slice(0, edit.start) + edit.value + source.slice(edit.end);
    }
    const deps: Record<string, unknown> = {
      __renderState: initialState,
      svelte: { ...componentRequire('svelte'), onMount() {}, onDestroy() {} },
      'svelte/transition': { slide: () => ({}) },
      '../stores/security-policy': { isOwner: writable(owner) },
      '../lib/client/api-config': { apiFetch() { throw new Error('SSR must not fetch'); }, readJsonSafe },
      '../lib/client/sse': { readServerEvents },
      '../lib/stores/work-coordinator': { coordinatorSnapshot: writable(null), coordinatorConnection: writable('live'), coordinatorError: writable(''), useWorkCoordinator: () => () => {} },
    };
    return render(compileSvelteServer(componentUrl, deps, source).default).body as string;
  }

  const guestHtml = renderAgency(false, { loading: false });
  assert.match(guestHtml, /Agency Access Restricted/);
  assert.doesNotMatch(guestHtml, /Save Agency settings|\+ New Desire/);

  const ownerHtml = renderAgency(true, {
    loading: false,
    desires: [
      { id: 'd-over', title: 'Over', description: 'D', source: 'task', status: 'pending', risk: 'low', strength: 1.45, goalType: 'long_running', milestones: [{ title: 'M1', status: 'in_progress' }], goalProgress: { progressPercent: 180, currentMilestone: 0, completedMilestones: 0, totalMilestones: 1 }, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'd-neg', title: 'Neg', description: 'D', source: 'task', status: 'pending', risk: 'low', strength: -0.3, goalType: 'long_running', milestones: [{ title: 'M1', status: 'pending' }], goalProgress: { progressPercent: -20, currentMilestone: 0, completedMilestones: 0, totalMilestones: 1 }, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    ],
  });
  assert.match(ownerHtml, /width:\s*100%/);
  assert.match(ownerHtml, /width:\s*0%/);
  assert.doesNotMatch(ownerHtml, /width:\s*145%|width:\s*180%|width:\s*-/);
});
