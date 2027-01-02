import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const specRepoRoot = path.resolve(import.meta.dirname, '../../../../..');
const tmpSpecRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-ctx-tool-loop-init-spec-'));
process.env.METAHUMAN_ROOT = tmpSpecRoot;
fs.mkdirSync(path.join(tmpSpecRoot, 'etc'), { recursive: true });
fs.cpSync(path.join(specRepoRoot, 'etc/cognitive-graphs'), path.join(tmpSpecRoot, 'etc/cognitive-graphs'), { recursive: true });
for (const name of ['agents.json', 'services.json', 'models.json']) {
  fs.copyFileSync(path.join(specRepoRoot, 'etc', name), path.join(tmpSpecRoot, 'etc', name));
}
after(() => { fs.rmSync(tmpSpecRoot, { recursive: true, force: true }); });

const { executeToolLoopContextInit } = await import('./context-tool-loop-init.js');

test('executeToolLoopContextInit isolates rolling dialoguePrefix and recentInnerDialogue across physical vs simulated bodies while retaining untagged web chat and recalled memories', async () => {
  const physicalBodyMeta = {
    robotId: 'hw-1',
    environmentSessionId: 'shared-session',
    environmentId: 'attic-room',
    isSimulated: false,
  };
  const simBodyMeta = {
    robotId: 'sim-1',
    environmentSessionId: 'shared-session',
    environmentId: 'sim-world',
    isSimulated: true,
  };

  const conversationHistory = [
    // Untagged plain web chat turn (must remain intact!)
    {
      role: 'user',
      content: 'Plain web chat question before robotics',
      timestamp: '2026-12-19T10:00:00.000Z',
    },
    {
      role: 'assistant',
      content: 'Plain web chat answer before robotics',
      timestamp: '2026-12-19T10:00:05.000Z',
    },
    // Physical robot conversation turn & inner dialogue (must be EXCLUDED on simulator!)
    {
      role: 'system',
      content: '[Inner thought - reflection]: I see Greg holding a coffee mug on the physical camera.',
      timestamp: '2026-12-19T10:05:00.000Z',
      meta: {
        isInnerDialogue: true,
        originalRole: 'reflection',
        body: physicalBodyMeta,
      },
    },
    {
      role: 'user',
      content: 'Look around the physical workbench',
      timestamp: '2026-12-19T10:05:10.000Z',
      meta: { body: physicalBodyMeta },
    },
    {
      role: 'assistant',
      content: 'I see the soldering station and your mug on the physical workbench.',
      timestamp: '2026-12-19T10:05:15.000Z',
      meta: { body: physicalBodyMeta },
    },
    // Simulated robot conversation turn & inner dialogue (must be RETAINED on simulator!)
    {
      role: 'system',
      content: '[Inner thought - reflection]: Exploring the simulated courtyard pillars.',
      timestamp: '2026-12-19T10:10:00.000Z',
      meta: {
        isInnerDialogue: true,
        originalRole: 'reflection',
        body: simBodyMeta,
      },
    },
    {
      role: 'user',
      content: 'Walk toward the blue simulator pillar',
      timestamp: '2026-12-19T10:10:05.000Z',
      meta: { body: simBodyMeta },
    },
    {
      role: 'assistant',
      content: 'Moving toward the blue simulator pillar now.',
      timestamp: '2026-12-19T10:10:10.000Z',
      meta: { body: simBodyMeta },
    },
  ];

  const simObservation = {
    id: 'obs-sim-2',
    sessionId: 'shared-session',
    environmentId: 'sim-world',
    timestamp: '2026-12-19T10:12:00.000Z',
    capabilities: { actions: [] },
    state: {
      body: { robotId: 'sim-1', simulated: true },
    },
  };

  const recalledMemories = [
    {
      id: 'mem-phys-1',
      content: 'Earlier on physical robot hw-1 I saw a coffee mug on the workbench.',
      timestamp: '2026-12-19T10:05:15.000Z',
    },
  ];

  const result = await executeToolLoopContextInit(
    {
      origin: 'human',
      instruction: 'Hello, how are you?',
      observation: simObservation,
      conversationHistory,
      memories: recalledMemories,
    },
    {
      sessionId: 'shared-session',
      currentTime: '2026-12-19T10:12:00.000Z',
    },
  );

  // loopMessages = [system, ...dialoguePrefix, currentUserEnvelope]
  const dialoguePrefix = result.loopMessages.slice(1, -1);
  const prefixTexts = dialoguePrefix.map((m: any) => String(m.content));

  assert.ok(
    prefixTexts.includes('Plain web chat question before robotics'),
    'Untagged plain web chat user turns must remain intact',
  );
  assert.ok(
    prefixTexts.includes('Plain web chat answer before robotics'),
    'Untagged plain web chat assistant turns must remain intact',
  );
  assert.ok(
    prefixTexts.includes('Walk toward the blue simulator pillar'),
    'Same-body simulated turns must remain intact',
  );
  assert.ok(
    prefixTexts.includes('Moving toward the blue simulator pillar now.'),
    'Same-body simulated replies must remain intact',
  );
  assert.ok(
    !prefixTexts.some((t: string) => /physical workbench|soldering station/i.test(t)),
    `Physical-body turns must NOT leak into simulator dialoguePrefix: ${JSON.stringify(prefixTexts)}`,
  );

  const initialEnvelope = String(result.message);
  assert.match(initialEnvelope, /simulated courtyard pillars/i, 'Same-body inner dialogue must remain');
  assert.doesNotMatch(
    initialEnvelope,
    /coffee mug on the physical camera/i,
    'Physical-body inner dialogue must NOT leak into simulator recentInnerDialogue',
  );
  assert.match(
    initialEnvelope,
    /Earlier on physical robot hw-1 I saw a coffee mug/i,
    'Prior-body experiences recalled via episodic memory must remain accessible',
  );
});

test('empty non-human turn never masquerades as origin="human" / speaker="Greg" and skips tool-loop initialization cleanly', async () => {
  await import('../../nodes/index.js');
  const { environmentEventRequestNode } = await import('./body-event.node.js');
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js');

  const obs = {
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'ainekio-01',
    timestamp: '2026-12-22T20:50:38.000Z',
    capabilities: { actions: ['move', 'stop'] },
    feedback: [{
      id: 'fb-orphan',
      timestamp: '2026-12-22T20:50:38.000Z',
      type: 'completed',
      message: 'stop',
      actionId: 'qual-p4-hold-stop-b4fb33',
    }],
  };

  const turnOut = await environmentEventRequestNode.execute(
    {},
    { username: 'Ainekio', cognitiveMode: 'environment', userMessage: '', environmentObservation: obs } as any,
    { saveToBuffer: true },
  );
  assert.equal(turnOut.origin, 'none');
  assert.equal(turnOut.isHuman, false);
  assert.equal(turnOut.message, '');

  const initOut = await executeToolLoopContextInit(
    {
      origin: turnOut.origin,
      isHuman: turnOut.isHuman,
      instruction: turnOut.message,
      observation: obs,
      conversationHistory: [
        { role: 'user', content: "There's a line behind you." },
        { role: 'assistant', content: 'Next customer at the DMV counter!' },
      ],
    },
    { username: 'Ainekio', cognitiveMode: 'environment', sessionId: 'ainekio-01', currentTime: '2026-12-22T20:50:38.000Z' },
  );
  assert.equal(initOut.messages, null);
  assert.equal(initOut.loopMessages, null);
  assert.equal(initOut.context.origin, 'none');
  assert.equal(initOut.context.skipped, true);

  const dispOut = await embodiedToolDispatchNode.execute(
    {
      origin: turnOut.origin,
      instruction: turnOut.message,
      initialMessages: initOut.loopMessages,
      sessionId: 'ainekio-01',
      observation: obs,
    },
    { username: 'Ainekio', cognitiveMode: 'environment', sessionId: 'ainekio-01' } as any,
    {},
  );
  assert.equal(dispOut.dispatchState, null);
  assert.equal(dispOut.hasSpeech, false);
  assert.equal(dispOut.hasInnerThoughts, false);
});

test('buildToolLoopDialoguePrefixMessages preserves physical body_event wake turns across session boundaries while still stripping unprompted autonomy monologues', async () => {
  const bodyMeta = {
    robotId: 'ainekio-p4-e6ebe5',
    environmentSessionId: 'ainekio-01',
    environmentId: 'ainekio',
    isSimulated: false,
  };

  const conversationHistory = [
    {
      role: 'user',
      content: 'Raise one arm and then give me a speech about Abraham Lincoln, then raise another arm.',
      timestamp: '2026-12-22T23:30:00.000Z',
      meta: { body: bodyMeta },
    },
    {
      role: 'assistant',
      content: 'Raised one arm, spoke about Lincoln, and raised the other arm!',
      timestamp: '2026-12-22T23:30:35.000Z',
      meta: { body: bodyMeta },
    },
    // Unprompted autonomous monologue (must STILL be stripped so it never appends onto assistant reply!)
    {
      role: 'assistant',
      content: 'Quiet afternoon in the workshop.',
      timestamp: '2026-12-22T23:35:00.000Z',
      meta: {
        source: 'autonomy',
        origin: 'autonomy',
        dialogueSource: 'robot-autonomy-controller',
        body: bodyMeta,
      },
    },
    // Physical body_event wake across reboot boundary (has source:'autonomy' + origin:'body_event' + dialogueSource:'body-event')
    {
      role: 'assistant',
      content: "Just booted up and stretching my legs—everything's online and ready.",
      timestamp: '2026-12-22T23:45:00.000Z',
      meta: {
        source: 'autonomy',
        origin: 'body_event',
        dialogueSource: 'body-event',
        tags: ['body-event', 'wake'],
        body: bodyMeta,
      },
    },
  ];

  const obs = {
    id: 'obs-p4-after-wake',
    sessionId: 'ainekio-01',
    environmentId: 'ainekio',
    timestamp: '2026-12-22T23:47:01.000Z',
    capabilities: { actions: ['requestMotion', 'move', 'stop'] },
    state: {
      body: { robotId: 'ainekio-p4-e6ebe5', authenticated: true, simulated: false },
    },
  };

  const result = await executeToolLoopContextInit(
    {
      origin: 'human',
      instruction: 'Raise one arm and then give me a speech about Abraham Lincoln, then raise another arm.',
      observation: obs,
      conversationHistory,
    },
    {
      sessionId: 'ainekio-01',
      currentTime: '2026-12-22T23:47:01.000Z',
    },
  );

  const dialoguePrefix = result.loopMessages.slice(1, -1);
  assert.deepEqual(dialoguePrefix, [
    {
      role: 'user',
      content: 'Raise one arm and then give me a speech about Abraham Lincoln, then raise another arm.',
    },
    {
      role: 'assistant',
      content: 'Raised one arm, spoke about Lincoln, and raised the other arm!',
    },
    {
      role: 'user',
      content: '[Body event: wake]',
    },
    {
      role: 'assistant',
      content: "Just booted up and stretching my legs—everything's online and ready.",
    },
  ]);

  // Also verify multiple consecutive body_event turns get distinct [Body event: ...] boundaries and cap at 2 pairs instead of mega-concatenating 9 replies onto one assistant turn
  const { buildToolLoopDialoguePrefixMessages } = await import('../../environment-interface/tool-loop.js');
  const multiBodyPrefix = buildToolLoopDialoguePrefixMessages([
    { role: 'user', content: 'Pretend you are casting a spell.' },
    { role: 'assistant', content: 'Abraca-doggy!', meta: { origin: 'human' } },
    { role: 'assistant', content: 'Wake 1', meta: { origin: 'body_event', tags: ['body-event', 'wake'], executionId: 'ex-1' } },
    { role: 'assistant', content: 'Bump 1 step 1', meta: { origin: 'body_event', tags: ['body-event', 'rapid_movement'], executionId: 'ex-2' } },
    { role: 'assistant', content: 'Bump 1 step 2', meta: { origin: 'body_event', tags: ['body-event', 'rapid_movement'], executionId: 'ex-2' } },
    { role: 'assistant', content: 'Stall 1', meta: { origin: 'body_event', tags: ['body-event', 'servo_stall'], executionId: 'ex-3' } },
  ]);
  assert.deepEqual(multiBodyPrefix, [
    { role: 'user', content: 'Pretend you are casting a spell.' },
    { role: 'assistant', content: 'Abraca-doggy!' },
    { role: 'user', content: '[Body event: rapid_movement]' },
    { role: 'assistant', content: 'Bump 1 step 1\n\nBump 1 step 2' },
    { role: 'user', content: '[Body event: servo_stall]' },
    { role: 'assistant', content: 'Stall 1' },
  ]);
});

test('Purposeful Reasoning Step 1: human and idle body_event turns stay enableThinking=false (even with open objectives), while autonomy and emergency/interrupted-goal body_event turns enable thinking with token-0 system invariance', async () => {
  const baseObs = {
    id: 'obs-pr-1',
    sessionId: 'ainekio-01',
    environmentId: 'ainekio',
    timestamp: '2026-12-29T18:50:00.000Z',
    capabilities: { actions: ['move', 'stop', 'requestMotion', 'faceExpression'] },
    state: {
      body: { robotId: 'ainekio-p4-e6ebe5', authenticated: true, simulated: false },
    },
  };

  // 1. Interactive human turn -> enableThinking=false even when an open objective exists on graphExecution
  const humanWithOpenTask = await executeToolLoopContextInit(
    {
      origin: 'human',
      instruction: "My partner April's grandmother just died, so say something nice.",
      observation: baseObs,
    },
    {
      sessionId: 'ainekio-01',
      currentTime: '2026-12-29T18:50:01.000Z',
      graphExecution: {
        task: () => ({
          objectiveId: 'open-wake-obj',
          objective: 'Wake startup check',
          decision: { outcome: 'continue', reason: 'open', objectiveComplete: false },
        }),
      } as any,
    },
  );
  assert.equal(humanWithOpenTask.enableThinking, false);
  assert.equal(humanWithOpenTask.reasoningEffort, undefined);
  assert.equal(humanWithOpenTask.context.enableThinking, false);
  assert.equal(humanWithOpenTask.context.reasoningEffort, undefined);

  // 2. Idle body_event turns (wake, idle rapid_movement without interrupted goal) -> enableThinking=false
  const wakeTurn = await executeToolLoopContextInit(
    {
      origin: 'body_event',
      instruction: 'Body startup wake event received.',
      observation: baseObs,
      event: { name: 'body_event', data: { kind: 'wake', reason: 'boot' } },
    },
    {
      sessionId: 'ainekio-01',
      currentTime: '2026-12-29T18:50:02.000Z',
    },
  );
  assert.equal(wakeTurn.enableThinking, false);
  assert.equal(wakeTurn.reasoningEffort, undefined);

  const idleBumpTurn = await executeToolLoopContextInit(
    {
      origin: 'body_event',
      instruction: 'Physical body event received (rapid_movement).',
      observation: baseObs,
      event: { name: 'body_event', data: { kind: 'rapid_movement' } },
    },
    {
      sessionId: 'ainekio-01',
      currentTime: '2026-12-29T18:50:03.000Z',
    },
  );
  assert.equal(idleBumpTurn.enableThinking, false);
  assert.equal(idleBumpTurn.reasoningEffort, undefined);

  // 3. Emergency body_event (tipped, servo_stall) and interrupted active-goal body_event -> enableThinking=true, reasoningEffort='low'
  const emergencyTipped = await executeToolLoopContextInit(
    {
      origin: 'body_event',
      instruction: 'Physical body event received (tipped).',
      observation: baseObs,
      event: { name: 'body_event', data: { kind: 'tipped' } },
    },
    {
      sessionId: 'ainekio-01',
      currentTime: '2026-12-29T18:50:04.000Z',
    },
  );
  assert.equal(emergencyTipped.enableThinking, true);
  assert.equal(emergencyTipped.reasoningEffort, 'low');

  const interruptedGoalBump = await executeToolLoopContextInit(
    {
      origin: 'body_event',
      instruction: 'Physical body event received (rapid_movement).',
      observation: baseObs,
      event: { name: 'body_event', data: { kind: 'rapid_movement' } },
    },
    {
      sessionId: 'ainekio-01',
      currentTime: '2026-12-29T18:50:05.000Z',
      graphExecution: {
        task: () => ({
          objectiveId: 'walk-goal-1',
          objective: 'Walk toward the doorway',
          decision: { outcome: 'continue', reason: 'walking', objectiveComplete: false },
        }),
      } as any,
    },
  );
  assert.equal(interruptedGoalBump.enableThinking, true);
  assert.equal(interruptedGoalBump.reasoningEffort, 'low');

  // 4. Autonomy turn -> enableThinking=true, reasoningEffort='low'
  const autonomyTurn = await executeToolLoopContextInit(
    {
      origin: 'autonomy',
      instruction: 'Explore open room sector.',
      observation: baseObs,
    },
    {
      sessionId: 'ainekio-01',
      currentTime: '2026-12-29T18:50:06.000Z',
    },
  );
  assert.equal(autonomyTurn.enableThinking, true);
  assert.equal(autonomyTurn.reasoningEffort, 'low');

  // 5. Token-0 system prompt stays byte-identical across false <-> true transitions
  assert.equal(humanWithOpenTask.loopMessages[0].content, autonomyTurn.loopMessages[0].content);
  assert.equal(wakeTurn.loopMessages[0].content, emergencyTipped.loopMessages[0].content);
});

test('06:43-06:44 PM live regression: wake -> spoken/typed/inner human condolence turn sends chat_template_kwargs.enable_thinking=false and hadThinking=false across Step 1 and Step 2 even with open/parked objectives and static enableThinking=true', async () => {
  const fs = await import('node:fs');
  const http = await import('node:http');
  const os = await import('node:os');
  const path = await import('node:path');
  const { validateSvelteFlowGraph } = await import('../../graph/cognitive-graph-schema.js');
  const { executionDefinition } = await import('../../durable-execution/graph-contract.js');
  const { ExecutionStore } = await import('../../durable-execution/store.js');
  const { executeGraph } = await import('../../graph/graph-executor.js');
  const { saveBackendConfig, loadBackendConfig } = await import('../../models/llm-backend.js');
  const { setAuditEnabled } = await import('../../system/audit.js');
  const { createUser } = await import('../../auth/users.js');
  const { eventBus } = await import('../../infrastructure/event-bus/client.js');
  eventBus.disconnect();
  const {
    recordEnvironmentObservation,
    setEnvironmentBridgeEnabled,
    subscribeEnvironmentActions,
  } = await import('../../environment-interface/store.js');
  const { nodeExecutors } = await import('../../nodes/index.js');

  const wireRequests: Array<{ chat_template_kwargs: Record<string, unknown>; lastRole: string }> = [];
  let scriptedChoices: Array<Record<string, unknown>> = [];
  let choiceCursor = 0;

  const server = http.createServer((req, res) => {
    void (async () => {
      let body = '';
      for await (const chunk of req) body += chunk;
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body);
        wireRequests.push({
          chat_template_kwargs: parsed.chat_template_kwargs,
          lastRole: String(parsed.messages?.at(-1)?.role ?? ''),
        });
        const nextMsg = scriptedChoices[choiceCursor++] ?? { content: 'Done.' };
        res.end(JSON.stringify({
          model: 'qwen4-35b-a3b',
          choices: [{ message: nextMsg, finish_reason: Array.isArray((nextMsg as any).tool_calls) ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 },
          timings: { cache_n: 100, prompt_n: 20, predicted_n: 24 },
        }));
        return;
      }
      if (req.url?.startsWith('/v1/models')) {
        res.end(JSON.stringify({ data: [{ id: 'qwen4-35b-a3b', aliases: ['qwen4-35b-a3b'] }] }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    })();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;

  const prevBackend = loadBackendConfig();
  const backendCfgPath = path.join(tmpSpecRoot, 'etc', 'llm-backend.json');
  const prevBackendRaw = fs.existsSync(backendCfgPath) ? fs.readFileSync(backendCfgPath, 'utf8') : null;
  const auditDir = path.join(tmpSpecRoot, 'logs', 'audit');
  fs.rmSync(auditDir, { recursive: true, force: true });
  fs.mkdirSync(auditDir, { recursive: true });
  const originals = new Map<string, (...args: any[]) => Promise<any>>();
  let unsub: () => void = () => {};

  try {
    createUser('wire-reg-fixture', 'fixture-password', 'owner');
    const userEtcDir = path.join(tmpSpecRoot, 'profiles', 'wire-reg-fixture', 'etc');
    fs.mkdirSync(userEtcDir, { recursive: true });
    const baseModels = JSON.parse(fs.readFileSync(path.join(specRepoRoot, 'etc', 'models.json'), 'utf8'));
    for (const entry of Object.values(baseModels.models ?? {}) as Array<Record<string, unknown>>) {
      if (entry && typeof entry === 'object' && entry.provider === 'ollama') {
        entry.provider = 'llama-cpp';
        entry.model = 'qwen4-35b-a3b';
      }
    }
    fs.writeFileSync(path.join(userEtcDir, 'models.json'), JSON.stringify(baseModels, null, 2), 'utf8');
    const rawGraph = JSON.parse(fs.readFileSync(path.join(specRepoRoot, 'etc/cognitive-graphs/environment-mode.json'), 'utf8'));
    // Even if static properties.enableThinking were flipped to true in a saved graph, dynamic false must win on Step 1 & Step 2.
    const graphWithStaticTrue = structuredClone(rawGraph);
    const rmNode = graphWithStaticTrue.nodes.find((n: any) => n.id === 'reasoning-model');
    rmNode.data.properties.enableThinking = true;
    rmNode.data.properties.reasoningEffort = 'low';
    const envGraph = validateSvelteFlowGraph(graphWithStaticTrue);

    const obs = {
      id: 'obs-condolence-1',
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      sessionId: 'ainekio-01',
      timestamp: '2026-12-30T02:44:05.000Z',
      capabilities: { actions: ['faceExpression', 'requestMotion', 'stop', 'move', 'captureImage', 'sendText'] },
      text: [{ id: 'mic-1', source: 'player', text: "My partner April's grandmother just died, so say something nice about it, her.", channel: 'microphone', timestamp: '2026-12-30T02:44:05.000Z' }],
      state: { adapterConnected: true, body: { authenticated: true, robotId: 'ainekio-p4-e6ebe5', cameraReady: true, motionAvailable: true } },
    };
    setEnvironmentBridgeEnabled(true);
    recordEnvironmentObservation(obs as any);

    unsub = subscribeEnvironmentActions('ainekio-01', () => {});
    const replacements: Record<string, (...args: any[]) => Promise<any>> = {
      environment_bridge_input: async () => ({ observation: obs, sessionId: 'ainekio-01', isTriggeringObservation: false }),
      conversation_history: async () => ({ history: [] }),
      inner_dialogue_buffer: async (inputs: any) => ({ saved: true, persisted: true, entries: inputs.entries ?? [], passthrough: inputs.passthrough }),
      inner_dialogue_saver: async (inputs: any) => ({ saved: true, savedCount: Array.isArray(inputs.entries) ? inputs.entries.length : 0 }),
      tts: async () => ({ queued: true, itemId: 'tts-reg-1', delivery: { accepted: true, route: 'robot' } }),
      workflow_call: async () => ({ executed: true }),
      robot_status_out: async () => ({ persisted: true }),
    };
    for (const [k, fn] of Object.entries(replacements)) {
      const existing = nodeExecutors.get(k);
      if (existing) originals.set(k, existing);
      nodeExecutors.set(k, fn);
    }

    saveBackendConfig({
      ...prevBackend,
      activeBackend: 'llama-cpp',
      preferredLocalBackend: 'llama-cpp',
      llamaCpp: { ...prevBackend.llamaCpp, endpoint: `http://127.0.0.1:${port}`, model: 'qwen4-35b-a3b', enableThinking: true, capabilities: ['text', 'image'] },
    });
    setAuditEnabled(true);

    const runTwoStepTurn = async (turnContext: Record<string, any>, seedOpenObjective: boolean) => {
      const beforeIdx = wireRequests.length;
      choiceCursor = 0;
      scriptedChoices = [
        {
          content: '',
          reasoning_content: '',
          tool_calls: [
            { id: 'call_face_1', type: 'function', function: { name: 'control_posture_or_expression', arguments: '{"kind":"face_expression","expression":"love"}' } },
            { id: 'call_say_1', type: 'function', function: { name: 'speak_aloud', arguments: '{"text":"Her warmth lives on through April and everyone she loved.","mode":"conversation"}' } },
          ],
        },
        {
          content: '',
          reasoning_content: '',
          tool_calls: [
            { id: 'call_done_2', type: 'function', function: { name: 'complete_or_park_objective', arguments: '{"status":"completed","summary":"Offered warm condolence."}' } },
          ],
        },
      ];
      const store = new ExecutionStore(':memory:');
      const def = executionDefinition(envGraph);
      const rec = store.create('wire-reg-fixture', def);
      let lease = store.claim(rec.executionId, def);
      if (seedOpenObjective) {
        const seededTask = {
          objectiveId: 'stale-open-wake-goal',
          executionId: rec.executionId,
          objective: 'Earlier unfinished wake/autonomy objective',
          completionCriteria: 'Still open in state',
          instruction: 'Earlier wake check',
          source: 'autonomy',
          decision: { outcome: 'continue', reason: 'open', objectiveComplete: false },
          selectedAction: null,
          actionId: '',
          actionStatus: 'active',
          feedback: null,
          baselineFrame: null,
          updatedAt: '2026-12-30T02:43:30.000Z',
        };
        store.stmt('INSERT OR REPLACE INTO execution_task VALUES (?, ?, ?)').run(
          rec.executionId,
          'cp-seed',
          store.encodeDocument(rec.executionId, seededTask),
        );
      }
      try {
        let state = await executeGraph(envGraph, {
          username: 'wire-reg-fixture',
          cognitiveMode: 'environment',
          sessionId: 'ainekio-01',
          currentTime: '2026-12-30T02:44:06.000Z',
          ...turnContext,
        }, undefined, undefined, { store, lease });
        if (state.status === 'waiting') {
          const outbox = store.pendingDispatches().filter(d => d.executionId === rec.executionId);
          for (const eff of outbox) {
            const aid = eff.actionId || (eff.payload as any)?.input?.id;
            if (aid) {
              const ev = store.appendEvent(rec.executionId, {
                eventId: `ev-${aid}`,
                kind: 'physical_result',
                actionId: aid,
                payload: { feedback: { id: `fb-${aid}`, actionId: aid, type: 'completed', message: 'done', timestamp: '2026-12-30T02:44:07.000Z' } },
              });
              state = await executeGraph(envGraph, {}, undefined, undefined, { store, lease, resumeEventId: ev.eventId });
            }
          }
        }
        assert.equal(state.status, 'completed', state.error?.stack);
        return wireRequests.slice(beforeIdx);
      } finally {
        store.close();
      }
    };

    // 1. 06:43 PM wake turn (idle body_event) -> Step 1 + Step 2 both send enable_thinking: false
    const wakeWire = await runTwoStepTurn({
      origin: 'body_event',
      userMessage: '',
      environmentObservation: { ...obs, text: undefined, state: { ...obs.state, bodyEvent: { name: 'body_event', data: { kind: 'wake', reason: 'boot' } } } },
    }, false);
    assert.deepEqual(wakeWire.map(r => r.chat_template_kwargs), [{ enable_thinking: false }, { enable_thinking: false }]);

    // 2. 06:44 PM spoken microphone human condolence turn WITH open objective in ExecutionStore & resumedObjective -> Step 1 + Step 2 both send enable_thinking: false
    const spokenHumanWire = await runTwoStepTurn({
      userMessage: "My partner April's grandmother just died, so say something nice about it, her.",
      environmentObservation: obs,
      robotOperatorContext: { resumedObjective: { objectiveId: 'parked-1', objective: 'Old parked wake objective' } },
    }, true);
    assert.deepEqual(spokenHumanWire, [
      { chat_template_kwargs: { enable_thinking: false }, lastRole: 'user' },
      { chat_template_kwargs: { enable_thinking: false }, lastRole: 'tool' },
    ]);

    // 3. Typed chat UI (`origin: "persona-chat"`) and `composeTarget: "inner"` -> Step 1 + Step 2 both send enable_thinking: false
    const typedChatWire = await runTwoStepTurn({
      origin: 'persona-chat',
      userMessage: "My partner April's grandmother just died, so say something nice about it, her.",
      environmentObservation: { ...obs, text: undefined },
    }, true);
    assert.deepEqual(typedChatWire.map(r => r.chat_template_kwargs), [{ enable_thinking: false }, { enable_thinking: false }]);

    const innerComposeWire = await runTwoStepTurn({
      composeTarget: 'inner',
      userMessage: "Thinking quietly about April's grandmother.",
      environmentObservation: { ...obs, text: undefined },
    }, true);
    assert.deepEqual(innerComposeWire.map(r => r.chat_template_kwargs), [{ enable_thinking: false }, { enable_thinking: false }]);

    const auditEntries = fs.readdirSync(auditDir)
      .filter((f: string) => f.endsWith('.ndjson'))
      .flatMap((f: string) => fs.readFileSync(path.join(auditDir, f), 'utf8').trim().split('\n'))
      .filter(Boolean)
      .map((line: string) => JSON.parse(line))
      .filter((e: any) => e.event === 'llm_call');
    assert.equal(auditEntries.length, 8);
    assert.ok(auditEntries.every((e: any) => e.details.hadThinking === false && e.details.thinkingLength === 0));
  } finally {
    setAuditEnabled(false);
    for (const [k, fn] of originals) nodeExecutors.set(k, fn);
    unsub();
    setEnvironmentBridgeEnabled(false);
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (prevBackendRaw !== null) {
      fs.writeFileSync(backendCfgPath, prevBackendRaw, 'utf8');
    } else {
      fs.rmSync(backendCfgPath, { force: true });
    }
    eventBus.disconnect();
  }
});

test('Cycle 3 19:09 PST / 03:09Z clock attribution: tool_loop user envelope exposes local_time and time_zone alongside UTC timestamp while keeping messages[0] timestamp-free and filtering implausible COCO affordances', async () => {
  const prevTz = process.env.TZ;
  try {
    process.env.TZ = 'America/Los_Angeles';
    const utcEvening = '2026-12-30T03:09:00.000Z';
    const out = await executeToolLoopContextInit(
      {
        origin: 'autonomy',
        isHuman: false,
        instruction: 'Check the room quietly.',
        observation: {
          sessionId: 'ainekio-01',
          environmentId: 'ainekio',
          timestamp: utcEvening,
          capabilities: { actions: ['move', 'captureImage'] },
          state: {
            adapterConnected: true,
            body: { authenticated: true, robotId: 'ainekio-p4-e6ebe5', cameraReady: true, simulated: false },
            spatialCuriosity: {
              currentSector: 6,
              headingDeg: 270,
              secondsStationary: 75,
              sectors: Array.from({ length: 8 }, (_, sector) => ({ sector, observed: sector === 6 })),
              affordances: [
                { id: 'inspect:trk-toilet', kind: 'inspect_object', target: 'toilet', sector: 6, noveltyScore: 1.0, inspected: false },
                { id: 'inspect:trk-case', kind: 'inspect_object', target: 'suitcase', sector: 6, noveltyScore: 0.72, inspected: false },
              ],
              uninspectedObjects: [
                { trackId: 'trk-plane', label: 'aeroplane', sector: 6, inspected: false },
                { trackId: 'trk-case', label: 'suitcase', sector: 6, inspected: false },
              ],
            },
          },
        },
      },
      { currentTime: utcEvening, sessionId: 'ainekio-01' } as any,
      {},
    );
    assert.ok(Array.isArray(out.loopMessages));
    assert.equal(String(out.loopMessages[0].content).includes('2026'), false, 'messages[0] system prompt stays timestamp-free');
    const env = JSON.parse(String(out.loopMessages.at(-1)!.content));
    assert.equal(Object.keys(env).at(-1), 'timestamp', 'Mutable timestamp remains the final key of the user envelope');
    assert.equal(env.timestamp, utcEvening);
    assert.equal(env.time_zone, 'America/Los_Angeles');
    assert.match(String(env.local_time), /Dec 29 2026 19:09:00 GMT-0800/);
    assert.equal(env.robot?.curiosity?.top_affordance?.target, 'suitcase');
    assert.equal(JSON.stringify(env.robot?.curiosity ?? {}).includes('toilet'), false);
    assert.equal(JSON.stringify(env.robot?.curiosity ?? {}).includes('aeroplane'), false);
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }
});

test('Inner Dialogue Buffer strictly caps role:reasoning at <= 25.0% of retained messages (never 16/62 = 25.8%)', async () => {
  const { createUser } = await import('../../auth/users.js');
  const { loadBufferForUser } = await import('../../buffers/conversation-buffer.js');
  const { InnerDialogueBufferNode } = await import('../output/inner-dialogue-buffer.node.js');
  createUser('inner-cap-25pct', 'fixture-password', 'standard');

  const entries = [
    ...Array.from({ length: 46 }, (_, idx) => ({
      role: 'thought' as const,
      content: `Companion thought ${idx}`,
      meta: { idempotencyKey: `thought-${idx}`, source: 'agent' },
    })),
    ...Array.from({ length: 20 }, (_, idx) => ({
      role: 'reasoning' as const,
      content: `Scratchpad reasoning ${idx}`,
      meta: { idempotencyKey: `reasoning-${idx}`, source: 'agent' },
    })),
  ];
  await InnerDialogueBufferNode.execute({ entries }, { username: 'inner-cap-25pct' } as any, {});
  const buffer = loadBufferForUser('inner-cap-25pct', 'inner');
  const reasoningCount = buffer.messages.filter(m => m.role === 'reasoning').length;
  const ratio = reasoningCount / buffer.messages.length;
  assert.ok(
    ratio <= 0.25,
    `Expected reasoning ratio <= 0.25, got ${reasoningCount}/${buffer.messages.length} (${(ratio * 100).toFixed(2)}%)`,
  );
  assert.equal(reasoningCount, 15);
  assert.equal(buffer.messages.length, 61);
});

test('OBD-II diagnostics stay zero-token when healthy, project compact warning lamps/codes in baseline, and return full details via sense_environment', async () => {
  const { compactRobotBaseline } = await import('../../environment-interface/tool-loop.js');
  const { buildImmediateSenseSnapshot } = await import('./embodied-dispatch-sense.js');

  const baseObs: any = {
    environmentId: 'robot',
    adapter: 'ainekio-gateway',
    sessionId: 'obd-sense-01',
    timestamp: '2027-01-02T02:00:00.000Z',
    capabilities: { actions: ['move', 'stop'], movement: true, visual: true },
    state: {
      body: { authenticated: true, robotId: 'ainekio-p4-e6ebe5', cameraReady: true },
      gateway: {
        robots: {
          'ainekio-p4-e6ebe5': {
            epoch: 1,
            connection_state: 'online',
            status: { state: 'ready', vbat: 8.1, power_monitor_ready: true },
          },
        },
      },
    },
  };

  const healthyBaseline = compactRobotBaseline(baseObs);
  assert.ok(healthyBaseline);
  assert.equal('warnings' in healthyBaseline, false, 'Healthy baseline must omit warnings for zero token overhead');
  const healthySense = buildImmediateSenseSnapshot('', baseObs);
  assert.equal('diagnostics' in healthySense, false, 'Healthy sense_environment snapshot must omit diagnostics');

  const faultedObs = structuredClone(baseObs);
  faultedObs.state.gateway.robots['ainekio-p4-e6ebe5'].obd2_summary = {
    mil: 'amber',
    active_count: 1,
    lamps: [{ key: 'service_soon', label: 'Paw-lignment', level: 'amber' }],
    codes: [{
      code: 'S0404',
      lamp: 'service_soon',
      severity: 'amber',
      title: 'Rear right carrier [J4 / PCA4 / C8] Saved NVS Calibration Out of Study-A Spec',
      joint_id: 4,
    }],
  };
  faultedObs.state.gateway.robots['ainekio-p4-e6ebe5'].status.stalled_joints = [4];

  const faultedBaseline = compactRobotBaseline(faultedObs);
  assert.deepEqual(faultedBaseline?.warnings, {
    mil: 'amber',
    lamps: ['Paw-lignment'],
    codes: ['S0404'],
  });

  const faultedSense = buildImmediateSenseSnapshot('', faultedObs);
  assert.deepEqual(faultedSense.diagnostics, {
    mil: 'amber',
    active_count: 1,
    lamps: [{ key: 'service_soon', label: 'Paw-lignment', level: 'amber' }],
    codes: [{
      code: 'S0404',
      lamp: 'service_soon',
      severity: 'amber',
      title: 'Rear right carrier [J4 / PCA4 / C8] Saved NVS Calibration Out of Study-A Spec',
      joint_id: 4,
    }],
    stalled_joints: [4],
  });
});
