import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test, { after, beforeEach, mock } from 'node:test';
import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js';
import {
  BODY_COMPUTE_SCALAR_DIM,
  GOAL_OBJECTIVE_SCALAR_DIM,
  PERSONA_AFFECT_SCALAR_DIM,
  SCENE_ENTITY_SCALAR_DIM,
  SUBCONSCIOUS_CONTRACT_VERSION,
  hashSemanticText1024,
  type ObjectiveModulationOutput,
  type ParallelReflexSocialOutput,
  type StateTokenSet,
} from '../subconscious-governor/types.js';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-parallel-reflex-park-resume-'));
process.env.METAHUMAN_ROOT = testRoot;
const realFetch = globalThis.fetch;
let coordinatorBaseUrl = '';
globalThis.fetch = async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input?.url ?? '');
  if (coordinatorBaseUrl && url.startsWith(coordinatorBaseUrl)) {
    return realFetch(input, init);
  }
  throw new Error(`External network access is forbidden in parallel-reflex-and-park-resume.spec.ts (${url})`);
};

const llmCalls: Array<{
  role: string;
  messages: Array<{ role: string; content: unknown }>;
  options: Record<string, unknown>;
}> = [];

let lightweightReply = 'Hey Greg! Still checking by the desk for your keys.';
let reasoningTurns: Array<Record<string, unknown>> = [];
let reasoningIndex = 0;

const modelRouter = await import('../models/model-router.js');
mock.module('../models/model-router.js', {
  namedExports: {
    ...modelRouter,
    callLLM: async (request: any) => {
      llmCalls.push(structuredClone({
        role: request.role,
        messages: request.messages,
        options: request.options ?? {},
      }));
      if (request.role === 'lightweight') {
        return { content: lightweightReply };
      }
      if (request.role === 'orchestrator') {
        return { content: JSON.stringify({ route: 'multi_step_loop', needsMemory: false, needsToolUse: false }) };
      }
      const next = reasoningTurns[reasoningIndex] ?? {
        content: 'Done.',
        thinking: '',
        toolCalls: [],
        finishReason: 'stop',
      };
      reasoningIndex += 1;
      return next;
    },
  },
});

const { UnifiedQueueManager } = await import('../queue/unified-queue-manager.js');
const manager = new UnifiedQueueManager();
const coordinatorServer = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ task: manager.enqueue(JSON.parse(body)) }));
});
await new Promise<void>(resolve => coordinatorServer.listen(0, '127.0.0.1', resolve));
coordinatorBaseUrl = `http://127.0.0.1:${(coordinatorServer.address() as import('node:net').AddressInfo).port}`;
process.env.MH_WORK_COORDINATOR_URL = coordinatorBaseUrl;
fs.mkdirSync(path.join(testRoot, 'logs/run/queue'), { recursive: true });
fs.writeFileSync(path.join(testRoot, 'logs/run/queue/service-token'), 'fixture-parallel-reflex-token');

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);

const { createUser } = await import('../auth/users.js');
const { getProfilePaths } = await import('../storage/paths.js');
const { withUserContext } = await import('../storage/context.js');
const { ExecutionEngine } = await import('../queue/execution-engine.js');
const { runDurableGraph, withGraphWork } = await import('../durable-execution/runtime.js');
const { openExecutionStore } = await import('../durable-execution/storage.js');
const { loadBufferForUser } = await import('../buffers/conversation-buffer.js');
const { peekTTSQueue } = await import('../tts/delivery-queue.js');
const { loadRobotStatus, saveRobotStatus } = await import('../robot/robot-status.js');
const {
  recordEnvironmentObservation,
  setEnvironmentBridgeEnabled,
  subscribeEnvironmentActions,
} = await import('./store.js');
const {
  executeParallelReflexAndModulation,
  mapReflexFaceExpression,
  REFLEX_CONVERSATION_SYSTEM_PROMPT,
  resetParallelReflexState,
  warmParallelReflexRuntime,
} = await import('./parallel-reflex.js');
const {
  isPersonGreetedRecently,
  readForegroundMindState,
} = await import('../subconscious-governor/foreground-mind.js');

const username = 'reflex-companion-owner';
const createdUser = createUser(username, 'fixture-only-password', 'owner');
const profile = getProfilePaths(username);
fs.mkdirSync(path.dirname(profile.voiceConfig), { recursive: true });
fs.writeFileSync(
  profile.voiceConfig,
  JSON.stringify({ tts: { outputTarget: 'local', speechDisabled: false } }),
);
fs.mkdirSync(path.join(testRoot, 'etc/cognitive-graphs'), { recursive: true });
for (const graphFile of [
  'environment-mode.json',
  'environment-conversation-mode.json',
  'robot-active-task-mode.json',
]) {
  fs.copyFileSync(
    new URL(`../../../../etc/cognitive-graphs/${graphFile}`, import.meta.url),
    path.join(testRoot, 'etc/cognitive-graphs', graphFile),
  );
}

const envGraph = JSON.parse(
  fs.readFileSync(path.join(testRoot, 'etc/cognitive-graphs/environment-mode.json'), 'utf8'),
) as SvelteFlowGraph;

const engine = new ExecutionEngine({}, manager);

async function runDurableGraphWithQueue(
  params: Parameters<typeof runDurableGraph>[0],
): ReturnType<typeof runDurableGraph> {
  const work = manager.enqueue({
    type: 'generic',
    handler: 'graph.resume',
    resource: `test-runner:${randomUUID()}`,
    username,
    source: 'autonomy',
    input: params.executionId ? { executionId: params.executionId } : {},
  });
  assert.ok(manager.claim(work.id));
  try {
    const state = await withGraphWork(
      work,
      id => manager.attachExecution(work.id, id),
      () => runDurableGraph(params),
      async input => manager.enqueue(input),
    );
    manager.complete(work.id, state.status !== 'failed', {});
    return state;
  } catch (err) {
    manager.complete(work.id, false, {});
    throw err;
  }
}

async function runQueuedExecutionResume(executionId: string): Promise<void> {
  const convTask = manager.getAllTasks().find(
    task =>
      task.handler === 'environment.conversation'
      && task.state === 'queued'
      && task.durable?.executionId === executionId,
  );
  if (convTask) {
    assert.ok(manager.claim(convTask.id));
    await (engine as unknown as { execute(task: any): Promise<void> }).execute(convTask);
    assert.equal(
      manager.getTask(convTask.id)?.state,
      'completed',
      JSON.stringify(manager.getTask(convTask.id)?.error),
    );
  }
  const resumeTask = manager.getAllTasks().find(
    task =>
      task.handler === 'graph.resume'
      && task.state === 'queued'
      && task.input?.executionId === executionId,
  );
  assert.ok(resumeTask, `Expected queued graph.resume task for execution ${executionId}`);
  assert.ok(manager.claim(resumeTask.id));
  await (engine as unknown as { execute(task: any): Promise<void> }).execute(resumeTask);
  assert.equal(
    manager.getTask(resumeTask.id)?.state,
    'completed',
    JSON.stringify(manager.getTask(resumeTask.id)?.error),
  );
}

function buildFixtureObservation(sessionId: string) {
  return {
    sessionId,
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    timestamp: '2026-12-03T16:00:00.000Z',
    capabilities: {
      actions: ['requestMotion', 'move', 'captureImage', 'faceExpression', 'stop', 'sendText'] as const,
      expressionLibrary: [
        { name: 'neutral', label: 'Neutral' },
        { name: 'happy', label: 'Happy' },
        { name: 'curious', label: 'Curious' },
        { name: 'thinking', label: 'Thinking' },
        { name: 'confused', label: 'Confused' },
      ],
      locomotion: { gaits: ['walk'], directions: ['forward', 'backward', 'left', 'right'] },
    },
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-v2', motionAvailable: true, cameraReady: true },
      spatialCuriosity: {
        currentSector: 1,
        headingDeg: 0,
        sectors: [{ sector: 1, visits: 1, objects: ['desk'] }],
      },
    },
  };
}

function buildStateTokens(params: {
  sessionId: string;
  moving?: boolean;
  openUserRequest?: boolean;
  personName?: string;
  bearingDeg?: number;
  rangeMeters?: number | null;
  activeObjective?: { executionId: string; objectiveId: string; title: string };
}): StateTokenSet {
  return {
    contractVersion: SUBCONSCIOUS_CONTRACT_VERSION,
    observedAt: '2026-12-03T16:00:05.000Z',
    tickIndex: 1,
    sceneEntities: params.personName
      ? [
          {
            trackId: 'track-greg-1',
            label: 'person',
            personName: params.personName,
            relationship: 'owner',
            bearingDeg: params.bearingDeg ?? -15,
            rangeMeters: params.rangeMeters === undefined ? 1.4 : params.rangeMeters,
            confidence: 0.96,
            faceConfidence: 0.91,
            justAppeared: true,
            greetedRecently: false,
            semanticText: `owner person ${params.personName}`,
            semanticEmbedding: hashSemanticText1024(`owner person ${params.personName}`),
            scalars: new Float32Array(SCENE_ENTITY_SCALAR_DIM),
          },
        ]
      : [],
    bodyAndCompute: {
      sessionId: params.sessionId,
      connected: true,
      moving: params.moving ?? true,
      walking: params.moving ?? true,
      turning: false,
      speakingAloud: false,
      voiceActive: false,
      openUserRequest: params.openUserRequest ?? false,
      llm9bBusy: false,
      llm08bBusy: false,
      dtSeconds: 0.2,
      scalars: new Float32Array(BODY_COMPUTE_SCALAR_DIM),
    },
    personaAffect: {
      personaName: 'Ainekio',
      activeFacet: 'curious-companion',
      personaSummary: 'Warm embodied quadruped companion.',
      affect: {
        valence: 0.65,
        arousal: 0.45,
        socialWarmth: 0.85,
        curiosityDrive: 0.7,
        restlessness: 0.2,
        cognitiveLoad: 0.3,
      },
      semanticEmbedding: hashSemanticText1024('Ainekio curious-companion'),
      scalars: new Float32Array(PERSONA_AFFECT_SCALAR_DIM),
    },
    goalsDesiresObjectives: params.activeObjective
      ? [
          {
            id: params.activeObjective.objectiveId,
            kind: 'active_objective',
            title: params.activeObjective.title,
            description: params.activeObjective.title,
            status: 'waiting',
            executionId: params.activeObjective.executionId,
            objectiveId: params.activeObjective.objectiveId,
            strength: 0.9,
            isDormant: false,
            steerable: true,
            semanticText: params.activeObjective.title,
            semanticEmbedding: hashSemanticText1024(params.activeObjective.title),
            scalars: new Float32Array(GOAL_OBJECTIVE_SCALAR_DIM),
          },
        ]
      : [],
    streamMemories: [],
  };
}

const testJpeg =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

beforeEach(() => {
  llmCalls.length = 0;
  reasoningTurns = [];
  reasoningIndex = 0;
  resetParallelReflexState();
});

after(async () => {
  eventBus.disconnect();
  await new Promise<void>(resolve => coordinatorServer.close(() => resolve()));
  mock.restoreAll();
  fs.rmSync(testRoot, { recursive: true, force: true });
});

test('1. Mid-walk parallel greeting + steering delivers via environment-conversation-mode.json without stopping active search', async () => {
  await withUserContext({ userId: createdUser.id, username, role: 'owner' }, async () => {
    const sessionId = 'robot-search-session';
    setEnvironmentBridgeEnabled(true);
    const unsubscribe = subscribeEnvironmentActions(sessionId, () => {});
    const observation = buildFixtureObservation(sessionId);
    recordEnvironmentObservation(observation as any);

    try {
      // Step 1 of autonomous search: capture camera photo near the desk (pauses execution in 'waiting'!)
      // Step 2 after capture receipt + subconscious_steer: complete objective after seeing subconscious note
      reasoningTurns = [
        {
          content: '',
          thinking: 'Check near the desk for Greg’s keys.',
          toolCalls: [
            {
              id: 'call_desk_photo',
              type: 'function',
              function: {
                name: 'sense_environment',
                arguments: JSON.stringify({ capture_photo: true }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: 'Greg already got a parallel greeting; finish checking desk.',
          toolCalls: [
            {
              id: 'call_desk_done',
              type: 'function',
              function: {
                name: 'complete_or_park_objective',
                arguments: JSON.stringify({
                  status: 'completed',
                  summary: 'Checked near the desk and spotted the keys.',
                }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
      ];

      const searchStarted = await runDurableGraphWithQueue({
        graph: envGraph,
        context: {
          userId: createdUser.id,
          username,
          sessionId,
          cognitiveMode: 'environment',
          autonomy: true,
          environmentObservation: observation,
          robotOperatorContext: {
            sessionId,
            plannerDecision: {
              instruction: "Find Greg's keys near the desk",
              reason: 'Autonomous desk search',
            },
            robotObserver: {
              cycleId: 'cycle-keys-1',
              step: 1,
              triggerSource: 'autonomy',
              graph: 'environment',
              requestedBy: 'robot-autonomy-controller',
            },
          },
        },
      });

      const searchExecutionId = searchStarted.executionId!;
      assert.ok(searchExecutionId);
      assert.equal(searchStarted.status, 'waiting', 'Active key-search execution pauses waiting on camera receipt');

      const ttsBefore = peekTTSQueue(username).length;
      const convBefore = loadBufferForUser(username, 'conversation').messages.length;

      // Warm 5 Hz reflex runtime handles once (template + store + foreground mind, matching live SubconsciousCore tick readiness)
      await warmParallelReflexRuntime(username, sessionId);

      lightweightReply = 'Hey Greg! I am still checking right around the desk over here to see where your keys landed today.';
      const t0 = 1_760_000_000_000;
      const parallelReflex: ParallelReflexSocialOutput = {
        faceExpression: 'happy',
        faceConfidence: 0.94,
        fastSocialSpeech: 'greet_person',
        speechConfidence: 0.92,
        targetEntityIndex: 0,
        targetPersonName: 'Greg',
        motionModulation: {
          speedScale: 0.85,
          glanceBearingDeg: -15,
          attentiveYield: false,
        },
      };
      const objectiveModulation: ObjectiveModulationOutput = {
        action: 'steer_with_delta',
        confidence: 0.9,
        targetTokenIndex: 0,
        targetObjectiveId: null,
        targetExecutionId: searchExecutionId,
        cueEntityIndex: 0,
        deltaSummary: 'Greg entered camera view at -15° (1.4m) while walking',
      };
      const stateTokens = buildStateTokens({
        sessionId,
        moving: true,
        personName: 'Greg',
        bearingDeg: -15,
        rangeMeters: 1.4,
        activeObjective: {
          executionId: searchExecutionId,
          objectiveId: 'obj-keys-1',
          title: "Find Greg's keys near the desk",
        },
      });

      const admitStartMs = performance.now();
      const reflexResult = await executeParallelReflexAndModulation({
        username,
        sessionId,
        parallelReflex,
        objectiveModulation,
        stateTokens,
        nowMs: t0,
        enqueueWork: async input => manager.enqueue(input),
      });
      const admitElapsedMs = performance.now() - admitStartMs;

      assert.ok(
        admitElapsedMs < 5,
        `Expected non-blocking parallel-reflex admission in < 5 ms without inline LLM calls, took ${admitElapsedMs.toFixed(3)} ms`,
      );
      assert.equal(
        llmCalls.filter(call => call.role === 'lightweight').length,
        0,
        'executeParallelReflexAndModulation must NEVER invoke callLLM synchronously on the 5 Hz caller stack',
      );
      assert.equal(reflexResult.faceDispatched, true);
      assert.equal(reflexResult.mappedExpression, 'happy');
      assert.equal(reflexResult.speechQueued, true);
      assert.equal(reflexResult.speechDelivered, false);
      assert.equal(reflexResult.spokenUtterance, null);
      assert.ok(reflexResult.speechExecutionId);
      assert.ok(reflexResult.speechWorkItemId);
      assert.ok(reflexResult.steerEventId);

      // Verify environment.conversation respects local-llm single-slot serialization (`sharesLocalLlmLane`)
      const busyLlmHolder = manager.enqueue({
        type: 'generic',
        handler: 'agent.reflector',
        resource: 'local-llm',
        source: 'autonomy',
        username,
        input: { usesLLM: true },
      });
      assert.ok(manager.claim(busyLlmHolder.id));
      assert.equal(
        manager.claim(reflexResult.speechWorkItemId!),
        null,
        'environment.conversation must share local-llm capacity and wait while local-llm is occupied',
      );
      manager.complete(busyLlmHolder.id, true, {});

      // Verify faceExpression command was queued via environment.command with high priority
      const faceTasks = manager.getAllTasks().filter(
        task =>
          task.type === 'environment_command'
          && task.handler === 'environment.command'
          && task.input?.type === 'faceExpression',
      );
      assert.ok(faceTasks.some(task => task.id === reflexResult.faceWorkItemId && task.input.expression === 'happy'));
      const faceTask = faceTasks.find(task => task.id === reflexResult.faceWorkItemId)!;
      assert.equal(faceTask.priority, 'high');

      const speechTask = manager.getTask(reflexResult.speechWorkItemId!);
      assert.ok(speechTask);
      assert.equal(
        (speechTask.input as any)?.properties?.maxTokens,
        undefined,
        'parallel-reflex must not specify an unapproved maxTokens cap on environment.conversation',
      );

      // Execute queued environment.conversation -> work_result -> graph.resume -> environment-conversation-mode.json!
      await runQueuedExecutionResume(reflexResult.speechExecutionId!);

      // Verify lightweight role was invoked by ExecutionEngine with the approved grounding system prompt, factual JSON without raw affect floats, zero custom maxTokens cap, and zero 18-word truncation
      const lightweightCalls = llmCalls.filter(call => call.role === 'lightweight');
      assert.equal(lightweightCalls.length, 1);
      assert.equal(lightweightCalls[0]!.options.enableThinking, false);
      assert.notEqual(lightweightCalls[0]!.options.maxTokens, 60, 'Must not impose an unapproved 60-token cap');
      assert.equal(lightweightCalls[0]!.messages.length, 2);
      assert.equal(lightweightCalls[0]!.messages[0]!.role, 'system');
      assert.equal(lightweightCalls[0]!.messages[0]!.content, REFLEX_CONVERSATION_SYSTEM_PROMPT);
      assert.equal(lightweightCalls[0]!.messages[1]!.role, 'user');
      const greetEvidence = JSON.parse(String(lightweightCalls[0]!.messages[1]!.content));
      assert.equal(greetEvidence.affect, undefined, 'Raw affect float object must not be leaked to lightweight LLM');
      assert.equal(greetEvidence.speechAct, 'greet_person');
      assert.equal(greetEvidence.targetPersonName, 'Greg');

      const convAfter = loadBufferForUser(username, 'conversation').messages;
      assert.equal(convAfter.length, convBefore + 1, 'Parallel greeting saved to Conversation Buffer');
      assert.equal(
        convAfter.at(-1)?.content,
        lightweightReply,
        'Full >18-word response must be preserved without silent word truncation',
      );
      assert.equal(convAfter.at(-1)?.meta?.source, 'parallel-reflex');

      const ttsAfter = peekTTSQueue(username);
      assert.equal(ttsAfter.length, ttsBefore + 1, 'Parallel greeting delivered through visible tts-out node');
      assert.equal(ttsAfter.at(-1)?.text, lightweightReply);

      // Verify ForegroundMindState recorded the social greeting for Greg so SceneEntityToken.scalars[15] = 1 on next tick!
      const fgAfterGreet = readForegroundMindState(username);
      assert.equal(fgAfterGreet.recentEncounters['greg']?.lastGreetedAt, new Date(t0).toISOString());
      assert.equal(isPersonGreetedRecently(fgAfterGreet, 'Greg', t0 + 200), true);

      // Verify active key-search execution was NOT cancelled or stopped (remains 'waiting'!)
      // and received subconscious_steer with personName: 'Greg', greetedInParallel: true, motionModulation, and pure factual summary!
      {
        const store = openExecutionStore(username);
        try {
          const searchRec = store.get(searchExecutionId);
          assert.equal(searchRec.status, 'waiting', 'Active key-search execution remains waiting uninterrupted');
          assert.equal(searchRec.cancelledAt, null);

          const steerEvents = store.events(searchExecutionId).filter(ev => ev.kind === 'subconscious_steer');
          assert.equal(steerEvents.length, 1);
          const steerPayload = steerEvents[0]!.payload as Record<string, unknown>;
          assert.equal(steerPayload.personName, 'Greg');
          assert.equal(steerPayload.greetedInParallel, true);
          assert.equal(steerPayload.bearingDeg, -15);
          assert.equal(steerPayload.rangeMeters, 1.4);
          assert.deepEqual(steerPayload.motionModulation, {
            speedScale: 0.85,
            glanceBearingDeg: -15,
            attentiveYield: false,
          });
          assert.doesNotMatch(
            String(steerPayload.summary),
            /continue current objective/i,
            'composedSummary must contain pure factual attribution without behavioral directives',
          );
        } finally {
          store.close();
        }
      }

      // Immediate repeat tick (+200ms) with Greg still in view respects per-person greeting cooldown & face dedup!
      const repeatTickResult = await executeParallelReflexAndModulation({
        username,
        sessionId,
        parallelReflex,
        objectiveModulation: {
          ...objectiveModulation,
          action: 'maintain',
        },
        stateTokens,
        nowMs: t0 + 200,
      });
      assert.equal(repeatTickResult.faceDispatched, false);
      assert.equal(repeatTickResult.faceSkippedReason, 'deduplicated_within_window');
      assert.equal(repeatTickResult.speechQueued, false);
      assert.equal(repeatTickResult.speechDelivered, false);
      assert.equal(repeatTickResult.speechSkippedReason, 'person_greeting_cooldown');
      assert.equal(
        llmCalls.filter(call => call.role === 'lightweight').length,
        1,
        'Repeat tick within cooldown must not invoke lightweight LLM again',
      );

      // Now complete the in-flight camera capture on searchExecutionId and verify embodied-tool-wait surfaces the subconscious note!
      let resumeEventId = '';
      {
        const store = openExecutionStore(username);
        try {
          const captureDispatch = store
            .dispatches(searchExecutionId)
            .find(d => d.kind === 'coordinator_work' && Boolean(d.actionId));
          assert.ok(captureDispatch?.actionId);
          const captureActionId = captureDispatch!.actionId!;
          const captureWork = manager.getAllTasks().find(t => t.durable?.effectId === captureDispatch!.effectId);
          if (captureWork?.state === 'queued') manager.claim(captureWork.id);
          store.acceptAction(captureDispatch!.effectId);
          store.appendEvent(searchExecutionId, {
            eventId: 'desk-photo-obs',
            kind: 'observation_received',
            actionId: captureActionId,
            payload: {
              environmentObservation: {
                ...observation,
                visual: {
                  id: 'frame-desk-1',
                  timestamp: '2026-12-03T16:00:06.000Z',
                  dataUrl: testJpeg,
                  mimeType: 'image/jpeg',
                  metadata: { actionId: captureActionId },
                },
              },
            },
          });
          const physDone = store.deliverActionResult(searchExecutionId, captureActionId, {
            eventId: 'desk-photo-done',
            kind: 'physical_result',
            actionId: captureActionId,
            workItemId: captureWork?.id,
            payload: {
              feedback: { actionId: captureActionId, type: 'completed', message: 'Captured desk photo' },
            },
          });
          resumeEventId = physDone.eventId;
        } finally {
          store.close();
        }
      }

      const searchCompleted = await runDurableGraphWithQueue({
        graph: envGraph,
        executionId: searchExecutionId,
        resumeEventId,
        context: { userId: createdUser.id, username },
      });
      assert.equal(searchCompleted.status, 'completed', searchCompleted.error?.stack);

      // Inspect the second autonomy 9B LLM call's tool delta to verify `[Subconscious observation during step]`!
      const autonomyCalls = llmCalls.filter(call => call.role === 'autonomy');
      assert.equal(autonomyCalls.length, 2);
      const step2Messages = autonomyCalls[1]!.messages;
      const toolMsg = step2Messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_desk_photo') as any;
      assert.ok(toolMsg, 'Expected role:tool message for call_desk_photo');
      const rawToolJson = typeof toolMsg.content === 'string'
        ? toolMsg.content
        : toolMsg.content.find((p: any) => p.type === 'text')?.text;
      const parsedToolDelta = JSON.parse(rawToolJson);
      assert.equal(Array.isArray(parsedToolDelta.subconscious_observations), true);
      assert.equal(parsedToolDelta.subconscious_observations.length, 1);
      assert.equal(parsedToolDelta.subconscious_observations[0].personName, 'Greg');
      assert.equal(parsedToolDelta.subconscious_observations[0].greetedInParallel, true);
      assert.deepEqual(parsedToolDelta.subconscious_observations[0].motionModulation, {
        speedScale: 0.85,
        glanceBearingDeg: -15,
        attentiveYield: false,
      });
      assert.match(
        String(parsedToolDelta.subconscious_observations[0].note),
        /^\[Subconscious observation during step\].*Greg.*parallel social greeting queued via Environment Conversation/,
      );
      assert.doesNotMatch(
        String(parsedToolDelta.subconscious_observations[0].note),
        /continue current objective/i,
      );
    } finally {
      unsubscribe();
    }
  });
});

test('2. Park -> Interruption -> Resume -> Completion lifecycle retains and retires objectiveId cleanly', async () => {
  await withUserContext({ userId: createdUser.id, username, role: 'owner' }, async () => {
    const sessionId = 'robot-kitchen-session';
    setEnvironmentBridgeEnabled(true);
    const unsubscribe = subscribeEnvironmentActions(sessionId, () => {});
    const observation = buildFixtureObservation(sessionId);
    recordEnvironmentObservation(observation as any);

    try {
      // Phase A: Start autonomous objective "Inspect kitchen counters" (`objectiveId: 'obj-kitchen'`)
      // Step 1 issues a Freestyle stretch/scan posture (`requestMotion`) so execution suspends in 'waiting' with in-flight physical motion.
      reasoningTurns = [
        {
          content: '',
          thinking: 'Lean forward to inspect the kitchen counters.',
          toolCalls: [
            {
              id: 'call_kitchen_posture',
              type: 'function',
              function: {
                name: 'control_posture_or_expression',
                arguments: JSON.stringify({
                  kind: 'posture',
                  description: 'attentive counter scan posture',
                }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
      ];

      const exec1Started = await runDurableGraphWithQueue({
        graph: envGraph,
        context: {
          userId: createdUser.id,
          username,
          sessionId,
          cognitiveMode: 'environment',
          autonomy: true,
          environmentObservation: observation,
          robotOperatorContext: {
            sessionId,
            resumedObjective: {
              objectiveId: 'obj-kitchen',
              objective: 'Inspect kitchen counters',
            },
            plannerDecision: {
              instruction: 'Inspect kitchen counters',
              reason: 'Routine kitchen counter check',
            },
            robotObserver: {
              cycleId: 'cycle-kitchen-1',
              step: 1,
              triggerSource: 'autonomy',
              graph: 'environment',
              requestedBy: 'robot-autonomy-controller',
            },
          },
        },
      });
      const exec1Id = exec1Started.executionId!;
      assert.equal(exec1Started.status, 'waiting');

      // Phase B: Urgent interruption triggers `park_objective` (`subconscious_park`) via executeParallelReflexAndModulation!
      const parkModulation = await executeParallelReflexAndModulation({
        username,
        sessionId,
        parallelReflex: {
          faceExpression: 'overwhelmed',
          faceConfidence: 0.85,
          fastSocialSpeech: 'silent',
          speechConfidence: 0,
          targetEntityIndex: null,
          targetPersonName: null,
          motionModulation: { speedScale: 1.0, glanceBearingDeg: 0, attentiveYield: true },
        },
        objectiveModulation: {
          action: 'park_objective',
          confidence: 0.95,
          targetTokenIndex: 0,
          targetObjectiveId: 'obj-kitchen',
          targetExecutionId: exec1Id,
          cueEntityIndex: null,
          deltaSummary: 'Urgent owner request arrived; parking kitchen counter inspection.',
        },
        stateTokens: buildStateTokens({
          sessionId,
          moving: true,
          openUserRequest: true,
          activeObjective: {
            executionId: exec1Id,
            objectiveId: 'obj-kitchen',
            title: 'Inspect kitchen counters',
          },
        }),
        nowMs: 1_760_000_010_000,
      });

      // Verify 'overwhelmed' mapped cleanly to 'confused' (advertised in expressionLibrary)
      assert.equal(parkModulation.faceDispatched, true);
      assert.equal(parkModulation.mappedExpression, 'confused');
      assert.ok(parkModulation.parkEventId);
      assert.ok(parkModulation.stopWorkItemId, 'Stop command queued for active motion on park_objective');

      // Verify ForegroundMindState recorded parkedObjectiveSummary
      const fgParked = readForegroundMindState(username);
      assert.equal(fgParked.parkedObjectiveSummary?.executionId, exec1Id);
      assert.equal(fgParked.parkedObjectiveSummary?.objective, 'Inspect kitchen counters');

      // Run the queued graph.resume for exec1Id so embodied-tool-wait processes subconscious_park!
      await runQueuedExecutionResume(exec1Id);

      // Settle the earlier in-flight posture action receipt so exec1 transitions all the way to `status === 'completed'`!
      {
        const store = openExecutionStore(username);
        try {
          const motionDispatch = store
            .dispatches(exec1Id)
            .find(d => d.kind === 'coordinator_work' && Boolean(d.actionId));
          if (motionDispatch?.actionId) {
            const workTask = manager.getAllTasks().find(t => t.durable?.effectId === motionDispatch.effectId);
            if (workTask) {
              if (workTask.state === 'queued') manager.claim(workTask.id);
              store.acceptAction(motionDispatch.effectId);
              store.deliverActionResult(exec1Id, motionDispatch.actionId, {
                eventId: 'posture-stopped-for-park',
                kind: 'physical_result',
                actionId: motionDispatch.actionId,
                workItemId: workTask.id,
                payload: {
                  feedback: {
                    actionId: motionDispatch.actionId,
                    type: 'cancelled',
                    message: 'Stopped for objective park',
                    timestamp: '2026-12-03T16:00:11.000Z',
                  },
                },
              });
            }
          }
          assert.equal(store.get(exec1Id).status, 'completed', 'Initial parked execution reaches completed status');
          const projectedAfterPark = store.projectedTasks(username);
          assert.equal(projectedAfterPark.currentTask, null);
          assert.equal(projectedAfterPark.parkedGoals.length, 1);
          assert.equal(projectedAfterPark.parkedGoals[0]!.objectiveId, 'obj-kitchen');
          assert.equal(projectedAfterPark.parkedGoals[0]!.objective, 'Inspect kitchen counters');
          assert.equal(projectedAfterPark.parkedGoals[0]!.decision.outcome, 'wait');
          assert.equal(projectedAfterPark.parkedGoals[0]!.decision.objectiveComplete, false);
        } finally {
          store.close();
        }
      }

      // Also verify Robot Status snapshot retains `obj-kitchen` in `parkedGoals`!
      saveRobotStatus(
        username,
        {
          situationalSummary: 'Paused kitchen inspection to assist owner.',
          environmentDescription: 'Near kitchen counters.',
          currentGoal: '',
          currentIntent: '',
          userContext: 'Owner interrupted with a quick question.',
          uncertainties: [],
        },
        {
          sourceUpdatedAt: {
            environment: '2026-12-03T16:00:11.000Z',
            telemetry: '2026-12-03T16:00:11.000Z',
            conversation: '2026-12-03T16:00:11.000Z',
            robotHistory: '2026-12-03T16:00:11.000Z',
            agency: '2026-12-03T16:00:11.000Z',
          },
          body: null,
          lastAction: null,
          activeDesires: [],
        },
      );
      assert.equal(loadRobotStatus(username)?.parkedGoals[0]?.objectiveId, 'obj-kitchen');

      // Phase C: Interruption settles -> SubconsciousCore emits `resume_parked_objective`!
      const resumeModulation = await executeParallelReflexAndModulation({
        username,
        sessionId,
        parallelReflex: {
          faceExpression: 'maintain',
          faceConfidence: 1,
          fastSocialSpeech: 'silent',
          speechConfidence: 0,
          targetEntityIndex: null,
          targetPersonName: null,
          motionModulation: { speedScale: 1.0, glanceBearingDeg: 0, attentiveYield: false },
        },
        objectiveModulation: {
          action: 'resume_parked_objective',
          confidence: 0.93,
          targetTokenIndex: 0,
          targetObjectiveId: 'obj-kitchen',
          targetExecutionId: null,
          cueEntityIndex: null,
          deltaSummary: 'Interruption settled; resume inspecting kitchen counters.',
        },
        nowMs: 1_760_000_020_000,
      });

      assert.ok(resumeModulation.resumeIntention);
      assert.equal(resumeModulation.resumeIntention!.operationId, 'robot-autonomy-executor');
      assert.equal(resumeModulation.resumeIntention!.resumedObjective.objectiveId, 'obj-kitchen');
      assert.equal(resumeModulation.resumeIntention!.resumedObjective.objective, 'Inspect kitchen counters');
      assert.equal(
        readForegroundMindState(username).parkedObjectiveSummary,
        null,
        'resume_parked_objective clears ForegroundMindState.parkedObjectiveSummary',
      );

      // Phase D: Start follow-up execution `exec-2` carrying `resumedObjective`:
      // Step 1 reads curiosity sectors (immediate, non-terminal) -> Step 2 captures photo (pauses in 'waiting')
      // -> Step 3 calls `complete_or_park_objective(status: "completed")`.
      reasoningTurns = [
        {
          content: '',
          thinking: 'Check spatial curiosity sectors before capturing counter photo.',
          toolCalls: [
            {
              id: 'call_resume_curiosity',
              type: 'function',
              function: {
                name: 'sense_environment',
                arguments: JSON.stringify({ curiosity_sectors: true }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: 'Capture kitchen counter photo to finish inspection.',
          toolCalls: [
            {
              id: 'call_resume_photo',
              type: 'function',
              function: {
                name: 'sense_environment',
                arguments: JSON.stringify({ capture_photo: true }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: 'Kitchen counters are clean and inspected.',
          toolCalls: [
            {
              id: 'call_resume_complete',
              type: 'function',
              function: {
                name: 'complete_or_park_objective',
                arguments: JSON.stringify({
                  status: 'completed',
                  summary: 'Finished inspecting kitchen counters; all clear.',
                }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
      ];
      reasoningIndex = 0;

      const exec2Started = await runDurableGraphWithQueue({
        graph: envGraph,
        context: {
          userId: createdUser.id,
          username,
          sessionId,
          cognitiveMode: 'environment',
          autonomy: true,
          environmentObservation: observation,
          robotOperatorContext: {
            sessionId,
            resumedObjective: resumeModulation.resumeIntention!.resumedObjective,
            plannerDecision: {
              instruction: resumeModulation.resumeIntention!.instruction,
              reason: resumeModulation.resumeIntention!.reason,
            },
            robotObserver: {
              cycleId: 'cycle-kitchen-2',
              step: 1,
              triggerSource: 'autonomy',
              graph: 'environment',
              requestedBy: 'robot-autonomy-controller',
            },
          },
        },
      });

      const exec2Id = exec2Started.executionId!;
      assert.equal(exec2Started.status, 'waiting', 'Resumed execution pauses on Step 2 photo capture');

      // While `exec-2` is running/waiting, `obj-kitchen` MUST appear as `currentTask` and NOT in `parkedGoals`!
      let exec2ResumeEventId = '';
      {
        const store = openExecutionStore(username);
        try {
          const midProjection = store.projectedTasks(username);
          assert.equal(midProjection.currentTask?.objectiveId, 'obj-kitchen');
          assert.equal(midProjection.currentTask?.executionId, exec2Id);
          assert.deepEqual(
            midProjection.parkedGoals,
            [],
            'Resumed active objective must not remain duplicated in parkedGoals',
          );

          const captureDispatch = store
            .dispatches(exec2Id)
            .find(d => d.kind === 'coordinator_work' && Boolean(d.actionId));
          assert.ok(captureDispatch?.actionId);
          const capActionId = captureDispatch!.actionId!;
          const capWork = manager.getAllTasks().find(t => t.durable?.effectId === captureDispatch!.effectId);
          if (capWork?.state === 'queued') manager.claim(capWork.id);
          store.acceptAction(captureDispatch!.effectId);
          store.appendEvent(exec2Id, {
            eventId: 'kitchen-photo-obs',
            kind: 'observation_received',
            actionId: capActionId,
            payload: {
              environmentObservation: {
                ...observation,
                visual: {
                  id: 'frame-kitchen-1',
                  timestamp: '2026-12-03T16:00:25.000Z',
                  dataUrl: testJpeg,
                  mimeType: 'image/jpeg',
                  metadata: { actionId: capActionId },
                },
              },
            },
          });
          const capDone = store.deliverActionResult(exec2Id, capActionId, {
            eventId: 'kitchen-photo-done',
            kind: 'physical_result',
            actionId: capActionId,
            workItemId: capWork?.id,
            payload: {
              feedback: { actionId: capActionId, type: 'completed', message: 'Captured kitchen photo' },
            },
          });
          exec2ResumeEventId = capDone.eventId;
        } finally {
          store.close();
        }
      }

      // Phase E: Complete `exec-2` (`complete_or_park_objective(status: "completed")`) -> `parkedGoals` becomes `[]`!
      const exec2Completed = await runDurableGraphWithQueue({
        graph: envGraph,
        executionId: exec2Id,
        resumeEventId: exec2ResumeEventId,
        context: { userId: createdUser.id, username },
      });
      assert.equal(exec2Completed.status, 'completed', exec2Completed.error?.stack);

      {
        const store = openExecutionStore(username);
        try {
          const finalProjection = store.projectedTasks(username);
          assert.equal(finalProjection.currentTask, null);
          assert.deepEqual(finalProjection.parkedGoals, [], 'Completed resumed objective retires obj-kitchen from parkedGoals');
        } finally {
          store.close();
        }
      }
      assert.deepEqual(loadRobotStatus(username)?.parkedGoals, []);
    } finally {
      unsubscribe();
    }
  });
});

test('3. Explicit complete_or_park_objective(status: "parked") retains goal in parkedGoals and guards speech during active voice/TTS', async () => {
  await withUserContext({ userId: createdUser.id, username, role: 'owner' }, async () => {
    const sessionId = 'robot-explicit-park-session';
    setEnvironmentBridgeEnabled(true);
    const observation = buildFixtureObservation(sessionId);
    recordEnvironmentObservation(observation as any);

    // Verify mapReflexFaceExpression capability preservation & fallback
    assert.equal(mapReflexFaceExpression('overwhelmed', ['neutral', 'Confused', 'happy']), 'Confused');
    assert.equal(mapReflexFaceExpression('overwhelmed'), 'confused');
    assert.equal(mapReflexFaceExpression('happy', ['Happy', 'neutral']), 'Happy');

    // Verify kokoroSpeaking / voiceActive suppresses reflex speech without calling LLM
    const suppressedByTts = await executeParallelReflexAndModulation({
      username,
      sessionId,
      kokoroSpeaking: true,
      parallelReflex: {
        faceExpression: 'maintain',
        faceConfidence: 1,
        fastSocialSpeech: 'status_aside_while_working',
        speechConfidence: 0.9,
        targetEntityIndex: null,
        targetPersonName: null,
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: {
        action: 'maintain',
        confidence: 1,
        targetTokenIndex: null,
        targetObjectiveId: null,
        targetExecutionId: null,
        cueEntityIndex: null,
        deltaSummary: null,
      },
    });
    assert.equal(suppressedByTts.speechDelivered, false);
    assert.equal(suppressedByTts.speechSkippedReason, 'kokoro_speaking');
    assert.equal(llmCalls.filter(c => c.role === 'lightweight').length, 0);

    // Model explicitly invokes `complete_or_park_objective(status: "parked")`
    reasoningTurns = [
      {
        content: '',
        thinking: 'Park hallway check while user is on a call.',
        toolCalls: [
          {
            id: 'call_explicit_park',
            type: 'function',
            function: {
              name: 'complete_or_park_objective',
              arguments: JSON.stringify({
                status: 'parked',
                summary: 'Paused hallway patrol while owner is on a call.',
                next_hint: 'Check north hallway corner after call ends.',
              }),
            },
          },
        ],
        finishReason: 'tool_calls',
      },
    ];
    reasoningIndex = 0;

    const parkedRun = await runDurableGraphWithQueue({
      graph: envGraph,
      context: {
        userId: createdUser.id,
        username,
        sessionId,
        cognitiveMode: 'environment',
        autonomy: true,
        environmentObservation: observation,
        robotOperatorContext: {
          sessionId,
          resumedObjective: {
            objectiveId: 'obj-hallway',
            objective: 'Patrol north hallway',
          },
          plannerDecision: {
            instruction: 'Patrol north hallway',
            reason: 'Explore unvisited hallway sector',
          },
          robotObserver: {
            cycleId: 'cycle-hallway-1',
            step: 1,
            triggerSource: 'autonomy',
            graph: 'environment',
            requestedBy: 'robot-autonomy-controller',
          },
        },
      },
    });
    assert.equal(parkedRun.status, 'completed', parkedRun.error?.stack);

    const store = openExecutionStore(username);
    try {
      assert.equal(store.get(parkedRun.executionId!).status, 'completed');
      const projected = store.projectedTasks(username);
      assert.equal(projected.currentTask, null);
      assert.equal(projected.parkedGoals.length, 1);
      assert.equal(projected.parkedGoals[0]!.objectiveId, 'obj-hallway');
      assert.equal(
        projected.parkedGoals[0]!.decision.nextInstruction,
        'Check north hallway corner after call ends.',
      );
    } finally {
      store.close();
    }
  });
});

test('4. General reflex speech cooldown, avoidRepeatingPhrases, and cancelled/encrypted ExecutionStore deduplication', async () => {
  await withUserContext({ userId: createdUser.id, username, role: 'owner' }, async () => {
    const sessionId = 'robot-cooldown-session';
    setEnvironmentBridgeEnabled(true);
    const observation = buildFixtureObservation(sessionId);
    recordEnvironmentObservation(observation as any);

    const tStart = 1_760_000_100_000;
    lightweightReply = 'Still sorting through things over here.';

    const firstAside = await executeParallelReflexAndModulation({
      username,
      sessionId,
      activeObjectiveText: 'Sorting storage loft',
      parallelReflex: {
        faceExpression: 'thinking',
        faceConfidence: 0.88,
        fastSocialSpeech: 'status_aside_while_working',
        speechConfidence: 0.86,
        targetEntityIndex: null,
        targetPersonName: 'Greggles',
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: {
        action: 'maintain',
        confidence: 1,
        targetTokenIndex: null,
        targetObjectiveId: null,
        targetExecutionId: null,
        cueEntityIndex: null,
        deltaSummary: null,
      },
      nowMs: tStart,
    });
    assert.equal(firstAside.speechQueued, true);
    assert.equal(firstAside.speechDelivered, false);
    assert.equal(firstAside.spokenUtterance, null);
    await runQueuedExecutionResume(firstAside.speechExecutionId!);

    // +5s later (< 25s generalReflexSpeechCooldownMs) -> suppressed by general_reflex_speech_cooldown
    const secondAsideBlocked = await executeParallelReflexAndModulation({
      username,
      sessionId,
      parallelReflex: {
        faceExpression: 'thinking',
        faceConfidence: 0.88,
        fastSocialSpeech: 'brief_acknowledge',
        speechConfidence: 0.86,
        targetEntityIndex: null,
        targetPersonName: 'Greggles',
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: {
        action: 'maintain',
        confidence: 1,
        targetTokenIndex: null,
        targetObjectiveId: null,
        targetExecutionId: null,
        cueEntityIndex: null,
        deltaSummary: null,
      },
      nowMs: tStart + 5_000,
    });
    assert.equal(secondAsideBlocked.speechQueued, false);
    assert.equal(secondAsideBlocked.speechDelivered, false);
    assert.equal(secondAsideBlocked.speechSkippedReason, 'general_reflex_speech_cooldown');

    // +26s later (> 25s cooldown) -> allowed and passes prior phrase in avoidRepeatingPhrases!
    lightweightReply = 'Got it, keeping an eye out.';
    const thirdAsideAllowed = await executeParallelReflexAndModulation({
      username,
      sessionId,
      parallelReflex: {
        faceExpression: 'curious',
        faceConfidence: 0.9,
        fastSocialSpeech: 'brief_acknowledge',
        speechConfidence: 0.9,
        targetEntityIndex: null,
        targetPersonName: 'Greggles',
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: {
        action: 'maintain',
        confidence: 1,
        targetTokenIndex: null,
        targetObjectiveId: null,
        targetExecutionId: null,
        cueEntityIndex: null,
        deltaSummary: null,
      },
      nowMs: tStart + 26_000,
    });
    assert.equal(thirdAsideAllowed.speechQueued, true);
    await runQueuedExecutionResume(thirdAsideAllowed.speechExecutionId!);

    const lastLightweightCall = llmCalls.filter(c => c.role === 'lightweight').at(-1)!;
    assert.equal(lastLightweightCall.messages.length, 2);
    assert.equal(lastLightweightCall.messages[0]!.role, 'system');
    assert.equal(lastLightweightCall.messages[0]!.content, REFLEX_CONVERSATION_SYSTEM_PROMPT);
    const evidenceSent = JSON.parse(String(lastLightweightCall.messages[1]!.content));
    assert.equal(evidenceSent.affect, undefined);
    assert.equal(
      evidenceSent.avoidRepeatingPhrases.includes('Still sorting through things over here.'),
      true,
      'Prior reflex utterances are supplied in avoidRepeatingPhrases',
    );

    // Verify cancelling a resumed execution also retires the parked objectiveId cleanly (including under custom codec!)
    const { ExecutionStore } = await import('../durable-execution/store.js');
    const customStore = new ExecutionStore(':memory:', {
      encode: (val: unknown) => `enc:${JSON.stringify(val)}`,
      decode: (raw: string) => JSON.parse(raw.slice(4)),
    });
    try {
      const def = {
        graphId: 'environment',
        graphHash: 'v1',
        runtimeVersion: 'v1',
        checkpointSchemaVersion: 1,
        nodeVersions: { embodied_tool_wait: '1.0.0' },
      };
      const parkedExec = customStore.create(username, def);
      customStore.db.transaction(() => {
        customStore.commitTransition(parkedExec.executionId, 'cp-1', {
          transitionId: 'tr-1',
          status: 'completed',
          task: {
            objectiveId: 'obj-living-room',
            executionId: parkedExec.executionId,
            objective: 'Check living room rug',
            completionCriteria: 'Inspect rug',
            instruction: 'Check living room rug',
            source: 'autonomy',
            decision: {
              outcome: 'wait',
              reason: 'Parked for guest visit',
              objectiveComplete: false,
              continuationPolicy: 'parked',
            },
            selectedAction: null,
            actionId: '',
            actionStatus: 'wait',
            feedback: null,
            baselineFrame: null,
            updatedAt: '2026-12-03T16:10:00.000Z',
          },
        });
      })();
      assert.equal(customStore.projectedTasks(username).parkedGoals.length, 1);
      assert.equal(customStore.projectedTasks(username).parkedGoals[0]!.objectiveId, 'obj-living-room');

      const cancelledFollowUp = customStore.create(username, def);
      customStore.db.transaction(() => {
        customStore.commitTransition(cancelledFollowUp.executionId, 'cp-2', {
          transitionId: 'tr-2',
          task: {
            objectiveId: 'obj-living-room',
            executionId: cancelledFollowUp.executionId,
            objective: 'Check living room rug',
            completionCriteria: 'Inspect rug',
            instruction: 'Check living room rug',
            source: 'autonomy',
            decision: {
              outcome: 'continue',
              reason: 'Resumed check',
              objectiveComplete: false,
            },
            selectedAction: null,
            actionId: '',
            actionStatus: 'active',
            feedback: null,
            baselineFrame: null,
            updatedAt: '2026-12-03T16:12:00.000Z',
          },
        });
      })();
      customStore.cancel(cancelledFollowUp.executionId, {
        eventId: 'cancel-follow-up',
        kind: 'user_cancelled',
        payload: {},
      });
      const afterCancel = customStore.projectedTasks(username);
      assert.equal(afterCancel.currentTask, null);
      assert.deepEqual(afterCancel.parkedGoals, []);
    } finally {
      customStore.close();
    }
  });
});

test('5. Situational social preconditions suppress ungrounded empty-room reflex speech acts without invoking LLM', async () => {
  await withUserContext({ userId: createdUser.id, username, role: 'owner' }, async () => {
    resetParallelReflexState();
    const sessionId = 'robot-empty-room-precondition-session';
    const llmBefore = llmCalls.filter(c => c.role === 'lightweight').length;
    const emptyStateTokens = buildStateTokens({ sessionId });
    const tEmpty = 1_760_000_500_000;

    const emptyGreet = await executeParallelReflexAndModulation({
      username,
      sessionId,
      stateTokens: emptyStateTokens,
      parallelReflex: {
        faceExpression: 'maintain',
        faceConfidence: 1,
        fastSocialSpeech: 'greet_person',
        speechConfidence: 0.9,
        targetEntityIndex: null,
        targetPersonName: null,
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: {
        action: 'maintain',
        confidence: 1,
        targetTokenIndex: null,
        targetObjectiveId: null,
        targetExecutionId: null,
        cueEntityIndex: null,
        deltaSummary: null,
      },
      nowMs: tEmpty,
    });
    assert.equal(emptyGreet.speechQueued, false);
    assert.equal(emptyGreet.speechSkippedReason, 'missing_social_target');

    const emptyAck = await executeParallelReflexAndModulation({
      username,
      sessionId,
      stateTokens: emptyStateTokens,
      parallelReflex: {
        faceExpression: 'maintain',
        faceConfidence: 1,
        fastSocialSpeech: 'brief_acknowledge',
        speechConfidence: 0.9,
        targetEntityIndex: null,
        targetPersonName: null,
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: {
        action: 'maintain',
        confidence: 1,
        targetTokenIndex: null,
        targetObjectiveId: null,
        targetExecutionId: null,
        cueEntityIndex: null,
        deltaSummary: null,
      },
      nowMs: tEmpty + 1_000,
    });
    assert.equal(emptyAck.speechQueued, false);
    assert.equal(emptyAck.speechSkippedReason, 'missing_social_target');

    const asideWithoutListener = await executeParallelReflexAndModulation({
      username,
      sessionId,
      activeObjectiveText: 'Inspecting storage loft',
      stateTokens: emptyStateTokens,
      parallelReflex: {
        faceExpression: 'maintain',
        faceConfidence: 1,
        fastSocialSpeech: 'status_aside_while_working',
        speechConfidence: 0.9,
        targetEntityIndex: null,
        targetPersonName: null,
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: {
        action: 'maintain',
        confidence: 1,
        targetTokenIndex: null,
        targetObjectiveId: null,
        targetExecutionId: null,
        cueEntityIndex: null,
        deltaSummary: null,
      },
      nowMs: tEmpty + 2_000,
    });
    assert.equal(asideWithoutListener.speechQueued, false);
    assert.equal(asideWithoutListener.speechSkippedReason, 'missing_social_or_objective_context');

    const asideWithoutObjective = await executeParallelReflexAndModulation({
      username,
      sessionId,
      stateTokens: emptyStateTokens,
      parallelReflex: {
        faceExpression: 'maintain',
        faceConfidence: 1,
        fastSocialSpeech: 'status_aside_while_working',
        speechConfidence: 0.9,
        targetEntityIndex: null,
        targetPersonName: 'Greggles',
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: {
        action: 'maintain',
        confidence: 1,
        targetTokenIndex: null,
        targetObjectiveId: null,
        targetExecutionId: null,
        cueEntityIndex: null,
        deltaSummary: null,
      },
      nowMs: tEmpty + 3_000,
    });
    assert.equal(asideWithoutObjective.speechQueued, false);
    assert.equal(asideWithoutObjective.speechSkippedReason, 'missing_social_or_objective_context');

    const overwhelmWithoutPressureOrListener = await executeParallelReflexAndModulation({
      username,
      sessionId,
      stateTokens: emptyStateTokens,
      parallelReflex: {
        faceExpression: 'maintain',
        faceConfidence: 1,
        fastSocialSpeech: 'overwhelm_hold_moment',
        speechConfidence: 0.9,
        targetEntityIndex: null,
        targetPersonName: null,
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: {
        action: 'maintain',
        confidence: 1,
        targetTokenIndex: null,
        targetObjectiveId: null,
        targetExecutionId: null,
        cueEntityIndex: null,
        deltaSummary: null,
      },
      nowMs: tEmpty + 4_000,
    });
    assert.equal(overwhelmWithoutPressureOrListener.speechQueued, false);
    assert.equal(overwhelmWithoutPressureOrListener.speechSkippedReason, 'missing_overwhelm_or_social_context');

    assert.equal(
      llmCalls.filter(c => c.role === 'lightweight').length,
      llmBefore,
      'Suppressed empty-room reflex speech acts must invoke zero LLM calls',
    );
  });
});

test('6. Objective park requires a real preemption trigger and parked objectives stay scoped to (sessionId, robotId)', async () => {
  const { assembleStateTokenSet } = await import('../subconscious-governor/token-bus.js');

  await withUserContext({ userId: createdUser.id, username, role: 'owner' }, async () => {
    resetParallelReflexState();
    const sharedSessionId = 'ainekio-01';
    setEnvironmentBridgeEnabled(true);

    // 1. Seed a physical-robot execution (`robotId: 'ainekio-p4-e6ebe5'`) on `sessionId: 'ainekio-01'`
    const physObs = buildFixtureObservation(sharedSessionId);
    (physObs.state.body as any).robotId = 'ainekio-p4-e6ebe5';
    recordEnvironmentObservation(physObs as any);

    reasoningTurns = [
      {
        content: '',
        thinking: 'Park physical attic inspection while owner steps out.',
        toolCalls: [
          {
            id: 'call_phys_park',
            type: 'function',
            function: {
              name: 'complete_or_park_objective',
              arguments: JSON.stringify({
                status: 'parked',
                summary: 'Parked physical attic inspection.',
                next_hint: 'Resume physical attic box check.',
              }),
            },
          },
        ],
        finishReason: 'tool_calls',
      },
    ];
    reasoningIndex = 0;

    const physParkedRun = await runDurableGraphWithQueue({
      graph: envGraph,
      context: {
        userId: createdUser.id,
        username,
        sessionId: sharedSessionId,
        cognitiveMode: 'environment',
        autonomy: true,
        environmentObservation: physObs,
        robotOperatorContext: {
          sessionId: sharedSessionId,
          resumedObjective: {
            objectiveId: 'obj-physical-attic',
            objective: 'Investigate Scattered Boxes in Attic',
          },
          plannerDecision: {
            instruction: 'Investigate Scattered Boxes in Attic',
            reason: 'Physical attic exploration',
          },
          robotObserver: {
            cycleId: 'cycle-phys-attic',
            step: 1,
            triggerSource: 'autonomy',
            graph: 'environment',
            requestedBy: 'robot-autonomy-controller',
          },
        },
      },
    });
    assert.equal(physParkedRun.status, 'completed');

    // 2. Switch `sessionId: 'ainekio-01'` to V2 Simulator (`robotId: 'ainekio-v2-sim'`)
    const simObs = buildFixtureObservation(sharedSessionId);
    (simObs.state.body as any).robotId = 'ainekio-v2-sim';
    recordEnvironmentObservation(simObs as any);

    // Verify `assembleStateTokenSet` hides physical-robot parked goals when running V2 Simulator!
    const simTokens = await assembleStateTokenSet({
      username,
      sessionId: sharedSessionId,
      observation: simObs as any,
      bodyConnected: true,
      nowMs: 1_760_000_600_000,
      triggerEmbeddingWarm: false,
    });
    assert.equal(
      simTokens.goalsDesiresObjectives.some(
        t => t.kind === 'parked_objective' && t.objectiveId === 'obj-physical-attic',
      ),
      false,
      'Physical-robot parked objective must not leak into V2 Simulator GoalDesireObjectiveTokens',
    );

    // Verify `resume_parked_objective` refuses to resume physical-robot parked objective inside V2 Simulator!
    const crossBodyResume = await executeParallelReflexAndModulation({
      username,
      sessionId: sharedSessionId,
      parallelReflex: {
        faceExpression: 'maintain',
        faceConfidence: 1,
        fastSocialSpeech: 'silent',
        speechConfidence: 0,
        targetEntityIndex: null,
        targetPersonName: null,
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: {
        action: 'resume_parked_objective',
        confidence: 0.9,
        targetTokenIndex: null,
        targetObjectiveId: null,
        targetExecutionId: null,
        cueEntityIndex: null,
        deltaSummary: 'Attempt unscoped resume',
      },
      nowMs: 1_760_000_601_000,
    });
    assert.equal(crossBodyResume.resumeIntention, null);
    assert.equal(crossBodyResume.modulationApplied, 'maintain');
    assert.equal(crossBodyResume.modulationSkippedReason, 'no_scoped_parked_objective');

    // 3. Verify unprompted `park_objective` without any user request, voice VAD, disconnect, stall, or low battery is rejected!
    reasoningTurns = [
      {
        content: '',
        thinking: 'Start simulator room scan.',
        toolCalls: [
          {
            id: 'call_sim_photo',
            type: 'function',
            function: {
              name: 'sense_environment',
              arguments: JSON.stringify({ capture_photo: true }),
            },
          },
        ],
        finishReason: 'tool_calls',
      },
    ];
    reasoningIndex = 0;

    const simActiveExec = await runDurableGraphWithQueue({
      graph: envGraph,
      context: {
        userId: createdUser.id,
        username,
        sessionId: sharedSessionId,
        cognitiveMode: 'environment',
        autonomy: true,
        environmentObservation: simObs,
        robotOperatorContext: {
          sessionId: sharedSessionId,
          plannerDecision: {
            instruction: 'Scan simulator room',
            reason: 'Explore simulator sectors',
          },
          robotObserver: {
            cycleId: 'cycle-sim-active',
            step: 1,
            triggerSource: 'autonomy',
            graph: 'environment',
            requestedBy: 'robot-autonomy-controller',
          },
        },
      },
    });
    assert.equal(simActiveExec.status, 'waiting');

    const unpromptedPark = await executeParallelReflexAndModulation({
      username,
      sessionId: sharedSessionId,
      parallelReflex: {
        faceExpression: 'maintain',
        faceConfidence: 1,
        fastSocialSpeech: 'silent',
        speechConfidence: 0,
        targetEntityIndex: null,
        targetPersonName: null,
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: {
        action: 'park_objective',
        confidence: 0.9,
        targetTokenIndex: 0,
        targetObjectiveId: null,
        targetExecutionId: simActiveExec.executionId!,
        cueEntityIndex: null,
        deltaSummary: 'Spurious unprompted park',
      },
      stateTokens: buildStateTokens({
        sessionId: sharedSessionId,
        moving: true,
        openUserRequest: false,
        activeObjective: {
          executionId: simActiveExec.executionId!,
          objectiveId: 'obj-sim-active',
          title: 'Scan simulator room',
        },
      }),
      nowMs: 1_760_000_602_000,
    });
    assert.equal(unpromptedPark.parkEventId, null);
    assert.equal(unpromptedPark.stopWorkItemId, null);
    assert.equal(unpromptedPark.modulationApplied, 'maintain');
    assert.equal(unpromptedPark.modulationSkippedReason, 'missing_preemption_trigger');
  });
});

test('7. Filters anomalous multi-paragraph or telemetry phrases from avoidRepeatingPhrases, omits raw radar floats, and ignores non-person cue entities as social targets', async () => {
  await withUserContext({ userId: createdUser.id, username, role: 'owner' }, async () => {
    resetParallelReflexState();
    const { isCleanSpokenReflexPhrase } = await import('./parallel-reflex.js');
    assert.equal(isCleanSpokenReflexPhrase('Still sorting through things over here.'), true);
    assert.equal(
      isCleanSpokenReflexPhrase('The attic air hangs heavy.\n\nMy fingers twitch with 92% match between cue and desire.'),
      false,
    );
    assert.equal(
      isCleanSpokenReflexPhrase('Understood! I am ready to proceed as Ainekio with the specified emotional parameters.'),
      false,
    );
    assert.equal(
      isCleanSpokenReflexPhrase('I shift my focus as I work within three meters at a bearing of negative seventeen point four degrees.'),
      false,
    );

    const tokensWithNonPersonCue = buildStateTokens({
      sessionId: 'ainekio-01',
      moving: true,
      openUserRequest: true,
      activeObjective: {
        executionId: 'exec-cue-clean',
        objectiveId: 'obj-cue-clean',
        title: 'Pursue cue-recalled desire "Check workbench" (id=desire-123, status=approved) triggered by Cue resonance (84%) via workbench.',
      },
    });
    const nonPersonEntity: (typeof tokensWithNonPersonCue.sceneEntities)[number] = {
      trackId: 'trk_train_1',
      label: 'train',
      personName: null,
      relationship: null,
      bearingDeg: -17.4,
      rangeMeters: 3.01,
      confidence: 0.67,
      faceConfidence: 0,
      justAppeared: false,
      greetedRecently: false,
      semanticText: 'train',
      semanticEmbedding: new Float32Array(16),
      scalars: new Float32Array(16),
    };
    tokensWithNonPersonCue.sceneEntities = [nonPersonEntity];

    const priorCallCount = llmCalls.length;
    const asideOut = await executeParallelReflexAndModulation({
      username,
      sessionId: 'ainekio-01',
      parallelReflex: {
        faceExpression: 'maintain',
        faceConfidence: 0.5,
        fastSocialSpeech: 'status_aside_while_working',
        speechConfidence: 0.9,
        targetEntityIndex: null,
        targetPersonName: null,
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: {
        action: 'maintain',
        confidence: 0.9,
        targetTokenIndex: null,
        targetObjectiveId: null,
        targetExecutionId: null,
        cueEntityIndex: 0,
        deltaSummary: null,
      },
      avoidRepeatingPhrases: [
        'Just checking the workbench.',
        'The attic air hangs heavy with old paper and dried lavender.\n\nA silver locket glints.',
        'Understood! I am ready to proceed.',
      ],
      stateTokens: tokensWithNonPersonCue,
      nowMs: 1_760_000_700_000,
    });
    assert.equal(asideOut.speechQueued, true);
    await runQueuedExecutionResume(asideOut.speechExecutionId!);
    assert.ok(llmCalls.length > priorCallCount);
    const sentPayload = JSON.parse(String(llmCalls.at(-1)!.messages[1]!.content));
    assert.equal(sentPayload.avoidRepeatingPhrases.includes('Just checking the workbench.'), true);
    assert.equal(
      sentPayload.avoidRepeatingPhrases.some((p: string) => /lavender|Understood/i.test(p)),
      false,
      'Multi-paragraph and meta-acknowledgement anomalies must be excluded from avoidRepeatingPhrases',
    );
    assert.equal(sentPayload.targetBearingDeg, undefined);
    assert.equal(sentPayload.targetRangeMeters, undefined);
    assert.equal(
      sentPayload.activeObjective,
      'Pursue cue-recalled desire "Check workbench" after noticing workbench.',
    );
  });
});

test('8. 5 Hz subconscious_steer deduplication & cooldown prevent flooding while admitting new persons and greeted transitions immediately', async () => {
  await withUserContext({ userId: createdUser.id, username, role: 'owner' }, async () => {
    resetParallelReflexState();
    const sessionId = 'robot-steer-dedup-session';
    setEnvironmentBridgeEnabled(true);
    const observation = buildFixtureObservation(sessionId);
    recordEnvironmentObservation(observation as any);

    // Seed an active waiting Environment Mode execution
    const store = openExecutionStore(username);
    let targetExecutionId = '';
    try {
      const def = {
        graphId: 'Environment Mode',
        graphHash: 'v-steer-dedup',
        runtimeVersion: 'v1',
        checkpointSchemaVersion: 1,
        nodeVersions: { embodied_tool_wait: '1.0.0', environment_event_request: '1.0.0' },
      };
      const entered = store.enter(
        username,
        def,
        `steer-dedup-${randomUUID()}`,
        {
          graph: { id: 'Environment Mode', name: 'Environment Mode', version: '1', nodes: [], edges: [], scheduler: { eventInputNodeId: 'req-1' } } as any,
          context: { username, sessionId, cognitiveMode: 'environment' },
        },
      );
      targetExecutionId = entered.executionId;
    } finally {
      store.close();
    }

    const t0 = 1_760_001_000_000;
    const baseReflex: ParallelReflexSocialOutput = {
      faceExpression: 'maintain',
      faceConfidence: 1,
      fastSocialSpeech: 'silent',
      speechConfidence: 0,
      targetEntityIndex: 0,
      targetPersonName: 'Greg',
      motionModulation: { speedScale: 0.9, glanceBearingDeg: -12, attentiveYield: false },
    };
    const baseModulation: ObjectiveModulationOutput = {
      action: 'steer_with_delta',
      confidence: 0.9,
      targetTokenIndex: 0,
      targetObjectiveId: null,
      targetExecutionId,
      cueEntityIndex: 0,
      deltaSummary: 'Greg observed near desk while turning',
    };

    // 1. 29 consecutive 5 Hz ticks (200 ms apart) with identical cue/summary -> exactly 1 steer event recorded!
    let recordedOnFirst = '';
    for (let tick = 0; tick < 29; tick += 1) {
      const res = await executeParallelReflexAndModulation({
        username,
        sessionId,
        parallelReflex: baseReflex,
        objectiveModulation: baseModulation,
        stateTokens: buildStateTokens({
          sessionId,
          moving: true,
          personName: 'Greg',
          bearingDeg: -12,
          rangeMeters: 1.5,
          activeObjective: {
            executionId: targetExecutionId,
            objectiveId: 'obj-steer-dedup',
            title: 'Turn and scan studio',
          },
        }),
        nowMs: t0 + tick * 200,
        enqueueWork: async input => manager.enqueue(input),
      });
      if (tick === 0) {
        assert.ok(res.steerEventId, 'First steer tick must record event');
        recordedOnFirst = res.steerEventId!;
        assert.equal(res.modulationApplied, 'steer_with_delta');
      } else {
        assert.equal(res.steerEventId, null, `Repeat 5 Hz tick ${tick} must be deduplicated`);
        assert.equal(res.modulationApplied, 'maintain');
        assert.equal(res.modulationSkippedReason, 'steer_deduplicated_within_window');
      }
    }

    // 2. Slight bearing/range sensor jitter within steerMinIntervalMs (2_000 ms) is suppressed even when composedSummary changes
    resetParallelReflexState(username);
    const jitterT0 = t0 + 20_000;
    const jitterFirst = await executeParallelReflexAndModulation({
      username,
      sessionId,
      parallelReflex: baseReflex,
      objectiveModulation: { ...baseModulation, deltaSummary: null },
      stateTokens: buildStateTokens({
        sessionId,
        moving: true,
        personName: 'Greg',
        bearingDeg: -12.0,
        rangeMeters: 1.5,
        activeObjective: {
          executionId: targetExecutionId,
          objectiveId: 'obj-steer-dedup',
          title: 'Turn and scan studio',
        },
      }),
      nowMs: jitterT0,
      enqueueWork: async input => manager.enqueue(input),
    });
    assert.ok(jitterFirst.steerEventId);

    const jitterSecond = await executeParallelReflexAndModulation({
      username,
      sessionId,
      parallelReflex: baseReflex,
      objectiveModulation: { ...baseModulation, deltaSummary: null },
      stateTokens: buildStateTokens({
        sessionId,
        moving: true,
        personName: 'Greg',
        bearingDeg: -12.4,
        rangeMeters: 1.53,
        activeObjective: {
          executionId: targetExecutionId,
          objectiveId: 'obj-steer-dedup',
          title: 'Turn and scan studio',
        },
      }),
      nowMs: jitterT0 + 400,
      enqueueWork: async input => manager.enqueue(input),
    });
    assert.equal(jitterSecond.steerEventId, null, '5 Hz bearing/range jitter within 2s min interval must not append steer event');
    assert.equal(jitterSecond.modulationSkippedReason, 'steer_min_interval_cooldown');

    // 3. greetedInParallel transitioning false -> true bypasses min-interval cooldown and records immediately
    const greetedTransition = await executeParallelReflexAndModulation({
      username,
      sessionId,
      parallelReflex: {
        ...baseReflex,
        fastSocialSpeech: 'greet_person',
        speechConfidence: 0.92,
      },
      objectiveModulation: { ...baseModulation, deltaSummary: null },
      stateTokens: buildStateTokens({
        sessionId,
        moving: true,
        personName: 'Greg',
        bearingDeg: -12.4,
        rangeMeters: 1.53,
        activeObjective: {
          executionId: targetExecutionId,
          objectiveId: 'obj-steer-dedup',
          title: 'Turn and scan studio',
        },
      }),
      nowMs: jitterT0 + 600,
      enqueueWork: async input => manager.enqueue(input),
    });
    assert.equal(greetedTransition.speechQueued, true);
    assert.ok(greetedTransition.steerEventId, 'greetedInParallel false -> true transition must record steer immediately');

    // 4. Newly arrived different person bypasses min-interval cooldown and records immediately
    const newPersonArrival = await executeParallelReflexAndModulation({
      username,
      sessionId,
      parallelReflex: {
        ...baseReflex,
        targetPersonName: 'Alice',
      },
      objectiveModulation: { ...baseModulation, deltaSummary: null },
      stateTokens: buildStateTokens({
        sessionId,
        moving: true,
        personName: 'Alice',
        bearingDeg: 18.0,
        rangeMeters: 2.1,
        activeObjective: {
          executionId: targetExecutionId,
          objectiveId: 'obj-steer-dedup',
          title: 'Turn and scan studio',
        },
      }),
      nowMs: jitterT0 + 800,
      enqueueWork: async input => manager.enqueue(input),
    });
    assert.ok(newPersonArrival.steerEventId, 'New person arrival must record steer immediately');

    // 5. Same signature after steerDedupWindowMs (8_000 ms) records once again
    const afterDedupWindow = await executeParallelReflexAndModulation({
      username,
      sessionId,
      parallelReflex: {
        ...baseReflex,
        targetPersonName: 'Alice',
      },
      objectiveModulation: { ...baseModulation, deltaSummary: null },
      stateTokens: buildStateTokens({
        sessionId,
        moving: true,
        personName: 'Alice',
        bearingDeg: 18.0,
        rangeMeters: 2.1,
        activeObjective: {
          executionId: targetExecutionId,
          objectiveId: 'obj-steer-dedup',
          title: 'Turn and scan studio',
        },
      }),
      nowMs: jitterT0 + 8_900,
      enqueueWork: async input => manager.enqueue(input),
    });
    assert.ok(afterDedupWindow.steerEventId, 'Same signature after 8s dedup window may record again');

    // Verify exact total steer event count in ExecutionStore: 1 (29-tick burst) + 1 (jitterFirst) + 1 (greeted) + 1 (Alice) + 1 (after 8s) = 5
    const verifyStore = openExecutionStore(username);
    try {
      const steerEvents = verifyStore.events(targetExecutionId).filter(ev => ev.kind === 'subconscious_steer');
      assert.equal(steerEvents.length, 5, `Expected 5 deduplicated steer events, got ${steerEvents.length}`);
      assert.equal(steerEvents[0]!.eventId, recordedOnFirst);
      assert.equal((steerEvents[2]!.payload as any)?.greetedInParallel, true);
      assert.equal((steerEvents[3]!.payload as any)?.personName, 'Alice');
    } finally {
      verifyStore.close();
    }
  });
});

test('9. Slice 2A: 5 Hz reflex faceExpression enforces 2500 ms minimum dwell and confidence hysteresis against surprised <-> curious oscillation', async () => {
  await withUserContext({ userId: createdUser.id, username, role: 'owner' }, async () => {
    resetParallelReflexState();
    const sessionId = 'robot-face-dwell-hysteresis-session';
    setEnvironmentBridgeEnabled(true);
    const observation = {
      ...buildFixtureObservation(sessionId),
      capabilities: {
        ...buildFixtureObservation(sessionId).capabilities,
        expressionLibrary: [
          { name: 'neutral', label: 'Neutral' },
          { name: 'happy', label: 'Happy' },
          { name: 'curious', label: 'Curious' },
          { name: 'thinking', label: 'Thinking' },
          { name: 'surprised', label: 'Surprised' },
        ],
      },
    };
    recordEnvironmentObservation(observation as any);

    const noopModulation: ObjectiveModulationOutput = {
      action: 'maintain',
      confidence: 0.9,
      targetTokenIndex: null,
      targetObjectiveId: null,
      targetExecutionId: null,
      cueEntityIndex: null,
      deltaSummary: null,
    };
    const t0 = 1_760_002_000_000;
    const dispatchedFaces: Array<{ tickMs: number; expression: string }> = [];

    // 1. Rapid 200 ms A -> B -> A -> B oscillation (`surprised <-> curious`) across 2.4s (12 ticks)
    for (let tick = 0; tick < 12; tick += 1) {
      const tickMs = t0 + tick * 200;
      const expr = tick % 2 === 0 ? 'surprised' : 'curious';
      const personFlicker = tick % 3 === 1 ? undefined : 'Greg'; // even 1-frame SFace dropout must not reset dwell!
      const res = await executeParallelReflexAndModulation({
        username,
        sessionId,
        parallelReflex: {
          faceExpression: expr,
          faceConfidence: 0.52,
          fastSocialSpeech: 'silent',
          speechConfidence: 0,
          targetEntityIndex: personFlicker ? 0 : null,
          targetPersonName: personFlicker ?? null,
          motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
        },
        objectiveModulation: noopModulation,
        stateTokens: buildStateTokens({ sessionId, moving: false, personName: personFlicker }),
        nowMs: tickMs,
        enqueueWork: async input => {
          dispatchedFaces.push({ tickMs, expression: String((input.input as any)?.expression ?? '') });
          return manager.enqueue(input);
        },
      });
      if (tick === 0) {
        assert.equal(res.faceDispatched, true, 'Initial surprised expression at t=0 must dispatch');
        assert.equal(res.mappedExpression, 'surprised');
      } else if (expr === 'surprised') {
        assert.equal(res.faceDispatched, false);
        assert.equal(res.faceSkippedReason, 'deduplicated_within_window');
      } else {
        assert.equal(res.faceDispatched, false, `200ms oscillation to curious at +${tick * 200}ms must be suppressed`);
        assert.equal(res.faceSkippedReason, 'min_dwell_cooldown');
      }
    }
    assert.equal(dispatchedFaces.length, 1, '12 oscillating 5 Hz ticks within 2.5s dwell must emit exactly 1 face command');

    // 2. After 2.5s dwell (+2600 ms), marginal low-confidence boundary jitter (0.52 -> 0.56 < 0.52 + 0.12) is blocked by hysteresis
    const marginalShift = await executeParallelReflexAndModulation({
      username,
      sessionId,
      parallelReflex: {
        faceExpression: 'curious',
        faceConfidence: 0.56,
        fastSocialSpeech: 'silent',
        speechConfidence: 0,
        targetEntityIndex: 0,
        targetPersonName: 'Greg',
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: noopModulation,
      stateTokens: buildStateTokens({ sessionId, moving: false, personName: 'Greg' }),
      nowMs: t0 + 2_600,
      enqueueWork: async input => {
        dispatchedFaces.push({ tickMs: t0 + 2_600, expression: String((input.input as any)?.expression ?? '') });
        return manager.enqueue(input);
      },
    });
    assert.equal(marginalShift.faceDispatched, false);
    assert.equal(marginalShift.faceSkippedReason, 'confidence_hysteresis');
    assert.equal(dispatchedFaces.length, 1);

    // 3. Confident expression shift (0.86 >= 0.65) after 2.5s dwell dispatches cleanly
    const confidentShift = await executeParallelReflexAndModulation({
      username,
      sessionId,
      parallelReflex: {
        faceExpression: 'curious',
        faceConfidence: 0.86,
        fastSocialSpeech: 'silent',
        speechConfidence: 0,
        targetEntityIndex: 0,
        targetPersonName: 'Greg',
        motionModulation: { speedScale: 1, glanceBearingDeg: 0, attentiveYield: false },
      },
      objectiveModulation: noopModulation,
      stateTokens: buildStateTokens({ sessionId, moving: false, personName: 'Greg' }),
      nowMs: t0 + 2_800,
      enqueueWork: async input => {
        dispatchedFaces.push({ tickMs: t0 + 2_800, expression: String((input.input as any)?.expression ?? '') });
        return manager.enqueue(input);
      },
    });
    assert.equal(confidentShift.faceDispatched, true);
    assert.equal(confidentShift.mappedExpression, 'curious');
    assert.equal(dispatchedFaces.length, 2);
  });
});
