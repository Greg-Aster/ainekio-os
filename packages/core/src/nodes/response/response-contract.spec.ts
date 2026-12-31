import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { withUserContext } from '../../storage/context.js';
import { registerProfileStorageConfigGetter, systemPaths } from '../../storage/path-builder.js';
import { getProfileStorageConfig } from '../../auth/users.js';
import { CardContextLoaderNode } from './card-context-loader.node.js';
import { ResponseActionRouterNode, validateResponseAction } from './response-action-router.node.js';
import { ResponseLLMNode, parseBigBrotherResponse, parseLocalResponse } from './response-llm.node.js';

test('Big Brother response parsing requires an explicit action contract', () => {
  assert.deepEqual(
    parseBigBrotherResponse('Thanks for explaining.\n```json\n{"suggestedAction":"resolve_answer","actionData":{"topicExplored":"music"}}\n```'),
    {
      response: 'Thanks for explaining.',
      suggestedAction: 'resolve_answer',
      actionData: { topicExplored: 'music' },
    },
  );

  assert.throws(
    () => parseBigBrotherResponse('Thanks for explaining.'),
    /missing its required JSON action block/,
  );
});

test('local response parsing rejects malformed and incomplete output', () => {
  assert.deepEqual(
    parseLocalResponse(JSON.stringify({
      response: 'I saved your answer.',
      suggestedAction: 'save_answer',
      actionData: { answerComplete: true },
    })),
    {
      response: 'I saved your answer.',
      suggestedAction: 'save_answer',
      actionData: { answerComplete: true },
    },
  );

  assert.throws(() => parseLocalResponse('not json'), /invalid JSON/);
  assert.throws(
    () => parseLocalResponse(JSON.stringify({ response: 'Missing action', actionData: {} })),
    /no suggestedAction/,
  );
});

test('response actions reject unsupported card and action combinations', () => {
  assert.doesNotThrow(() => validateResponseAction('desire_plan', 'revise_plan'));
  assert.doesNotThrow(() => validateResponseAction('curiosity_response', 'resolve_answer'));
  assert.throws(
    () => validateResponseAction('desire_plan', 'create_task'),
    /Unsupported desire_plan action/,
  );
  assert.throws(
    () => validateResponseAction('agency_notification', 'acknowledge'),
    /Unsupported response card type/,
  );
});

test('desire plan approval requires the owner role before mutation', async () => {
  await assert.rejects(
    () => ResponseActionRouterNode.execute({
      cardType: 'desire_plan',
      suggestedAction: 'approve_plan',
      actionData: { userApproves: true },
      desire: { id: 'desire-one', status: 'reviewing' },
      userId: 'profile-a',
      responseBuffer: { id: 'buffer-one' },
      response: 'I will proceed.',
      cardData: { desireId: 'desire-one' },
      message: 'I approve this plan.',
    }, { userRole: 'standard' }),
    /Owner role required/,
  );
});

test('clarification actions do not mutate Desire state', async () => {
  const clarifyingDesire = {
    id: 'desire-one',
    status: 'questioning',
    clarifyingQuestions: {
      questions: [{ id: 'question-one', text: 'Which option?', required: true }],
      answers: [],
    },
  };
  const detail = await ResponseActionRouterNode.execute({
    cardType: 'clarifying_questions',
    suggestedAction: 'request_more_detail',
    actionData: { answerComplete: false },
    desire: clarifyingDesire,
    userId: 'profile-a',
    responseBuffer: { id: 'buffer-one' },
    response: 'Could you say more?',
    cardData: { desireId: 'desire-one' },
    message: 'Maybe the first one.',
  }, { userRole: 'standard' });
  assert.equal(detail.updatedDesire, clarifyingDesire);
  assert.equal(detail.pipelineTriggered, false);
  assert.equal(clarifyingDesire.clarifyingQuestions.answers.length, 0);

  const rejectedDesire = { id: 'desire-two', status: 'rejected' };
  const rejection = await ResponseActionRouterNode.execute({
    cardType: 'desire_rejection',
    suggestedAction: 'request_clarification',
    actionData: {},
    desire: rejectedDesire,
    userId: 'profile-a',
    responseBuffer: { id: 'buffer-two' },
    response: 'What would you like changed?',
    cardData: { desireId: 'desire-two' },
    message: 'I disagree.',
  }, { userRole: 'standard' });
  assert.equal(rejection.updatedDesire, rejectedDesire);
  assert.equal(rejection.pipelineTriggered, false);
});

test('H4 + M8 + L5: ResponseActionRouterNode enforces verified owner/ALS role, blocks prototype keys, honors AbortSignal, and ResponseLLMNode has red palette', async t => {
  // M8: inherited Object.prototype property names are not treated as valid card types
  for (const protoKey of ['toString', 'constructor', '__proto__', 'valueOf']) {
    assert.throws(
      () => validateResponseAction(protoKey, 'acknowledge'),
      /Unsupported response card type/,
    );
  }

  // L5: LLM node palette is Red (#ef4444 / #991b1b)
  assert.equal(ResponseLLMNode.color, '#ef4444');
  assert.equal(ResponseLLMNode.bgColor, '#991b1b');

  // Set up temporary users DB with owner, standard, and guest
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-response-h4-'));
  const prevUsersDb = systemPaths.usersDb;
  const ownerRoot = path.join(base, 'owner');
  const stdRoot = path.join(base, 'standard');
  fs.mkdirSync(ownerRoot, { recursive: true });
  fs.mkdirSync(stdRoot, { recursive: true });
  const usersDb = path.join(base, 'users.json');
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [
      { id: 'u-owner', username: 'resp-owner', role: 'owner', createdAt: '2026-01-01T00:00:00.000Z', metadata: { profileStorage: { path: ownerRoot, type: 'internal' } } },
      { id: 'u-std', username: 'resp-std', role: 'standard', createdAt: '2026-01-01T00:00:00.000Z', metadata: { profileStorage: { path: stdRoot, type: 'internal' } } },
      { id: 'u-guest', username: 'guest', role: 'guest', createdAt: '2026-01-01T00:00:00.000Z', metadata: {} },
    ],
  }));
  systemPaths.usersDb = usersDb;
  registerProfileStorageConfigGetter(getProfileStorageConfig);
  t.after(() => {
    systemPaths.usersDb = prevUsersDb;
    fs.rmSync(base, { recursive: true, force: true });
  });

  const clarifyingDesire = {
    id: 'desire-h4',
    status: 'questioning',
    clarifyingQuestions: {
      questions: [{ id: 'q1', text: 'Which room?', required: true }],
      answers: [],
    },
  };

  // Spoofed context.userRole: 'owner' MUST be rejected when ALS is standard (or registered user is standard / unverified)
  await withUserContext({ userId: 'u-std', username: 'resp-std', role: 'standard' }, async () => {
    await assert.rejects(
      () => ResponseActionRouterNode.execute({
        cardType: 'desire_plan',
        suggestedAction: 'approve_plan',
        actionData: { userApproves: true },
        desire: { id: 'desire-h4', status: 'reviewing' },
        userId: 'resp-std',
        responseBuffer: { id: 'buf-1' },
        response: 'Approved.',
        cardData: { desireId: 'desire-h4' },
        message: 'Approve',
      }, { username: 'resp-std', userRole: 'owner' }),
      /Owner role required/,
    );

    // Clarifying question mutations require owner role
    await assert.rejects(
      () => ResponseActionRouterNode.execute({
        cardType: 'clarifying_questions',
        suggestedAction: 'save_answer',
        actionData: { answerComplete: true, summary: 'Kitchen' },
        desire: clarifyingDesire,
        userId: 'resp-std',
        responseBuffer: { id: 'buf-1' },
        response: 'Noted.',
        cardData: { desireId: 'desire-h4' },
        message: 'The kitchen.',
      }, { username: 'resp-std', userRole: 'owner' }),
      /Owner role required/,
    );

    // Curiosity answer resolution requires owner role
    await assert.rejects(
      () => ResponseActionRouterNode.execute({
        cardType: 'curiosity_response',
        suggestedAction: 'resolve_answer',
        actionData: { topicExplored: 'rooms' },
        userId: 'resp-std',
        responseBuffer: { id: 'buf-1' },
        response: 'Thanks!',
        cardData: { questionId: 'cur-1', questionText: 'What room?' },
        message: 'Kitchen.',
      }, { username: 'resp-std', userRole: 'owner' }),
      /Owner role required/,
    );
  });

  // Guest blocked even on non-owner/curiosity handlers
  await withUserContext({ userId: 'u-guest', username: 'guest', role: 'guest' }, async () => {
    await assert.rejects(
      () => ResponseActionRouterNode.execute({
        cardType: 'curiosity_response',
        suggestedAction: 'resolve_answer',
        actionData: {},
        userId: 'guest',
        responseBuffer: { id: 'buf-1' },
        response: 'Thanks!',
        cardData: { questionId: 'cur-1' },
        message: 'Guest reply',
      }, { username: 'guest', userRole: 'owner' }),
      /Owner role required|Guest users cannot/,
    );
  });

  // Pre-aborted signal rejects cleanly in ResponseActionRouterNode and leaves zero orphaned buffers in CardContextLoaderNode
  const controller = new AbortController();
  controller.abort(new DOMException('Cancelled by caller', 'AbortError'));
  await assert.rejects(
    () => ResponseActionRouterNode.execute({
      cardType: 'desire_plan',
      suggestedAction: 'request_clarification',
      actionData: {},
      desire: { id: 'desire-h4', status: 'reviewing' },
      userId: 'resp-owner',
      responseBuffer: { id: 'buf-1' },
      response: 'Clarify?',
      cardData: { desireId: 'desire-h4' },
      message: 'Wait',
    }, { username: 'resp-owner', abortSignal: controller.signal }),
    /Cancelled by caller|AbortError/,
  );

  await assert.rejects(
    () => CardContextLoaderNode.execute({
      cardType: 'curiosity_response',
      cardData: { questionId: 'cur-1', questionText: 'Why?' },
      message: 'Because.',
      userId: 'resp-owner',
    }, { username: 'resp-owner', abortSignal: controller.signal }),
    /Cancelled by caller|AbortError/,
  );
  const bufferDir = path.join(ownerRoot, 'state', 'response-buffers');
  const orphanedFiles = fs.existsSync(bufferDir) ? fs.readdirSync(bufferDir) : [];
  assert.equal(orphanedFiles.length, 0, 'Aborted CardContextLoaderNode must not leave orphaned response buffers');
});
