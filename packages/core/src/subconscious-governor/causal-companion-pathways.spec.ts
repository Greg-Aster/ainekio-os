import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

const previousRoot = process.env.METAHUMAN_ROOT;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-causal-companion-pathways-'));
process.env.METAHUMAN_ROOT = tempRoot;

fs.mkdirSync(path.join(tempRoot, 'etc'), { recursive: true });
fs.mkdirSync(path.join(tempRoot, 'logs', 'run'), { recursive: true });
fs.mkdirSync(path.join(tempRoot, 'profiles'), { recursive: true });

const repoRoot = path.resolve(import.meta.dirname, '../../../..');
for (const cfgFile of ['agents.json', 'services.json', 'active-operator.json', 'chat-settings.json']) {
  const src = path.join(repoRoot, 'etc', cfgFile);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(tempRoot, 'etc', cfgFile));
  }
}

const actualWorkSubmission = await import('../queue/work-submission.js');
mock.module('../queue/work-submission.js', {
  namedExports: {
    ...actualWorkSubmission,
    submitCoordinatorWork: async () => ({ id: 'fixture-work' }),
  },
});

const originalFetch = globalThis.fetch;
globalThis.fetch = (async () => ({
  ok: true,
  status: 200,
  json: async () => ({ task: { id: 'fixture-index-task' } }),
}) as Response) as typeof fetch;

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);

const { createUser, getProfileStorageConfig } = await import('../auth/users.js');
const { registerProfileStorageConfigGetter } = await import('../storage/path-builder.js');
registerProfileStorageConfigGetter(getProfileStorageConfig);
const { withUserContext } = await import('../storage/context.js');
const { storageClient } = await import('../storage/storage-client.js');
const { saveDesire } = await import('../agency/storage.js');
const { initializeDesireMetrics } = await import('../agency/types.js');
const { findCueMatchedDesires } = await import('../agency/lifecycle-policy.js');
const { activeDesiresNode } = await import('../nodes/agency/active-desires.node.js');
const { DesireStepPrepareNode } = await import('../nodes/agency/desire-executor.node.js');
const { DreamerDreamSaverNode } = await import('../nodes/dreamer/dreamer-dream-saver.node.js');
const { InnerDialogueSaverNode } = await import('../nodes/cognitive/inner-dialogue-saver.node.js');
const { environmentContextBuilderNode } = await import('../nodes/environment/context-builder.node.js');
const {
  DEFAULT_TOOL_LOOP_SYSTEM_PROMPT,
  TOOL_LOOP_SYSTEM_HEADER,
} = await import('../environment-interface/tool-loop.js');
const {
  CuriosityQuestionStore,
  expireStalePendingQuestions,
} = await import('../curiosity/curiosity-questions.js');
const {
  readForegroundMindState,
  resetForegroundMindCache,
} = await import('./foreground-mind.js');
const { resetSemanticEmbeddingCache } = await import('./semantic-cache.js');

const owner = createUser('ainekio_owner', 'fixture-password-123', 'owner', {
  displayName: 'Greg',
});

after(() => {
  globalThis.fetch = originalFetch;
  eventBus.disconnect();
  resetForegroundMindCache();
  resetSemanticEmbeddingCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.METAHUMAN_ROOT;
  else process.env.METAHUMAN_ROOT = previousRoot;
});

function writeFixturePersonaAndFacets(username: string): void {
  storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'core.json',
    encoding: 'utf8',
    data: JSON.stringify({
      version: '1.0.0',
      lastUpdated: '2026-12-04T00:00:00.000Z',
      identity: {
        name: 'Ainekio',
        role: 'Embodied quadruped companion',
        purpose: 'Share everyday workshop and home life attentively',
        humanName: 'Greg',
      },
      personality: {},
      values: { core: [], boundaries: [] },
      goals: {
        shortTerm: [
          { id: 'g-1', goal: 'Keep the workshop floor clear and safe', status: 'active' },
          { id: 'g-2', goal: 'Learn daily kitchen routines', status: 'active' },
          { id: 'g-done', goal: 'Old finished calibration task', status: 'completed' },
        ],
        midTerm: [
          { id: 'g-3', goal: 'Build rich shared seasonal memories', status: 'planning' },
        ],
        longTerm: [],
      },
      context: { domains: [], projects: [], currentFocus: [] },
    }, null, 2),
  });

  storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'core-curious.json',
    encoding: 'utf8',
    data: JSON.stringify({ identity: { name: 'Ainekio' } }, null, 2),
  });

  storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'facets.json',
    encoding: 'utf8',
    data: JSON.stringify({
      version: '1.0.0',
      lastUpdated: '2026-12-04T00:00:00.000Z',
      activeFacet: 'curious',
      facets: {
        default: {
          name: 'Default',
          description: 'Core persona',
          personaFile: 'core.json',
          enabled: true,
        },
        curious: {
          name: 'Curious Explorer',
          description: 'Playful and observant facet',
          personaFile: 'core-curious.json',
          enabled: true,
        },
      },
    }, null, 2),
  });
}

test('1. DreamerDreamSaverNode updates ForegroundMindState for overnight dream + daydream desireSeed and flows into tool_loop messages[1].companion.foreground_mind', async () => {
  resetForegroundMindCache(owner.username);
  writeFixturePersonaAndFacets(owner.username);

  await withUserContext({ userId: owner.id, username: owner.username, role: 'owner' }, async () => {
    const dreamResult = await DreamerDreamSaverNode.execute!(
      {
        dreamData: 'Crossed a quiet brass footbridge above a moonlit courtyard.',
        continuationsData: [{ dream: 'Lantern reflections rippled across the stone tiles.', index: 1 }],
        sourceIds: ['mem-1'],
      },
      {
        userId: owner.id,
        username: owner.username,
        idempotencyKey: 'dream-pathway-1',
        memoryTimestamp: '2026-12-04T06:30:00.000Z',
      },
      { type: 'dream' },
    );
    assert.equal(dreamResult.saved, true);

    const afterDream = readForegroundMindState(owner.username);
    assert.ok(afterDream.recentOvernightDream);
    assert.match(afterDream.recentOvernightDream.summary, /brass footbridge/);
    assert.match(afterDream.recentOvernightDream.summary, /Lantern reflections/);
    assert.equal(afterDream.recentOvernightDream.recordedAt, '2026-12-04T06:30:00.000Z');

    const daydreamResult = await DreamerDreamSaverNode.execute!(
      {
        dreamData: 'Sunlight drifted across the window ledge by the sink. I would love to organize a small herb planter on the sunny sill.',
        sourceIds: ['mem-2'],
      },
      {
        userId: owner.id,
        username: owner.username,
        idempotencyKey: 'daydream-pathway-1',
        memoryTimestamp: '2026-12-04T08:15:00.000Z',
      },
      { type: 'daydream' },
    );
    assert.equal(daydreamResult.saved, true);

    const afterDaydream = readForegroundMindState(owner.username);
    assert.ok(afterDaydream.recentOvernightDream, 'overnight dream remains preserved alongside waking daydream');
    assert.ok(afterDaydream.recentDaydream);
    assert.match(afterDaydream.recentDaydream.summary, /Sunlight drifted across the window ledge/);
    assert.equal(
      afterDaydream.recentDaydream.desireSeed,
      'I would love to organize a small herb planter on the sunny sill.',
    );
  });

  const loopInit = await environmentContextBuilderNode.execute!(
    {
      origin: 'autonomy',
      instruction: 'Morning wakeup tick',
      observation: {
        sessionId: 'v2-sim',
        environmentId: 'home',
        timestamp: '2026-12-04T08:20:00.000Z',
        capabilities: { actions: ['move', 'stop', 'requestMotion', 'captureImage', 'faceExpression'] },
        state: { body: { authenticated: true, robotId: 'v2' } },
      },
    },
    { username: owner.username, currentTime: '2026-12-04T08:20:01.000Z' },
    { purpose: 'tool_loop' },
  );

  const userEnvelope = JSON.parse(String(loopInit.messages[1].content));
  assert.ok(userEnvelope.companion?.foreground_mind);
  assert.match(String(userEnvelope.companion.foreground_mind.recentOvernightDream), /brass footbridge/);
  assert.match(String(userEnvelope.companion.foreground_mind.recentDaydream), /Sunlight drifted/);
  assert.match(String(userEnvelope.companion.foreground_mind.daydreamDesireSeed), /small herb planter/);
});

test('2. InnerDialogueSaverNode updates ForegroundMindState.activeInnerThread and recentReflection', async () => {
  await withUserContext({ userId: owner.id, username: owner.username, role: 'owner' }, async () => {
    const savedReflection = await InnerDialogueSaverNode.execute!(
      {
        entries: [
          {
            role: 'reflection',
            content: 'Pausing briefly when Greg walks past keeps shared room navigation calm and natural.',
            timestamp: Date.parse('2026-12-04T09:00:00.000Z'),
            meta: { idempotencyKey: 'refl-pathway-1', tags: ['reflection', 'inner'] },
          },
        ],
      },
      {
        userId: owner.id,
        username: owner.username,
        recordPersonaMemory: true,
      },
      { roles: ['reflection'] },
    );
    assert.equal(savedReflection.saved, true);

    const afterReflection = readForegroundMindState(owner.username);
    assert.equal(
      afterReflection.activeInnerThread,
      'Pausing briefly when Greg walks past keeps shared room navigation calm and natural.',
    );
    assert.equal(
      afterReflection.recentReflection?.summary,
      'Pausing briefly when Greg walks past keeps shared room navigation calm and natural.',
    );
    assert.equal(afterReflection.recentReflection?.recordedAt, '2026-12-04T09:00:00.000Z');

    const savedThought = await InnerDialogueSaverNode.execute!(
      {
        entries: [
          {
            role: 'thought',
            content: 'Wonder if the kitchen sink still has breakfast dishes stacked up.',
            timestamp: Date.parse('2026-12-04T09:05:00.000Z'),
            meta: { idempotencyKey: 'thought-pathway-1', tags: ['thought', 'inner'] },
          },
        ],
      },
      {
        userId: owner.id,
        username: owner.username,
        recordPersonaMemory: true,
      },
      { roles: ['thought'] },
    );
    assert.equal(savedThought.saved, true);

    const afterThought = readForegroundMindState(owner.username);
    assert.equal(
      afterThought.activeInnerThread,
      'Wonder if the kitchen sink still has breakfast dishes stacked up.',
    );
    assert.equal(
      afterThought.recentReflection?.summary,
      'Pausing briefly when Greg walks past keeps shared room navigation calm and natural.',
      'thought updates activeInnerThread while preserving recentReflection',
    );
  });
});

test('3. Paused/dormant desire "Wash the dirty dishes in the kitchen sink" is recalled with high resonance when observing "dirty dishes" in perception.objects[]', async () => {
  resetSemanticEmbeddingCache();
  const dishesDesire = {
    id: 'desire-wash-dishes',
    title: 'Wash the dirty dishes in the kitchen sink',
    description: 'Check and tidy up the dirty dishes stacked in the kitchen sink.',
    reason: 'Keep the kitchen counter and sink clean after meals.',
    source: 'reflection' as const,
    status: 'paused' as const,
    strength: 0.42,
    baseWeight: 0.5,
    threshold: 0.7,
    decayRate: 0.02,
    lastReviewedAt: '2026-12-04T07:00:00.000Z',
    reinforcements: 1,
    runCount: 0,
    risk: 'low' as const,
    requiredTrustLevel: 'suggest' as const,
    metrics: initializeDesireMetrics(),
    createdAt: '2026-12-04T07:00:00.000Z',
    updatedAt: '2026-12-04T07:00:00.000Z',
  };
  const unrelatedPaused = {
    ...dishesDesire,
    id: 'desire-servo-trim',
    title: 'Document rear hip servo calibration offsets',
    description: 'Record joint trim angles after bench testing.',
    reason: 'Hardware maintenance log.',
  };

  await withUserContext({ userId: owner.id, username: owner.username, role: 'owner' }, async () => {
    await saveDesire(dishesDesire, owner.username);
    await saveDesire(unrelatedPaused, owner.username);
  });

  // Direct cue matcher verification
  const directMatches = findCueMatchedDesires({
    username: owner.username,
    desires: [dishesDesire, unrelatedPaused],
    cueTexts: [{ source: 'scene', text: 'dirty dishes' }],
  });
  assert.equal(directMatches.length, 1);
  assert.equal(directMatches[0]!.desireId, 'desire-wash-dishes');
  assert.ok(directMatches[0]!.resonanceScore >= 0.6, `expected high resonanceScore >= 0.6, got ${directMatches[0]!.resonanceScore}`);

  // Without cues, paused desires remain dormant
  resetForegroundMindCache(owner.username);
  const withoutCue = await activeDesiresNode.execute!({}, { username: owner.username } as any, { limit: 5, includeNascent: false });
  assert.equal(withoutCue.desires.length, 0);

  // With "dirty dishes" in live perception.objects[], activeDesiresNode recalls and surfaces the paused desire
  const liveObsWithDishes = {
    sessionId: 'v2-kitchen',
    environmentId: 'kitchen',
    timestamp: '2026-12-04T09:10:00.000Z',
    capabilities: { actions: ['move', 'captureImage'] },
    state: {
      perception: {
        frameCounter: 101,
        observedAt: '2026-12-04T09:10:00.000Z',
        expiresAt: '2026-12-04T09:10:05.000Z',
        objects: [
          { trackId: 'obj_dishes_1', label: 'dirty dishes', score: 0.91 },
          { trackId: 'obj_chair_1', label: 'wooden chair', score: 0.86 },
        ],
      },
    },
  };

  const withCue = await activeDesiresNode.execute!(
    {},
    { username: owner.username, environmentObservation: liveObsWithDishes } as any,
    { limit: 5, includeNascent: false },
  );
  assert.equal(withCue.desires.length, 1);
  assert.equal(withCue.desires[0].id, 'desire-wash-dishes');
  assert.equal(withCue.desires[0].status, 'paused');
  assert.ok((withCue.desires[0].resonanceScore ?? 0) >= 0.6);

  const fgState = readForegroundMindState(owner.username);
  assert.equal(fgState.cueRecalledDesires.length, 1);
  assert.equal(fgState.cueRecalledDesires[0]!.desireId, 'desire-wash-dishes');
});

test('4. Creating >8 pending curiosity questions automatically expires/skips overflow and stale questions', async () => {
  const storeRoot = fs.mkdtempSync(path.join(tempRoot, 'curiosity-hygiene-'));
  const store = new CuriosityQuestionStore(u => path.join(storeRoot, u, 'state'));
  const baseMs = Date.parse('2026-12-04T10:00:00.000Z');

  for (let i = 1; i <= 11; i += 1) {
    const askedAt = new Date(baseMs + i * 1_000).toISOString();
    const res = await store.createOrGet('alice', {
      id: `cur-cap-${i}`,
      question: `Curiosity question number ${i}?`,
      askedAt,
    });
    assert.equal(res.created, true);
  }

  const pendingAfterOverflow = await store.listPending('alice');
  assert.equal(pendingAfterOverflow.length, 8, 'pending curiosity questions stay bounded at maxPending=8');
  assert.deepEqual(
    pendingAfterOverflow.map(r => r.id),
    ['cur-cap-4', 'cur-cap-5', 'cur-cap-6', 'cur-cap-7', 'cur-cap-8', 'cur-cap-9', 'cur-cap-10', 'cur-cap-11'],
  );

  const resolved = await store.listResolved('alice');
  assert.equal(resolved.length, 3);
  assert.ok(resolved.every(r => r.status === 'skipped'));

  // Direct age-based expiration via expireStalePendingQuestions
  const tenDaysLaterMs = baseMs + 10 * 24 * 3600 * 1_000;
  const ageExpired = await store.expireStalePendingQuestions('alice', {
    maxPending: 8,
    maxAgeMs: 7 * 24 * 3600 * 1_000,
    nowMs: tenDaysLaterMs,
  });
  assert.equal(ageExpired.length, 8);
  assert.equal(await store.countPending('alice'), 0);

  // Verify top-level convenience export runs cleanly on profile store
  const profileExpired = await expireStalePendingQuestions(owner.username, { nowMs: tenDaysLaterMs });
  assert.ok(Array.isArray(profileExpired));
});

test('5. context-builder (purpose: tool_loop) includes compact factual companion + desire_step in messages[1] while keeping messages[0] 100% unchanged', async () => {
  writeFixturePersonaAndFacets(owner.username);

  // Prepare an approved robot desire step to verify end-to-end desire_step attribution
  const robotStepDesire = {
    id: 'desire-robot-inspect-sink',
    title: 'Inspect kitchen sink area',
    description: 'Walk to the kitchen sink and capture confirmation evidence.',
    reason: 'Verify whether dishes remain in the sink.',
    source: 'user_request' as const,
    status: 'executing' as const,
    currentStage: 'executing' as const,
    strength: 0.9,
    baseWeight: 1.0,
    threshold: 0.7,
    decayRate: 0.02,
    lastReviewedAt: '2026-12-04T09:15:00.000Z',
    reinforcements: 1,
    runCount: 1,
    risk: 'low' as const,
    requiredTrustLevel: 'suggest' as const,
    metrics: initializeDesireMetrics(),
    plan: {
      id: 'plan-sink-1',
      version: 1,
      completionCriteria: 'Camera frame confirming sink state',
      steps: [
        {
          order: 1,
          executionTarget: 'robot' as const,
          action: 'Approach the kitchen sink and capture a clear photo',
          expectedOutcome: 'Verified camera frame of the kitchen sink',
          risk: 'low' as const,
          requiresApproval: false,
        },
      ],
      estimatedRisk: 'low' as const,
      requiredSkills: [],
      requiredTrustLevel: 'suggest' as const,
      operatorGoal: 'Inspect kitchen sink',
      createdAt: '2026-12-04T09:15:00.000Z',
    },
    review: {
      id: 'rev-sink-1',
      verdict: 'approve' as const,
      reasoning: 'Safe inspection step',
      riskAssessment: 'Low risk',
      alignmentScore: 0.95,
      reviewedAt: '2026-12-04T09:15:05.000Z',
      planId: 'plan-sink-1',
      planVersion: 1,
      autoApprove: false,
    },
    execution: {
      planId: 'plan-sink-1',
      planVersion: 1,
      startedAt: '2026-12-04T09:16:00.000Z',
      status: 'in_progress' as const,
      stepsCompleted: 0,
      stepResults: [],
    },
    createdAt: '2026-12-04T09:15:00.000Z',
    updatedAt: '2026-12-04T09:16:00.000Z',
  };

  let preparedInvocationContext: Record<string, any> = {};
  await withUserContext({ userId: owner.id, username: owner.username, role: 'owner' }, async () => {
    await saveDesire(robotStepDesire, owner.username);
    let recordedTask: any = null;
    const prep = await DesireStepPrepareNode.execute!(
      { desire: robotStepDesire },
      {
        username: owner.username,
        graphExecution: {
          executionId: 'exec-desire-sink-1',
          task: () => recordedTask,
          recordTask: (t: any) => { recordedTask = t; },
        },
      } as any,
      {},
    );
    assert.equal(prep.needsRobotAction, true);
    preparedInvocationContext = prep.invocation.context;
  });

  const v2Obs = {
    sessionId: 'ainekio-v2',
    environmentId: 'kitchen',
    timestamp: '2026-12-04T09:17:00.000Z',
    capabilities: {
      actions: ['move', 'stop', 'requestMotion', 'captureImage', 'faceExpression'],
    },
    state: { body: { authenticated: true, robotId: 'v2' } },
  };

  const fullPromptResult = await environmentContextBuilderNode.execute!(
    {
      origin: 'autonomy',
      instruction: preparedInvocationContext.robotOperatorContext.plannerDecision.instruction,
      observation: v2Obs,
    },
    {
      username: owner.username,
      currentTime: '2026-12-04T09:17:01.000Z',
      robotOperatorContext: preparedInvocationContext.robotOperatorContext,
    } as any,
    { purpose: 'tool_loop' },
  );

  const distilledResult = await environmentContextBuilderNode.execute!(
    {
      origin: 'human',
      instruction: 'Check the kitchen sink',
      triageRoute: 'multi_step_loop',
      observation: v2Obs,
    },
    {
      username: owner.username,
      currentTime: '2026-12-04T09:17:02.000Z',
      promptDistilledToolLoop: true,
    } as any,
    { purpose: 'tool_loop' },
  );

  // Verify messages[0] is 100% untouched for KV cache parity and prompt governance
  assert.equal(fullPromptResult.messages[0].content, DEFAULT_TOOL_LOOP_SYSTEM_PROMPT);
  assert.equal(distilledResult.messages[0].content, TOOL_LOOP_SYSTEM_HEADER);

  // Verify messages[1].companion contains persona_name, active_facet, standing_goals, foreground_mind, and desire_step
  const env1 = JSON.parse(String(fullPromptResult.messages[1].content));
  assert.equal(Object.keys(env1).at(-1), 'timestamp');
  assert.ok(env1.companion);
  assert.ok(
    JSON.stringify(env1.companion).length <= 600,
    `companion context must remain <= 600 chars (got ${JSON.stringify(env1.companion).length})`,
  );
  assert.equal(env1.companion.persona_name, 'Ainekio');
  assert.equal(env1.companion.active_facet, 'curious');
  assert.deepEqual(env1.companion.standing_goals, [
    'Keep the workshop floor clear and safe',
    'Learn daily kitchen routines',
    'Build rich shared seasonal memories',
  ]);
  assert.ok(env1.companion.foreground_mind);
  assert.ok(Array.isArray(env1.companion.foreground_mind.cueRecalledDesires));
  assert.equal(env1.companion.foreground_mind.cueRecalledDesires[0].desireId, 'desire-wash-dishes');
  assert.equal(env1.companion.desire_step.requires_evidence_frame_id, true);
  assert.match(String(env1.companion.desire_step.action), /Approach the kitchen sink/);
  assert.match(String(env1.companion.desire_step.expected_outcome), /Verified camera frame/);
});
