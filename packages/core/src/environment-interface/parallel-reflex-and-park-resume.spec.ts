import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach, mock } from 'node:test';
import type { SvelteFlowGraph } from '../cognitive-graph-schema.js';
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

const modelRouter = await import('../model-router.js');
mock.module('../model-router.js', {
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
const { setAuditEnabled } = await import('../audit.js');
setAuditEnabled(false);

const { createUser } = await import('../users.js');
const { getProfilePaths } = await import('../paths.js');
const { withUserContext } = await import('../context.js');
const { ExecutionEngine } = await import('../queue/execution-engine.js');
const { runDurableGraph, withGraphWork } = await import('../durable-execution/runtime.js');
const { openExecutionStore } = await import('../durable-execution/storage.js');
const { loadBufferForUser } = await import('../conversation-buffer.js');
const { peekTTSQueue } = await import('../tts/delivery-queue.js');
const { loadRobotStatus, saveRobotStatus } = await import('../robot-status.js');
const {
  recordEnvironmentObservation,
  setEnvironmentBridgeEnabled,
  subscribeEnvironmentActions,
} = await import('./store.js');
const {
  executeParallelReflexAndModulation,
  mapReflexFaceExpression,
  resetParallelReflexState,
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
      openUserRequest: false,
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

      lightweightReply = 'Hey Greg! Still checking by the desk for your keys.';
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

      const reflexResult = await executeParallelReflexAndModulation({
        username,
        sessionId,
        parallelReflex,
        objectiveModulation,
        stateTokens,
        nowMs: t0,
      });

      assert.equal(reflexResult.faceDispatched, true);
      assert.equal(reflexResult.mappedExpression, 'happy');
      assert.equal(reflexResult.speechDelivered, true);
      assert.equal(reflexResult.spokenUtterance, 'Hey Greg! Still checking by the desk for your keys.');
      assert.ok(reflexResult.speechExecutionId);
      assert.ok(reflexResult.steerEventId);

      // Verify lightweight role was invoked with enableThinking: false
      const lightweightCalls = llmCalls.filter(call => call.role === 'lightweight');
      assert.equal(lightweightCalls.length, 1);
      assert.equal(lightweightCalls[0]!.options.enableThinking, false);
      assert.equal(lightweightCalls[0]!.options.maxTokens, 60);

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

      // Execute the queued environment-conversation graph.resume task so Conversation Buffer + visible tts-out run!
      await runQueuedExecutionResume(reflexResult.speechExecutionId!);

      const convAfter = loadBufferForUser(username, 'conversation').messages;
      assert.equal(convAfter.length, convBefore + 1, 'Parallel greeting saved to Conversation Buffer');
      assert.equal(convAfter.at(-1)?.content, 'Hey Greg! Still checking by the desk for your keys.');
      assert.equal(convAfter.at(-1)?.meta?.source, 'parallel-reflex');

      const ttsAfter = peekTTSQueue(username);
      assert.equal(ttsAfter.length, ttsBefore + 1, 'Parallel greeting delivered through visible tts-out node');
      assert.equal(ttsAfter.at(-1)?.text, 'Hey Greg! Still checking by the desk for your keys.');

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
        /^\[Subconscious observation during step\].*Greg.*Hey Greg! Still checking by the desk for your keys\./,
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
      parallelReflex: {
        faceExpression: 'thinking',
        faceConfidence: 0.88,
        fastSocialSpeech: 'status_aside_while_working',
        speechConfidence: 0.86,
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
      nowMs: tStart,
    });
    assert.equal(firstAside.speechDelivered, true);
    assert.equal(firstAside.spokenUtterance, 'Still sorting through things over here.');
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
      nowMs: tStart + 5_000,
    });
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
      nowMs: tStart + 26_000,
    });
    assert.equal(thirdAsideAllowed.speechDelivered, true);
    await runQueuedExecutionResume(thirdAsideAllowed.speechExecutionId!);

    const lastLightweightCall = llmCalls.filter(c => c.role === 'lightweight').at(-1)!;
    const evidenceSent = JSON.parse(String(lastLightweightCall.messages[1]!.content));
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
