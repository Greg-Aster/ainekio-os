import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-code-review-'));
process.env.METAHUMAN_ROOT = root;
globalThis.fetch = async () => { throw new Error('Code review tests prohibit network'); };
const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const router = await import('../model-router.js');
let planningCalls = 0;
let terminalCalls = 0;
let failTerminal = false;
let reply = '';
let terminalPrompt = '';
const modelMock = mock.module('../model-router.js', { namedExports: { ...router,
  callLLM: async (request: any) => { planningCalls++; assert.equal(request.role, 'coder'); assert.equal(request.options.toolAccess, 'read-only'); return { content: 'Investigate the supplied issue and return the required report.' }; },
} });
const terminal = await import('../terminal/client.js');
const terminalMock = mock.module('../terminal/client.js', { namedExports: { ...terminal,
  executeBigBrotherTool: async (request: any) => {
    terminalCalls++;
    terminalPrompt = request.prompt;
    assert.ok(request.codeReview.issueIds.length);
    if (failTerminal) throw new Error('Fixture Codex failure');
    return { success: true, output: reply, metadata: { repairAuthorization: { canRepair: false } } };
  },
} });
const { createUser } = await import('../users.js');
const { getProfilePaths } = await import('../path-builder.js');
const { withUserContext } = await import('../context.js');
const { runGraph } = await import('../graph-runtime.js');
const { loadGraphForMode } = await import('../graph-streaming.js');
const { loadBufferForUser } = await import('../conversation-buffer.js');
const { recordSystemError, getTicket, getPendingTechnicalTickets } = await import('./index.js');
const { systemCodeReviewAuthorization } = await import('./code-review.js');
const { prepareCodeReviewResult } = await import('../nodes/active-operator/help-ticket-review.node.js');
const { SYSTEM_CODE_REVIEW_TERMINAL_PROMPT } = await import('./code-review-prompts.js');
const username = 'review-owner';
createUser(username, 'fixture-password-only', 'owner');
const profile = getProfilePaths(username);
fs.mkdirSync(path.dirname(profile.voiceConfig), { recursive: true });
fs.writeFileSync(profile.voiceConfig, JSON.stringify({ tts: { speechDisabled: true } }));
fs.mkdirSync(path.join(root, 'etc/cognitive-graphs'), { recursive: true });
fs.copyFileSync(new URL('../../../../etc/cognitive-graphs/system-code-review-mode.json', import.meta.url), path.join(root, 'etc/cognitive-graphs/system-code-review-mode.json'));
after(() => { terminalMock.restore(); modelMock.restore(); eventBus.disconnect(); fs.rmSync(root, { recursive: true, force: true }); });
const issue = (eventId: string) => recordSystemError(username, { source: 'chat', eventId, message: 'Fixture failure', occurredAt: new Date().toISOString() });
const outcome = (id: string) => ({ id, outcome: 'unresolved', diagnosis: 'The source fixture is faulty.', solution: 'Correct its producer.',
  changedFiles: [], validation: ['Read the fixture.'], evidence: ['Original error receipt.'], remainingWork: 'Source repair needs authorization.' });
const context = { username, userId: username, cognitiveMode: 'agent', allowMemoryWrites: true, recordPersonaMemory: true };

test('existing trust policy controls source repair while every level permits diagnosis', () => {
  for (const trustLevel of ['observe', 'suggest', 'supervised_auto', 'bounded_auto', 'adaptive_auto']) {
    fs.mkdirSync(profile.persona, { recursive: true });
    fs.writeFileSync(path.join(profile.persona, 'decision-rules.json'), JSON.stringify({ trustLevel }));
    assert.deepEqual(systemCodeReviewAuthorization(username), {
      trustLevel,
      approval: trustLevel === 'observe' ? 'observe_only' : trustLevel === 'adaptive_auto' ? 'auto_approve' : 'require_approval',
      canRepair: trustLevel === 'adaptive_auto',
      access: trustLevel === 'adaptive_auto' ? 'repair' : 'read-only',
    });
  }
  fs.writeFileSync(path.join(profile.persona, 'decision-rules.json'), JSON.stringify({ trustLevel: 'observe' }));
});

test('H4: code review delegates trust reading to canonical loadTrustLevel and defaults unreadable/unsupported policies to observe', () => {
  const file = path.join(profile.persona, 'decision-rules.json');
  const observed = { trustLevel: 'observe', approval: 'observe_only', canRepair: false, access: 'read-only' };
  try {
    fs.rmSync(file);
    assert.deepEqual(systemCodeReviewAuthorization(username), observed);
    fs.writeFileSync(file, 'malformed rules');
    assert.deepEqual(systemCodeReviewAuthorization(username), observed);
    for (const trustLevel of [undefined, 'unsupported']) {
      fs.writeFileSync(file, JSON.stringify({ trustLevel }));
      assert.deepEqual(systemCodeReviewAuthorization(username), observed);
    }
    fs.writeFileSync(file, JSON.stringify({ trust_level: 'adaptive_auto' }));
    assert.deepEqual(systemCodeReviewAuthorization(username), {
      trustLevel: 'adaptive_auto', approval: 'auto_approve', canRepair: true, access: 'repair',
    });
  } finally { fs.writeFileSync(file, JSON.stringify({ trustLevel: 'observe' })); }
});

test('real workflow preserves an unfixed diagnosis in conversation and Persona Memory before recording ticket outcome', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const ticket = issue('first');
    reply = JSON.stringify({ report: 'Diagnosis completed. The repair remains proposed.', issues: [outcome(ticket.id)] });
    const { graph } = await loadGraphForMode('system-code-review', username);
    const state = await runGraph({ graph, context: { ...context, codeReview: { issueIds: [ticket.id] } } });
    assert.equal(state.status, 'completed', state.error?.message);
    assert.equal(planningCalls, 1);
    assert.equal(terminalCalls, 1);
    const saved = getTicket(username, ticket.id)!;
    assert.equal(saved.status, 'needs_fix');
    assert.ok(saved.lastCodeReview?.memoryEventId);
    assert.ok(fs.existsSync(saved.lastCodeReview!.memoryPath!));
    const buffer = loadBufferForUser(username, 'conversation').messages;
    assert.equal(buffer.length, 1, 'An autonomous review must not fabricate a user message');
    assert.equal(buffer[0].content, JSON.parse(reply).report);
    assert.equal(buffer[0].meta.speaker, 'System Code Review');
    await runGraph({ graph, context: { ...context, codeReview: { issueIds: [ticket.id] } }, executionId: state.executionId });
    assert.equal(terminalCalls, 1, 'Resuming delivery must not repeat investigation');
    assert.equal(getTicket(username, ticket.id)!.history.filter(entry => entry.action === 'system_code_review').length, 1);
  });
});

test('provider failure still saves an error report and leaves the issue unresolved', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const ticket = issue('provider-failure');
    failTerminal = true;
    try {
      const { graph } = await loadGraphForMode('system-code-review', username);
      const state = await runGraph({ graph, context: { ...context, codeReview: { issueIds: [ticket.id] } } });
      assert.equal(state.status, 'completed', state.error?.message);
      assert.equal(state.nodes.get('record')?.outputs?.failed, true);
      assert.match(loadBufferForUser(username, 'conversation').messages.at(-1)!.content, /Fixture Codex failure/);
      assert.equal(getTicket(username, ticket.id)!.status, 'investigating');
      assert.ok(getTicket(username, ticket.id)!.lastCodeReview?.memoryEventId);
    } finally { failTerminal = false; }
  });
});

test('report-only recovery never calls models or Codex, and an empty issue set skips both', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const ticket = issue('planning-failure');
    const before = [planningCalls, terminalCalls];
    const { graph } = await loadGraphForMode('system-code-review', username);
    const state = await runGraph({ graph, context: { ...context, codeReview: { issueIds: [ticket.id], reportOnly: true,
      reviewExecutionId: 'failed-planning-execution', error: 'Planning provider is unavailable' } } });
    assert.equal(state.status, 'completed', state.error?.message);
    assert.deepEqual([planningCalls, terminalCalls], before);
    assert.equal(getTicket(username, ticket.id)!.lastCodeReview?.executionId, 'failed-planning-execution');
    const empty = await runGraph({ graph, context: { ...context, codeReview: { issueIds: [] } } });
    assert.equal(empty.status, 'completed', empty.error?.message);
    assert.deepEqual([planningCalls, terminalCalls], before);
  });
});

test('resolution needs evidence; read-only changes and malformed reports remain explicit failures', () => {
  const ticket = issue('resolution');
  const review = { issues: [ticket], executionId: 'resolution-review' };
  const fixed = { ...outcome(ticket.id), outcome: 'resolved' };
  assert.equal(prepareCodeReviewResult(review, { result: JSON.stringify({ report: 'Already corrected, verified.', issues: [fixed] }) }).failed, false);
  assert.equal(prepareCodeReviewResult(review, { result: JSON.stringify({ report: 'No evidence', issues: [{ ...fixed, validation: [] }] }) }).failed, true);
  assert.equal(prepareCodeReviewResult(review, { result: 'not json' }).issues[0].outcome, 'unresolved');
  for (const field of ['changedFiles', 'validation', 'evidence']) {
    const malformed = { ...outcome(ticket.id), [field]: 'Read-only investigation.' };
    const prepared = prepareCodeReviewResult(review, { result: JSON.stringify({ report: 'Diagnosis completed.', issues: [malformed] }) });
    assert.equal(prepared.failed, true, `${field} must remain an array of strings`);
  }
  assert.equal(prepareCodeReviewResult(review, { repairAuthorization: { canRepair: false },
    result: JSON.stringify({ report: 'Edited', issues: [{ ...fixed, changedFiles: ['source.ts'] }] }) }).failed, true);
  assert.ok(getPendingTechnicalTickets(username).some(item => item.id === ticket.id));
});

test('a verified resolution is retained in conversation and memory and leaves pending review work', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const ticket = issue('verified-resolution');
    reply = JSON.stringify({ report: 'The existing correction was verified against the original failure.',
      issues: [{ ...outcome(ticket.id), outcome: 'resolved', remainingWork: '' }] });
    const { graph } = await loadGraphForMode('system-code-review', username);
    const state = await runGraph({ graph, context: { ...context, codeReview: { issueIds: [ticket.id] } } });
    assert.equal(state.status, 'completed', state.error?.message);
    const saved = getTicket(username, ticket.id)!;
    assert.equal(saved.status, 'resolved');
    assert.equal(saved.resolution?.resolvedBy, 'system_code_review');
    assert.ok(fs.existsSync(saved.lastCodeReview!.memoryPath!));
    assert.equal(loadBufferForUser(username, 'conversation').messages.at(-1)!.content, JSON.parse(reply).report);
    assert.ok(!getPendingTechnicalTickets(username).some(item => item.id === ticket.id));
  });
});

test('chat error transport records one real issue and its System Buffer evidence across repeat delivery', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const { handleSystemError } = await import('../api/handlers/system-error.js');
    const request = { method: 'POST', path: '/api/system-error', user: { username, userId: username, role: 'owner', isAuthenticated: true },
      body: { eventId: 'browser-error', message: 'Original browser failure', stack: 'Original stack', sessionId: 'browser-session' } } as const;
    const first = await handleSystemError(request);
    const second = await handleSystemError(request);
    assert.equal(first.status, 200);
    assert.deepEqual(first.data, second.data);
    const ticket = getTicket(username, (first.data as { ticketId: string }).ticketId)!;
    assert.equal(ticket.feedbackRating, undefined);
    assert.equal(ticket.errorEvidence?.stack, 'Original stack');
    assert.equal(loadBufferForUser(username, 'system').messages.filter(entry => entry.meta?.ticketId === ticket.id).length, 1);
  });
});

test('report delivery recovery preserves the original prepared report and never repeats investigation', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const ticket = issue('delivery-failure');
    reply = JSON.stringify({ report: 'Original complete diagnosis for delivery recovery.', issues: [outcome(ticket.id)] });
    const before = [planningCalls, terminalCalls];
    const { graph } = await loadGraphForMode('system-code-review', username);
    const failed = await runGraph({ graph, context: { ...context, recordPersonaMemory: false, codeReview: { issueIds: [ticket.id] } } });
    assert.equal(failed.status, 'failed');
    const prepared = failed.nodes.get('prepare')!.outputs!.prepared;
    assert.equal(getTicket(username, ticket.id)!.lastCodeReview, undefined);
    const recovered = await runGraph({ graph, context: { ...context, codeReview: { issueIds: [ticket.id], reportOnly: true,
      reviewExecutionId: failed.executionId, recoveredPrepared: prepared, error: failed.error?.message } } });
    assert.equal(recovered.status, 'completed', recovered.error?.message);
    assert.deepEqual([planningCalls, terminalCalls], before.map(count => count + 1));
    const reports = loadBufferForUser(username, 'conversation').messages.filter(entry => entry.meta?.reviewExecutionId === failed.executionId);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].content, JSON.parse(reply).report);
    assert.equal(getTicket(username, ticket.id)!.lastCodeReview?.executionId, failed.executionId);
  });
});

test('Active Operator receives the registered coding operation and unresolved issue evidence when explicitly enabled', async () => {
  fs.mkdirSync(path.join(root, 'brain/agents/system-code-review'), { recursive: true });
  fs.writeFileSync(path.join(root, 'brain/agents/system-code-review/cli.ts'), 'export {};');
  const agentsPath = path.join(root, 'etc/agents.json');
  fs.copyFileSync(new URL('../../../../etc/agents.json', import.meta.url), agentsPath);
  const shippedAgents = JSON.parse(fs.readFileSync(agentsPath, 'utf8'));
  assert.equal(shippedAgents.agents['system-code-review']?.enabled, false);
  const shippedReviewGraph = JSON.parse(fs.readFileSync(new URL('../../../../etc/cognitive-graphs/system-code-review-mode.json', import.meta.url), 'utf8'));
  assert.equal(shippedReviewGraph.nodes.some((node: any) => node.data?.nodeType === 'tts'), false);
  const { DEFAULT_ROBOT_AUTONOMY_TASK_IDS } = await import('../nodes/robot-operator/autonomy-task-options.js');
  assert.equal((DEFAULT_ROBOT_AUTONOMY_TASK_IDS as readonly string[]).includes('system-code-review'), false);
  assert.equal((DEFAULT_ROBOT_AUTONOMY_TASK_IDS as readonly string[]).includes('sleep-workflow'), false);
  shippedAgents.agents['system-code-review'].enabled = true;
  fs.writeFileSync(agentsPath, JSON.stringify(shippedAgents, null, 2));
  const { robotAutonomyTaskCatalogNode } = await import('../nodes/robot-operator/task-catalog.node.js');
  const pending = issue('operator-visible');
  const result = await robotAutonomyTaskCatalogNode.execute!({}, { username }, { taskIds: ['system-code-review'], includeActivityHistory: false });
  assert.equal(result.tasks[0]?.id, 'system-code-review');
  assert.ok(result.activationState.systemIssues.some((item: any) => item.id === pending.id));
  const { nodeRegistry } = await import('../nodes/index.js');
  const contextNode = nodeRegistry.get('robot_autonomy_controller_context')!;
  const selection = await contextNode.execute!({ activationState: result.activationState }, { username }, { contextPurpose: 'selection' });
  const parsedSelection = JSON.parse(selection.request);
  assert.equal(parsedSelection.systemIssues.count, result.activationState.systemIssues.length);
  assert.equal(parsedSelection.systemIssues.highestPriority, result.activationState.systemIssues[0]?.priority ?? null);
  assert.equal(selection.request.includes(pending.id), false);
  const assessment = await contextNode.execute!(
    { activationState: result.activationState, instruction: 'Assess operations.', fullInstruction: 'Assess operations.' },
    { username },
    { contextPurpose: 'assessment' },
  );
  const envelope = JSON.parse(assessment.messages[1].content);
  const projected = envelope.activeOperator.systemIssues.find((item: any) => item.id === pending.id);
  assert.ok(projected);
  assert.deepEqual(projected.errorEvidence, pending.errorEvidence);
  assert.equal('history' in projected, false);
});

test('the terminal receives explicit array field types and its multi-issue report retains every outcome', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const primary = issue('typed-report-primary');
    const duplicate = issue('typed-report-duplicate');
    const outcomes = [outcome(primary.id), { ...outcome(duplicate.id), outcome: 'duplicate', duplicateOf: primary.id }];
    reply = JSON.stringify({ report: 'Read-only investigation completed; repair remains proposed.', issues: outcomes });
    const { graph } = await loadGraphForMode('system-code-review', username);
    const state = await runGraph({ graph, context: { ...context, codeReview: { issueIds: [primary.id, duplicate.id] } } });
    assert.equal(state.status, 'completed', state.error?.message);
    assert.match(terminalPrompt, /The changedFiles, validation and evidence fields must be arrays of strings/);
    assert.match(terminalPrompt, /use \[\] when empty, never a plain string/);
    assert.equal(terminalPrompt, SYSTEM_CODE_REVIEW_TERMINAL_PROMPT);
    const prepared = state.nodes.get('prepare')!.outputs!.prepared;
    assert.equal(prepared.failed, false);
    assert.deepEqual(prepared.issues, outcomes);
    assert.equal(getTicket(username, primary.id)!.status, 'needs_fix');
    assert.equal(getTicket(username, duplicate.id)!.status, 'duplicate');
    assert.equal(getTicket(username, duplicate.id)!.duplicateOf, primary.id);
    assert.equal(loadBufferForUser(username, 'conversation').messages.at(-1)!.content, JSON.parse(reply).report);
    assert.ok(fs.existsSync(getTicket(username, duplicate.id)!.lastCodeReview!.memoryPath!));
  });
});

test('AES-256 encrypted profiles decrypt trust policy and buffer issues when unlocked and fail closed when locked', async t => {
  const { registerProfileStorageConfigGetter } = await import('../path-builder.js');
  const { getProfileStorageConfig, updateProfileStorage } = await import('../users.js');
  const { initializeEncryption, lockProfile, unlockProfile } = await import('../encryption.js');
  const { storageClient } = await import('../storage-client.js');
  const { writeBufferEntry } = await import('../conversation-buffer.js');
  const { collectSystemReviewIssues } = await import('./code-review.js');

  registerProfileStorageConfigGetter(getProfileStorageConfig);
  const encUsername = 'enc-review-owner';
  const encPassword = 'code-review-aes-pass';
  const encUser = createUser(encUsername, 'login-pass-only', 'standard');
  const encRoot = path.join(root, 'profiles', encUsername);
  fs.mkdirSync(encRoot, { recursive: true });
  initializeEncryption(encRoot, encPassword);
  updateProfileStorage(encUser.id, {
    path: encRoot,
    type: 'encrypted',
    encryption: { type: 'aes256', unlocked: true },
  });
  t.after(() => lockProfile(encRoot));

  const writeRules = storageClient.writeSync({
    username: encUsername,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'decision-rules.json',
    data: JSON.stringify({ trustLevel: 'adaptive_auto' }),
    encoding: 'utf8',
  });
  assert.equal(writeRules.success, true, writeRules.error);
  assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'decision-rules.json')), false);
  assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'decision-rules.json.enc')), true);

  assert.deepEqual(systemCodeReviewAuthorization(encUsername), {
    trustLevel: 'adaptive_auto',
    approval: 'auto_approve',
    canRepair: true,
    access: 'repair',
  });

  const wroteError = await writeBufferEntry(encUsername, 'system', {
    role: 'system',
    content: 'Encrypted buffer failure',
    meta: { severity: 'error', source: 'encrypted-test', submissionId: 'enc-err-1' },
  });
  assert.equal(wroteError, true);
  assert.equal(fs.existsSync(path.join(encRoot, 'state', 'conversation-buffer-system.json')), false);
  assert.equal(fs.existsSync(path.join(encRoot, 'state', 'conversation-buffer-system.json.enc')), true);

  const unlockedIssues = collectSystemReviewIssues(encUsername, { persist: false });
  assert.equal(unlockedIssues.some(item => item.errorEvidence?.eventId === 'enc-err-1'), true);

  lockProfile(encRoot);
  assert.deepEqual(systemCodeReviewAuthorization(encUsername), {
    trustLevel: 'observe',
    approval: 'observe_only',
    canRepair: false,
    access: 'read-only',
  });
  assert.deepEqual(collectSystemReviewIssues(encUsername, { persist: false }), []);

  assert.equal(unlockProfile(encRoot, encPassword), true);
  assert.deepEqual(systemCodeReviewAuthorization(encUsername), {
    trustLevel: 'adaptive_auto',
    approval: 'auto_approve',
    canRepair: true,
    access: 'repair',
  });
  assert.equal(
    collectSystemReviewIssues(encUsername, { persist: false }).some(item => item.errorEvidence?.eventId === 'enc-err-1'),
    true,
  );
});

test('verifyImmutableOracleBoundary enforces immutable judge paths and blocks traversal while allowing maintained source fixes', async () => {
  const { IMMUTABLE_ORACLE_PATHS, verifyImmutableOracleBoundary } = await import('./code-review.js');
  assert.ok(IMMUTABLE_ORACLE_PATHS.includes('tests/qualification/'));
  assert.ok(IMMUTABLE_ORACLE_PATHS.includes('scripts/check-architecture.ts'));
  assert.ok(IMMUTABLE_ORACLE_PATHS.includes('eval_tasks.json'));

  const allowed = verifyImmutableOracleBoundary([
    'packages/core/src/help-tickets/code-review.ts',
    'brain/agents/system-code-review/core.ts',
    'packages/core/src/terminal/runtime.ts',
  ]);
  assert.equal(allowed.allowed, true);
  assert.deepEqual(allowed.violations, []);

  const forbidden = [
    'tests/qualification/autonomy-and-architecture-gate.spec.ts',
    'tests/qualification/nested/new-gate.spec.ts',
    './scripts/check-architecture.ts',
    'scripts/maintained-source-policy.ts',
    'docs/technical/architecture-guardrail-baseline.json',
    'docs/technical/qualification-lock.json',
    'brain/training/environment-action-selector/specialist-evaluation.jsonl',
    'eval_tasks.json',
    'benchmarks/sub/eval_tasks.json',
    '../outside-repo.ts',
  ];
  for (const target of forbidden) {
    const res = verifyImmutableOracleBoundary([target]);
    assert.equal(res.allowed, false, `Expected immutable oracle boundary to reject ${target}`);
    assert.ok(res.violations.length >= 1, `Expected violation entry for ${target}`);
  }
});

test('verifyNoSecretsInPatch rejects leaked credentials, permits clean TypeScript and secret-removal diffs, and scrubSecretsText redacts deterministically', async () => {
  const { scrubSecretsText, verifyNoSecretsInPatch } = await import('./code-review.js');

  const cleanPatch = [
    'diff --git a/packages/core/src/example.ts b/packages/core/src/example.ts',
    '--- a/packages/core/src/example.ts',
    '+++ b/packages/core/src/example.ts',
    '@@ -1,2 +1,2 @@',
    '-export const value = 1;',
    '+export const value = 2;',
  ].join('\n');
  assert.deepEqual(verifyNoSecretsInPatch(cleanPatch), { clean: true, findings: [] });

  const syntheticSk = `sk-${'A1b2C3d4E5f6G7h8I9j0K1l2'}`;
  const syntheticGoogle = `AIzaSy${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q'}`;
  const syntheticRunpod = `rpa_${'A1b2C3d4E5f6G7h8I9j0K1l2'}`;
  const syntheticGithub = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2'}`;

  for (const leak of [syntheticSk, syntheticGoogle, syntheticRunpod, syntheticGithub]) {
    const leakyPatch = [
      'diff --git a/packages/core/src/example.ts b/packages/core/src/example.ts',
      '--- a/packages/core/src/example.ts',
      '+++ b/packages/core/src/example.ts',
      '@@ -1 +1,2 @@',
      ' export const ok = true;',
      `+export const leaked = "${leak}";`,
    ].join('\n');
    const check = verifyNoSecretsInPatch(leakyPatch);
    assert.equal(check.clean, false, `Expected secret scan to reject ${leak.slice(0, 6)}...`);
    assert.ok(check.findings.length >= 1);
    assert.equal(JSON.stringify(check).includes(leak), false, 'Findings must never echo raw secret values');
  }

  // A patch that only removes an accidentally committed secret must remain allowed
  const removalPatch = [
    'diff --git a/packages/core/src/example.ts b/packages/core/src/example.ts',
    '--- a/packages/core/src/example.ts',
    '+++ b/packages/core/src/example.ts',
    '@@ -1 +1 @@',
    `-export const leaked = "${syntheticSk}";`,
    '+export const leaked = process.env.API_KEY ?? "";',
  ].join('\n');
  assert.deepEqual(verifyNoSecretsInPatch(removalPatch), { clean: true, findings: [] });

  // scrubSecretsText redacts all credentials so post-scrub verification passes
  const scrubbed = scrubSecretsText(`keys: ${syntheticSk} ${syntheticGoogle} ${syntheticRunpod} ${syntheticGithub}`);
  assert.equal(verifyNoSecretsInPatch(scrubbed).clean, true);
  assert.equal(scrubbed.includes(syntheticSk), false);
  assert.equal(scrubbed.includes(syntheticGoogle), false);
});

test('disposable git worktree sandbox applies verified repairs, harvests episodes, and discards failed/tampered/leaky worktrees without mutating main repo', async t => {
  const { execFileSync } = await import('node:child_process');
  const {
    verifyAndHarvestWorktreeRepair,
    withDisposableCodeReviewWorktree,
  } = await import('./code-review.js');

  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-code-review-git-'));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' });
  git('init');
  git('config', 'user.email', 'test@metahuman.local');
  git('config', 'user.name', 'MetaHuman Test');

  fs.mkdirSync(path.join(repoDir, 'packages/core/src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'tests/qualification'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'packages/core/src/math.ts'), 'export const add = (a: number, b: number) => a - b;\n');
  fs.writeFileSync(path.join(repoDir, 'tests/qualification/gate.spec.ts'), 'export const locked = true;\n');
  git('add', '.');
  git('commit', '-m', 'initial');

  const passGate = [{ name: 'unit-pass', command: process.execPath, args: ['-e', 'process.exit(0)'] }];
  const failGate = [{ name: 'unit-fail', command: process.execPath, args: ['-e', 'console.error("gate failed"); process.exit(1)'] }];
  const episodeFile = path.join(profile.memory, 'training', 'coding', 'verified-episodes.jsonl');
  fs.rmSync(episodeFile, { force: true });

  // 1. Failing verification gate discards worktree and leaves main repo untouched
  let failedWorktreePath = '';
  const failedResult = await withDisposableCodeReviewWorktree(repoDir, 'exec-gate-fail', async wtPath => {
    failedWorktreePath = wtPath;
    fs.writeFileSync(path.join(wtPath, 'packages/core/src/math.ts'), 'export const add = (a: number, b: number) => a * b;\n');
    return verifyAndHarvestWorktreeRepair({
      repoRoot: repoDir,
      worktreePath: wtPath,
      executionId: 'exec-gate-fail',
      username,
      issueIds: ['issue-gate-fail'],
      request: 'Fix add()',
      agentOutput: '{"report":"Tried multiplying"}',
      verificationGates: failGate,
    });
  });
  assert.equal(failedResult.rejected, true);
  assert.equal(failedResult.rejectionStage, 'verification_gate');
  assert.equal(failedResult.applied, false);
  assert.equal(fs.existsSync(failedWorktreePath), false, 'Worktree must be removed after gate failure');
  assert.equal(
    fs.readFileSync(path.join(repoDir, 'packages/core/src/math.ts'), 'utf8'),
    'export const add = (a: number, b: number) => a - b;\n',
    'Main repo must stay untouched on gate failure',
  );
  assert.equal(fs.existsSync(episodeFile), false, 'Failed gate must not harvest an episode');

  // 2. Immutable oracle violation rejects immediately without running gates or mutating main repo
  let oracleWorktreePath = '';
  const oracleResult = await withDisposableCodeReviewWorktree(repoDir, 'exec-oracle', async wtPath => {
    oracleWorktreePath = wtPath;
    fs.writeFileSync(path.join(wtPath, 'tests/qualification/gate.spec.ts'), 'export const locked = false;\n');
    fs.writeFileSync(path.join(wtPath, 'eval_tasks.json'), '[]\n');
    return verifyAndHarvestWorktreeRepair({
      repoRoot: repoDir,
      worktreePath: wtPath,
      executionId: 'exec-oracle',
      username,
      issueIds: ['issue-oracle'],
      verificationGates: passGate,
    });
  });
  assert.equal(oracleResult.rejected, true);
  assert.equal(oracleResult.rejectionStage, 'immutable_oracle');
  assert.equal(oracleResult.gateResults.length, 0, 'Gates must not run after immutable oracle violation');
  assert.equal(oracleResult.oracleViolations?.length, 2);
  assert.equal(fs.existsSync(oracleWorktreePath), false);
  assert.equal(fs.readFileSync(path.join(repoDir, 'tests/qualification/gate.spec.ts'), 'utf8'), 'export const locked = true;\n');
  assert.equal(fs.existsSync(path.join(repoDir, 'eval_tasks.json')), false);

  // 3. Secret introduced in patch rejects fail-closed and leaves main repo untouched
  const leakedKey = `AIzaSy${'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J'}`;
  const secretResult = await withDisposableCodeReviewWorktree(repoDir, 'exec-secret', async wtPath => {
    fs.writeFileSync(path.join(wtPath, 'packages/core/src/math.ts'), `export const key = "${leakedKey}";\n`);
    return verifyAndHarvestWorktreeRepair({
      repoRoot: repoDir,
      worktreePath: wtPath,
      executionId: 'exec-secret',
      username,
      issueIds: ['issue-secret'],
      verificationGates: passGate,
    });
  });
  assert.equal(secretResult.rejected, true);
  assert.equal(secretResult.rejectionStage, 'secret_scan');
  assert.equal(secretResult.applied, false);
  assert.equal(
    fs.readFileSync(path.join(repoDir, 'packages/core/src/math.ts'), 'utf8'),
    'export const add = (a: number, b: number) => a - b;\n',
  );

  // 4. Passing verified repair (modified tracked file + new untracked file) applies cleanly and harvests episode
  let passWorktreePath = '';
  const passResult = await withDisposableCodeReviewWorktree(repoDir, 'exec-pass-1', async wtPath => {
    passWorktreePath = wtPath;
    fs.writeFileSync(path.join(wtPath, 'packages/core/src/math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
    fs.writeFileSync(path.join(wtPath, 'packages/core/src/math-helper.ts'), 'export const identity = <T>(x: T) => x;\n');
    // Main repo must remain unmodified while worktree agent is still running
    assert.equal(
      fs.readFileSync(path.join(repoDir, 'packages/core/src/math.ts'), 'utf8'),
      'export const add = (a: number, b: number) => a - b;\n',
    );
    return verifyAndHarvestWorktreeRepair({
      repoRoot: repoDir,
      worktreePath: wtPath,
      executionId: 'exec-pass-1',
      username,
      issueIds: ['issue-pass-1'],
      provider: 'qwen-code',
      model: 'qwen4-35b-a3b',
      request: `Fix add() (note: ignore stray ${leakedKey})`,
      agentOutput: '{"report":"Fixed add() operator"}',
      verificationGates: passGate,
    });
  });
  assert.equal(passResult.allowed, true);
  assert.equal(passResult.rejected, false);
  assert.equal(passResult.applied, true);
  assert.equal(passResult.patchSavedForCleanApply, false);
  assert.deepEqual(passResult.changedFiles, ['packages/core/src/math-helper.ts', 'packages/core/src/math.ts']);
  assert.equal(fs.existsSync(passWorktreePath), false, 'Worktree directory must be removed in finally');
  assert.equal(
    fs.readFileSync(path.join(repoDir, 'packages/core/src/math.ts'), 'utf8'),
    'export const add = (a: number, b: number) => a + b;\n',
  );
  assert.equal(
    fs.readFileSync(path.join(repoDir, 'packages/core/src/math-helper.ts'), 'utf8'),
    'export const identity = <T>(x: T) => x;\n',
  );
  assert.equal(passResult.harvestedEpisodePath, episodeFile);
  const episodes = fs.readFileSync(episodeFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].executionId, 'exec-pass-1');
  assert.equal(episodes[0].applied, true);
  assert.equal(episodes[0].request.includes(leakedKey), false, 'Harvested episode request must be secret-scrubbed');
  assert.match(episodes[0].request, /<REDACTED_GOOGLE_API_KEY>/);

  // 5. Dirty working tree conflict saves clean patch artifact instead of corrupting local edits
  fs.writeFileSync(path.join(repoDir, 'packages/core/src/math.ts'), '// owner uncommitted edit\nexport const add = (a: number, b: number) => a + b + 0;\n');
  const dirtyResult = await withDisposableCodeReviewWorktree(repoDir, 'exec-dirty-1', async wtPath => {
    fs.writeFileSync(path.join(wtPath, 'packages/core/src/math.ts'), 'export const add = (a: number, b: number) => Number(a) + Number(b);\n');
    return verifyAndHarvestWorktreeRepair({
      repoRoot: repoDir,
      worktreePath: wtPath,
      executionId: 'exec-dirty-1',
      username,
      issueIds: ['issue-dirty-1'],
      verificationGates: passGate,
    });
  });
  assert.equal(dirtyResult.allowed, true);
  assert.equal(dirtyResult.applied, false);
  assert.equal(dirtyResult.patchSavedForCleanApply, true);
  assert.ok(dirtyResult.patchPath && fs.existsSync(dirtyResult.patchPath));
  assert.match(
    fs.readFileSync(path.join(repoDir, 'packages/core/src/math.ts'), 'utf8'),
    /owner uncommitted edit/,
    'Conflicting dirty file must remain untouched when patch is saved for clean apply',
  );

  // Verify zero stray git worktrees remain registered
  const wtList = git('worktree', 'list', '--porcelain');
  const wtEntries = wtList.split('\n').filter(line => line.startsWith('worktree '));
  assert.equal(wtEntries.length, 1, `Expected only primary repo in worktree list, got:\n${wtList}`);
});
