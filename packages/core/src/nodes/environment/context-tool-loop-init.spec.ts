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
