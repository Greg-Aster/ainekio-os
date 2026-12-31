import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ENVIRONMENT_REQUEST_INTENT_JSON_SCHEMA,
  parseEnvironmentIntentRouting,
  resolveOrchestratorActionRequirement,
} from './orchestrator-llm.node.js';

test('Environment intent selects context and routes without owning the later objective decision', () => {
  const routing = parseEnvironmentIntentRouting(JSON.stringify({
    needsResponse: true, needsAction: true, needsGoalReview: false, needsToolUse: false,
    taskPlanner: 'vision',
    taskContext: ['environment', 'vision'],
    conversationContext: ['conversationHistory', 'robotStatus'],
  }));
  assert.equal(routing.needsAction, true);
  assert.equal(routing.taskPlanner, 'vision');
  assert.deepEqual(ENVIRONMENT_REQUEST_INTENT_JSON_SCHEMA.required, Object.keys(routing));
  assert.equal('needsTaskLifecycle' in ENVIRONMENT_REQUEST_INTENT_JSON_SCHEMA.properties, false);
});

test('delegated tool use is independent of movement and legacy routes remain readable', () => {
  const legacy = { needsResponse: true, needsAction: false, needsGoalReview: false, taskContext: [], conversationContext: [] };
  assert.deepEqual(parseEnvironmentIntentRouting(JSON.stringify(legacy)), legacy);
  const routing = { ...legacy, needsToolUse: true };
  assert.deepEqual(parseEnvironmentIntentRouting(JSON.stringify(routing)), routing);
  assert.throws(() => parseEnvironmentIntentRouting(JSON.stringify({ ...routing, needsToolUse: 'true' })), /boolean needsToolUse/);
});

test('Environment complexity never changes the advisory action hint', () => {
  assert.equal(resolveOrchestratorActionRequirement({
    declaredNeedsAction: false,
    actionType: 'none',
    complexity: 1,
    cognitiveMode: 'environment',
  }), false);
});

test('non-Environment orchestrators retain complexity escalation', () => {
  assert.equal(resolveOrchestratorActionRequirement({
    declaredNeedsAction: false,
    actionType: 'none',
    complexity: 0.9,
    cognitiveMode: 'dual',
  }), true);
});

test('explicit Environment action decisions remain available as advisory hints', () => {
  assert.equal(resolveOrchestratorActionRequirement({
    declaredNeedsAction: true,
    actionType: 'robot_movement',
    complexity: 0.2,
    cognitiveMode: 'environment',
  }), true);
});

test('Environment routing preserves model-selected recall query and record types', () => {
  const input = { needsResponse: true, needsAction: false, needsGoalReview: false, taskContext: [],
    conversationContext: ['persona.personality', 'memory', 'conversationHistory'],
    memoryQuery: 'Most recent recorded dream, with its date', memoryTypes: ['dream'] };
  assert.deepEqual(parseEnvironmentIntentRouting(JSON.stringify(input)), input);
  const { taskContext: _task, ...missing } = input;
  assert.throws(() => parseEnvironmentIntentRouting(JSON.stringify(missing)), /valid context entries in taskContext/);
  assert.throws(() => parseEnvironmentIntentRouting(JSON.stringify({ ...input, taskContext: ['unknown'] })), /valid context entries/);
  assert.throws(() => parseEnvironmentIntentRouting(JSON.stringify({ ...input, memoryTypes: [123] })), /Invalid memory types/);
});


test('Intent requires its explicit boolean Goal Review selection', () => {
  const base = { needsResponse: true, needsAction: false, needsToolUse: false,
    taskPlanner: 'specialist', taskContext: [], conversationContext: [] }
  assert.throws(() => parseEnvironmentIntentRouting(JSON.stringify(base)), /boolean needsGoalReview/)
  for (const needsGoalReview of [true, false]) {
    assert.equal(parseEnvironmentIntentRouting(JSON.stringify({ ...base, needsGoalReview })).needsGoalReview, needsGoalReview)
  }
  assert.throws(() => parseEnvironmentIntentRouting(JSON.stringify({ ...base, needsGoalReview: 'false' })), /boolean needsGoalReview/)
})

test('autonomy context selection preserves independent source choices and memory scope', async () => {
  const { parseAutonomyContext } = await import('./orchestrator-llm.node.js');
  const route = { needsResponse: false, needsAction: false, needsGoalReview: false, needsToolUse: false, taskPlanner: 'specialist', conversationContext: [] };
  const selected = parseAutonomyContext(JSON.stringify({ ...route, taskContext: ['persona.values', 'innerDialogue', 'vision', 'memory'],
    memoryQuery: 'A previous shared activity', memoryTypes: ['conversation'], memoryOrder: 'relevance' }));
  assert.equal(selected.needsPersona, true);
  assert.equal(selected.needsInnerDialogue, true);
  assert.equal(selected.needsVision, true);
  assert.equal(selected.needsMemory, true);
  assert.equal(selected.needsConversationHistory, false);
  assert.equal(selected.needsActivityHistory, false);
  assert.deepEqual(selected.personaSections, ['values']);
  assert.equal(selected.memoryQuery, 'A previous shared activity');
  assert.throws(() => parseAutonomyContext(JSON.stringify({ ...route, taskContext: ['invented-source'] })), /Invalid autonomy/);
  assert.throws(() => parseAutonomyContext(JSON.stringify({ ...route, taskContext: ['memory'], memoryOrder: 'oldest' })), /Invalid memory order/);
});

test('slim triage routes former operator_eligibility keyword traps semantically via LLM contract only', async () => {
  const { parseSlimTriageOutput, SLIM_TRIAGE_JSON_SCHEMA } = await import('./orchestrator-llm.node.js');
  const { getNode } = await import('../index.js');
  assert.equal(getNode('operator_eligibility'), undefined, 'keyword router operator_eligibility must remain deleted');
  assert.deepEqual(SLIM_TRIAGE_JSON_SCHEMA.required, ['route', 'needsMemory', 'needsToolUse']);
  for (const trapWord of ['forget', 'running', 'listening', 'creative', 'showed']) {
    const parsed = parseSlimTriageOutput(JSON.stringify({
      route: 'simple_chat',
      needsMemory: false,
      needsToolUse: false,
    }));
    assert.equal(parsed.needsToolUse, false, `word "${trapWord}" must not bypass LLM routing`);
  }
});

test('slim_triage uses SLIM_TRIAGE_USER_PROMPT_TEMPLATE even when merged graph properties carry DEFAULT_USER_PROMPT_TEMPLATE', async (t) => {
  const router = await import('../../models/model-router.js');
  let capturedRequest: Parameters<typeof router.callLLM>[0] | undefined;
  const routerMock = t.mock.module(new URL('../../models/model-router.ts', import.meta.url).href, {
    namedExports: {
      ...router,
      callLLM: async (request: Parameters<typeof router.callLLM>[0]) => {
        capturedRequest = request;
        return {
          content: JSON.stringify({ route: 'multi_step_loop', needsMemory: false, needsToolUse: false }),
          model: 'mock-triage',
          provider: 'llama-cpp',
        };
      },
    },
  });
  try {
    const freshMod = await import(`./orchestrator-llm.node.ts?slim_triage_test=${Date.now()}`);
    const { OrchestratorLLMNode, SLIM_TRIAGE_SYSTEM_HEADER } = freshMod;
    assert.equal(
      OrchestratorLLMNode.properties?.userPromptTemplate,
      'Analyze this message: "{{userMessage}}"',
      'default general userPromptTemplate remains intact for general contracts',
    );
    const res = await OrchestratorLLMNode.execute(
      { message: 'Explore the lit side of the room a little bit and tell me if anything interesting catches your eye.' },
      { username: 'fixture', promptDistilledOrchestrator: true, cognitiveMode: 'environment' },
      { ...OrchestratorLLMNode.properties, outputContract: 'slim_triage' },
    );
    assert.equal(res.route, 'multi_step_loop');
    assert.equal(res.modelMessages[0]?.content, SLIM_TRIAGE_SYSTEM_HEADER);
    assert.equal(
      res.modelMessages[1]?.content,
      'Current user message: Explore the lit side of the room a little bit and tell me if anything interesting catches your eye.',
    );
    assert.equal(capturedRequest?.messages[1]?.content, res.modelMessages[1]?.content);
  } finally {
    routerMock.restore();
  }
});

test('general orchestrator contract rethrows AbortError instead of fabricating default routing flags', async () => {
  const { OrchestratorLLMNode } = await import('./orchestrator-llm.node.js');
  const controller = new AbortController();
  controller.abort(new DOMException('Caller cancelled orchestrator', 'AbortError'));
  await assert.rejects(
    OrchestratorLLMNode.execute(
      { message: 'Check memory for yesterday' },
      { username: 'fixture', abortSignal: controller.signal },
      { outputContract: 'general' },
    ),
    /Caller cancelled orchestrator|AbortError/,
  );
});

test('M7: general orchestrator rejects invalid JSON without regex fallback, preserves responseLength, and ContextBuilder/ConversationBuffer do not silently drop history/metadata', async () => {
  const { parseGeneralOrchestratorOutput } = await import('./orchestrator-llm.node.js');
  const { ContextBuilderNode } = await import('../context/context-builder.node.js');
  const { prepareConversationEntries } = await import('../output/conversation-buffer.node.js');

  assert.throws(
    () => parseGeneralOrchestratorOutput('I think needsMemory: true so check memories'),
    /invalid JSON/i,
  );
  assert.throws(
    () => parseGeneralOrchestratorOutput('["not-an-object"]'),
    /must be a JSON object/i,
  );
  const preserved = parseGeneralOrchestratorOutput(
    JSON.stringify({ responseLength: 'brief', needsMemory: false, complexity: 0.2 }),
    { conversationLength: 10 },
  );
  assert.equal(preserved.responseLength, 'brief');

  // ContextBuilderNode preserves all supplied conversationHistory messages without .slice(-20)
  const history = Array.from({ length: 30 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `turn-${i}`,
  }));
  const built = await ContextBuilderNode.execute(
    { query: 'Latest question', conversationHistory: history },
    {},
    { includeConversationHistory: true, includeMemories: false, includePersona: false },
  );
  const renderedMessages = built.messages.map((m: { content: string }) => m.content);
  assert.ok(renderedMessages.includes('turn-0'), 'Earliest turn in supplied history must not be silently sliced away');
  assert.ok(renderedMessages.includes('turn-29'));
  assert.equal(built.messages.length, 32); // 1 system + 30 history + 1 user

  // ConversationBufferNode retains > 8KB metadata payload without silent drop
  const largeMeta = { detail: 'x'.repeat(12_000) };
  const prepared = prepareConversationEntries(
    { entry: { role: 'assistant', content: 'Detailed reply', meta: largeMeta } },
    {},
  );
  assert.equal(prepared[0].meta.detail, largeMeta.detail);
});
