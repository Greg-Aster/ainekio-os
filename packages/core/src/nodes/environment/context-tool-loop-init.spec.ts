import assert from 'node:assert/strict';
import test from 'node:test';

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
