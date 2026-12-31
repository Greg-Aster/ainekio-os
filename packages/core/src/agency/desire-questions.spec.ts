import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const previousRoot = process.env.METAHUMAN_ROOT;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-desire-questions-'));
process.env.METAHUMAN_ROOT = tempRoot;

const { registerProfileStorageConfigGetter } = await import('../storage/path-builder.js');
const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);

const username = 'question-fixture';
fs.mkdirSync(path.join(tempRoot, 'profiles', username), { recursive: true });
registerProfileStorageConfigGetter(candidate => (
  candidate === username ? { path: path.join(tempRoot, 'profiles', username), type: 'internal' } : undefined
));

import type { Desire } from './types.js';
const {
  needsClarifyingQuestions,
  parseDesireQuestionsResponse,
  recordDesireClarifyingReplyIfQuestioning,
} = await import('./desire-questions.js');
const {
  listScratchpadEntries,
  loadDesire,
  saveDesire,
} = await import('./storage.js');

after(() => {
  eventBus.disconnect();
  fs.rmSync(tempRoot, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.METAHUMAN_ROOT;
  else process.env.METAHUMAN_ROOT = previousRoot;
});

function desire(overrides: Partial<Desire> = {}): Desire {
  return {
    id: 'desire-test',
    title: 'Prepare a field test',
    description: 'Prepare and document a bounded field test with measurable acceptance criteria.',
    reason: 'Validate the current implementation.',
    metrics: {} as Desire['metrics'],
    source: 'task',
    strength: 0.8,
    baseWeight: 1,
    threshold: 0.7,
    decayRate: 0.01,
    lastReviewedAt: '2026-08-25T00:00:00.000Z',
    reinforcements: 1,
    runCount: 1,
    risk: 'low',
    requiredTrustLevel: 'suggest',
    status: 'planning',
    createdAt: '2026-08-25T00:00:00.000Z',
    updatedAt: '2026-08-25T00:00:00.000Z',
    ...overrides,
  };
}

test('question policy does not compete with pending or completed question rounds', () => {
  assert.deepEqual(needsClarifyingQuestions(desire()), {
    needs: false,
    reason: 'Desire is clear and low-risk',
  });

  assert.deepEqual(needsClarifyingQuestions(desire({ risk: 'high' })), {
    needs: true,
    reason: 'Risk level is high',
  });

  const pending = desire({
    clarifyingQuestions: {
      phase: 'before_planning',
      questions: [{ id: 'q-existing', text: 'When?', type: 'free_text', required: true }],
      answers: [],
    },
  });
  assert.equal(needsClarifyingQuestions(pending).needs, false);

  const answered = desire({
    clarifyingQuestions: {
      phase: 'before_planning',
      questions: [],
      answers: [{ questionId: 'q-existing', answer: 'Tomorrow', answeredAt: '2026-08-25T01:00:00.000Z' }],
    },
  });
  assert.equal(needsClarifyingQuestions(answered).needs, false);
});

test('question response parser accepts only the explicit model contract', () => {
  const questions = parseDesireQuestionsResponse(`Result:
[
  {"text":" When should this start? ","type":"free_text","required":true},
  {"text":"Which environment?","type":"choice","required":false,"options":[" Lab ","Field"]}
]`);

  assert.equal(questions.length, 2);
  assert.equal(questions[0].text, 'When should this start?');
  assert.match(questions[0].id, /^q-[0-9a-f]{8}$/);
  assert.deepEqual(questions[1].options, ['Lab', 'Field']);

  assert.throws(
    () => parseDesireQuestionsResponse('No structured questions were returned.'),
    /did not contain a JSON array/,
  );
  assert.throws(
    () => parseDesireQuestionsResponse('[{"text":"When?","type":"free_text"}]'),
    /must declare whether it is required/,
  );
  assert.throws(
    () => parseDesireQuestionsResponse('[{"text":"Where?","type":"choice","required":true,"options":["Only one"]}]'),
    /at least two options/,
  );
  assert.throws(
    () => parseDesireQuestionsResponse('[{"text":"When?","type":"unsupported","required":true}]'),
    /unsupported type/,
  );
});

test('recordDesireClarifyingReplyIfQuestioning updates manifest, metrics, and scratchpad in order and stops when completed', async () => {
  const missing = await recordDesireClarifyingReplyIfQuestioning('desire-does-not-exist', 'Hello', username);
  assert.deepEqual(missing, { recorded: false, desireId: 'desire-does-not-exist' });

  const nonQuestioning = desire({ id: 'desire-planning', status: 'planning' });
  await saveDesire(nonQuestioning, username);
  assert.deepEqual(
    await recordDesireClarifyingReplyIfQuestioning(nonQuestioning.id, 'Not questioning', username),
    { recorded: false, desireId: nonQuestioning.id },
  );

  const target = desire({
    id: 'desire-clarify-two',
    status: 'questioning',
    metrics: {
      userInputCount: 0,
      lastActivityAt: '2026-08-25T00:00:00.000Z',
    } as Desire['metrics'],
    clarifyingQuestions: {
      phase: 'before_planning',
      questions: [
        { id: 'q-1', text: 'When should we start?', type: 'free_text', required: true },
        { id: 'q-2', text: 'Any constraints?', type: 'free_text', required: false },
      ],
      answers: [],
    },
  });
  await saveDesire(target, username);

  const first = await recordDesireClarifyingReplyIfQuestioning(target.id, 'Tomorrow morning', username);
  assert.deepEqual(first, { recorded: true, desireId: target.id, questionId: 'q-1', completed: false });
  const afterFirst = await loadDesire(target.id, username);
  assert.equal(afterFirst?.clarifyingQuestions?.answers.length, 1);
  assert.equal(afterFirst?.clarifyingQuestions?.answers[0].answer, 'Tomorrow morning');
  assert.equal(afterFirst?.clarifyingQuestions?.completedAt, undefined);
  assert.equal(afterFirst?.metrics.userInputCount, 1);
  assert.equal(afterFirst?.scratchpad?.entryCount, 1);
  assert.equal(afterFirst?.scratchpad?.lastEntryType, 'questions_answered');

  const second = await recordDesireClarifyingReplyIfQuestioning(target.id, 'Keep it offline', username);
  assert.deepEqual(second, { recorded: true, desireId: target.id, questionId: 'q-2', completed: true });
  const afterSecond = await loadDesire(target.id, username);
  assert.equal(afterSecond?.clarifyingQuestions?.answers.length, 2);
  assert.equal(afterSecond?.clarifyingQuestions?.answers[1].answer, 'Keep it offline');
  assert.ok(afterSecond?.clarifyingQuestions?.completedAt);
  assert.equal(afterSecond?.metrics.userInputCount, 2);
  assert.equal(afterSecond?.scratchpad?.entryCount, 2);

  // Repeated reply after all questions are answered is a no-op
  const third = await recordDesireClarifyingReplyIfQuestioning(target.id, 'Extra reply', username);
  assert.deepEqual(third, { recorded: false, desireId: target.id });
  const afterThird = await loadDesire(target.id, username);
  assert.equal(afterThird?.clarifyingQuestions?.answers.length, 2);
  assert.equal(afterThird?.metrics.userInputCount, 2);

  const scratchpadEntries = await listScratchpadEntries(target.id, username);
  assert.equal(scratchpadEntries.length, 2);
});
