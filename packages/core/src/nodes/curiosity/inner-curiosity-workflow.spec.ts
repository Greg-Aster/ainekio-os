import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { RouterCallOptions, RouterMessage } from '../../model-router.js';
import { registerProfileStorageConfigGetter, systemPaths } from '../../path-builder.js';
import { initializeEncryption, lockProfile } from '../../encryption.js';
import { getProfileStorageConfig } from '../../users.js';

import {
  executeInnerCuriosityAnswerGenerator,
} from './inner-curiosity-answer-generator.node.js';
import {
  executeInnerCuriosityComplete,
  executeInnerCuriosityNoMemories,
  executeInnerCuriosityPrepare,
  executeInnerCuriosityState,
  type InnerCuriosityReceipt,
} from './inner-curiosity-lifecycle.node.js';
import {
  executeInnerCuriosityMemorySearch,
} from './inner-curiosity-memory-search.node.js';
import {
  executeInnerCuriosityQuestionGenerator,
} from './inner-curiosity-question-generator.node.js';
import { executeCuriosityWeightedSampler } from './curiosity-weighted-sampler.node.js';

const NOW = '2026-09-03T16:00:00.000Z';
const CONTEXT = {
  username: 'test-user',
  userId: 'test-user',
  cognitiveMode: 'agent' as const,
  executionId: 'task-stable',
  executionTimestamp: NOW,
  requestedExecutionTimestamp: NOW,
  idempotencyKey: 'inner-curiosity:test-user:task-stable',
};
const DIAGNOSTICS = {
  filesConsidered: 1,
  filesRead: 1,
  skippedMalformed: 0,
  skippedOversize: 0,
  skippedGenerated: 0,
  skippedEmpty: 0,
};
const MEMORIES = [{ id: 'memory-1', content: 'A grounded recent experience.' }];
const SEARCH_RESULTS = [{ id: 'memory-2', text: 'A related indexed memory.' }];

test('state owns configuration plus completed and prepared retry admission', async t => {
  await t.test('disabled', async () => {
    const result = await executeInnerCuriosityState({}, CONTEXT, {}, {
      loadConfig: () => ({
        maxOpenQuestions: 3,
        researchMode: 'local',
        innerQuestionMode: 'off',
        minTrustLevel: 'observe',
      }),
      loadReceipt: () => null,
    });
    assert.equal(result.shouldGenerate, false);
    assert.deepEqual(result.outcome, {
      status: 'skipped',
      username: 'test-user',
      executionId: 'task-stable',
      reason: 'disabled',
    });
  });

  await t.test('prepared retry does not require a newly generated timestamp to match', async () => {
    const receipt: InnerCuriosityReceipt = {
      schemaVersion: 1,
      kind: 'inner-curiosity-execution',
      status: 'prepared',
      executionId: 'task-stable',
      idempotencyKey: CONTEXT.idempotencyKey,
      username: 'test-user',
      timestamp: NOW,
      question: 'What changed?',
      answer: 'One bounded answer.',
      innerDialogue: 'What changed? One bounded answer.',
      sourceMemoryIds: ['memory-1'],
      searchResultIds: ['memory-2'],
      sampling: DIAGNOSTICS,
      preparedAt: NOW,
    };
    const result = await executeInnerCuriosityState({}, {
      ...CONTEXT,
      executionTimestamp: '2026-09-03T16:05:00.000Z',
      requestedExecutionTimestamp: undefined,
    }, {}, {
      loadConfig: () => { throw new Error('configuration should not be loaded during retry'); },
      loadReceipt: () => receipt,
    });
    assert.equal(result.status, 'prepared');
    assert.equal(result.deduplicated, true);
    assert.equal(result.prepared, receipt);
  });

  await t.test('an explicitly conflicting coordinator timestamp fails', async () => {
    const receipt: InnerCuriosityReceipt = {
      schemaVersion: 1,
      kind: 'inner-curiosity-execution',
      status: 'completed',
      executionId: 'task-stable',
      idempotencyKey: CONTEXT.idempotencyKey,
      username: 'test-user',
      timestamp: NOW,
      question: 'What changed?',
      answer: 'One bounded answer.',
      innerDialogue: 'What changed? One bounded answer.',
      sourceMemoryIds: ['memory-1'],
      searchResultIds: ['memory-2'],
      sampling: DIAGNOSTICS,
      preparedAt: NOW,
      completedAt: NOW,
    };
    await assert.rejects(
      executeInnerCuriosityState({}, {
        ...CONTEXT,
        executionTimestamp: '2026-09-03T16:05:00.000Z',
        requestedExecutionTimestamp: '2026-09-03T16:05:00.000Z',
      }, {}, {
        loadConfig: () => { throw new Error('configuration should not be loaded'); },
        loadReceipt: () => receipt,
      }),
      /identity conflicts/,
    );
  });
});

test('saved receipts with the former truncation diagnostic remain readable without rewriting them', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-curiosity-receipt-'));
  const username = `inner-curiosity-receipt-${process.pid}`;
  const executionId = 'retained-execution';
  const idempotencyKey = `inner-curiosity:${username}:${executionId}`;
  const directory = path.join(root, 'state', 'inner-curiosity');
  fs.mkdirSync(directory, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined);
  const filename = path.join(directory, `${createHash('sha256').update(idempotencyKey).digest('hex')}.json`);
  const saved = JSON.stringify({ schemaVersion: 1, kind: 'inner-curiosity-execution', status: 'completed',
    username, executionId, idempotencyKey, timestamp: NOW, question: 'A retained question.', answer: 'Its retained answer.',
    innerDialogue: 'A retained result.', sourceMemoryIds: ['source'], searchResultIds: ['related'],
    sampling: { ...DIAGNOSTICS, truncatedContent: 2 }, preparedAt: NOW, completedAt: NOW });
  fs.writeFileSync(filename, saved);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await executeInnerCuriosityState({}, { ...CONTEXT, username, userId: username, executionId, idempotencyKey });
    assert.equal(result.status, 'completed');
    assert.equal((result.outcome as any).deduplicated, true);
    assert.equal(fs.readFileSync(filename, 'utf8'), saved);
  }
});

test('question, search, and answer cognition stays inside registered nodes', async () => {
  let questionMessages: RouterMessage[] = [];
  const questionResult = await executeInnerCuriosityQuestionGenerator({
    memories: MEMORIES,
    personaLoaded: true,
    identity: { name: 'Test Persona' },
  }, CONTEXT, {}, {
    callModel: (async (request: RouterCallOptions) => {
      questionMessages = request.messages;
      return { content: 'What connection is worth examining?' };
    }) as any,
  });
  assert.equal(questionResult.question, 'What connection is worth examining?');
  assert.equal(typeof questionMessages[0].content, 'string');
  assert.equal(typeof questionMessages[1].content, 'string');
  assert.match(questionMessages[0].content as string, /Test Persona/);
  assert.match(questionMessages[1].content as string, /grounded recent experience/i);

  const searchedTerms: string[] = [];
  const searchResult = await executeInnerCuriosityMemorySearch({
    question: questionResult.question,
  }, CONTEXT, { maxTerms: 2, resultsPerTerm: 2, maxResults: 2 }, {
    query: (async (term: string) => {
      searchedTerms.push(term);
      return [{ item: SEARCH_RESULTS[0], score: 1 }];
    }) as any,
  });
  assert.ok(searchedTerms.length > 0);
  assert.deepEqual(searchResult.searchResults, SEARCH_RESULTS);

  let answerMessages: RouterMessage[] = [];
  const answerResult = await executeInnerCuriosityAnswerGenerator({
    question: questionResult.question,
    personaName: questionResult.personaName,
    memories: MEMORIES,
    searchResults: searchResult.searchResults,
  }, CONTEXT, {}, {
    callModel: (async (request: RouterCallOptions) => {
      answerMessages = request.messages;
      return { content: 'The evidence supports one cautious connection.' };
    }) as any,
  });
  assert.equal(answerResult.answer, 'The evidence supports one cautious connection.');
  assert.equal(typeof answerMessages[1].content, 'string');
  assert.match(answerMessages[1].content as string, /related indexed memory/i);
});

test('question and answer retain dated attributed evidence and the original delegated purpose', async () => {
  const memories = [
    { id: 'spoken-joke', timestamp: '2026-09-01T12:00:00Z', type: 'conversation', role: 'assistant',
      source: 'conversation', cognitiveMode: 'environment', content: 'My left actuator has forgotten arithmetic.' },
    { id: 'unattributed', content: 'A record without speaker or time.' },
  ];
  const indexed = { id: 'past-connection', timestamp: '2026-08-30T12:00:00Z', memoryType: 'inner_dialogue',
    role: 'reflection', source: 'autonomy', text: `An earlier disconnected-body observation. ${'Historical context. '.repeat(40)}The old observation does not describe the present connection.`,
    vector: [0.25, 0.75] };
  const taskBrief = JSON.stringify({ instruction: 'Examine the reported right actuator concern.',
    observed: 'Source observation at 2026-09-03T15:59:00Z.', decidedAt: NOW });
  const messages: RouterMessage[][] = [];
  const callModel = (async (request: RouterCallOptions) => {
    messages.push(request.messages);
    return { content: messages.length === 1 ? 'What does the report establish?' : 'The records have different sources and dates.' };
  }) as any;
  const question = await executeInnerCuriosityQuestionGenerator({ memories, taskBrief,
    personaLoaded: true, identity: { name: 'Test Persona' } }, CONTEXT, {}, { callModel });
  const search = await executeInnerCuriosityMemorySearch({ question: question.question }, CONTEXT, {}, {
    query: (async () => [{ item: indexed, score: 1 }]) as any,
  });
  const answer = await executeInnerCuriosityAnswerGenerator({ question: question.question, personaName: question.personaName,
    memories, searchResults: search.searchResults, taskBrief }, CONTEXT, {}, { callModel });
  assert.equal(answer.question, question.question, 'The model-selected question remains unchanged');
  for (const request of messages) {
    const supplied = String(request[1].content);
    for (const memory of memories) assert.ok(supplied.includes(JSON.stringify(memory)));
    assert.ok(supplied.includes(taskBrief), 'Both calls retain the complete originating purpose');
  }
  assert.ok(String(messages[1][1].content).includes(JSON.stringify({ id: indexed.id, timestamp: indexed.timestamp,
    type: indexed.memoryType, role: indexed.role, source: indexed.source, content: indexed.text })));
  assert.ok(!String(messages[1][1].content).includes('"vector"'));
  assert.equal(indexed.text.length > 500, true);
});

test('the saved graph and editor forward the same original task brief to both cognition stages', async () => {
  const graph = JSON.parse(fs.readFileSync(new URL('../../../../../etc/cognitive-graphs/curiosity-mode.json', import.meta.url), 'utf8'));
  const { getNodeSchema } = await import('../index.js');
  for (const target of ['question', 'answer']) {
    assert.ok(graph.edges.some((edge: any) => edge.source === 'task-brief' && edge.sourceHandle === 'text'
      && edge.target === target && edge.targetHandle === 'taskBrief'));
    const type = `inner_curiosity_${target}_generator`;
    const schema = getNodeSchema(type)!;
    assert.ok(schema.inputs.some(input => input.name === 'taskBrief' && input.optional));
    assert.ok(schema.properties?.userPromptTemplate.includes('{{taskBrief}}'));
  }
});

test('checkpoint, entry, and completion require both durable persistence effects', async () => {
  const saved: InnerCuriosityReceipt[] = [];
  const preparedResult = await executeInnerCuriosityPrepare({
    execution: {
      username: 'test-user',
      executionId: 'task-stable',
      idempotencyKey: CONTEXT.idempotencyKey,
      timestamp: NOW,
    },
    question: 'What connection is worth examining?',
    answer: 'The evidence supports one cautious connection.',
    memories: MEMORIES,
    searchResults: SEARCH_RESULTS,
    sampling: DIAGNOSTICS,
  }, CONTEXT, {}, {
    saveReceipt: receipt => { saved.push(receipt); },
    now: () => new Date(NOW),
  });
  assert.equal(saved[0].status, 'prepared');

  const entryResult = await executeInnerCuriosityPrepare({ prepared: preparedResult.prepared }, CONTEXT);
  assert.equal((entryResult.entry as any).role, 'reflection');
  assert.equal((entryResult.entry as any).meta.idempotencyKey, CONTEXT.idempotencyKey);

  await assert.rejects(
    executeInnerCuriosityComplete({
      prepared: preparedResult.prepared,
      deduplicated: false,
      bufferPersisted: true,
      bufferSavedCount: 1,
      memorySaved: false,
      memorySavedCount: 0,
      followOnAdmitted: false,
      followOnSkipped: true,
    }, CONTEXT, {}, {
      saveReceipt: receipt => { saved.push(receipt); },
      auditGenerated: () => {},
      now: () => new Date(NOW),
    }),
    /memory saver did not durably capture/,
  );

  let audited = false;
  const completed = await executeInnerCuriosityComplete({
    prepared: preparedResult.prepared,
    deduplicated: false,
    bufferPersisted: true,
    bufferSavedCount: 1,
    memorySaved: true,
    memorySavedCount: 1,
    followOnAdmitted: false,
    followOnSkipped: true,
    followOnReason: 'probability',
    followOnProbability: 0.2,
    followOnRoll: 0.8,
  }, CONTEXT, {}, {
    saveReceipt: receipt => { saved.push(receipt); },
    auditGenerated: () => { audited = true; },
    now: () => new Date(NOW),
  });
  assert.equal((completed.receipt as InnerCuriosityReceipt).status, 'completed');
  assert.equal((completed.outcome as any).followOn.reason, 'probability');
  assert.equal(audited, true);
});

test('the graph-owned no-memory branch returns only an exact empty-sample outcome', async () => {
  const skipped = await executeInnerCuriosityNoMemories({
    execution: {
      username: 'test-user',
      executionId: 'task-stable',
      idempotencyKey: CONTEXT.idempotencyKey,
      timestamp: NOW,
    },
    memoryCount: 0,
  }, CONTEXT);
  assert.deepEqual(skipped.outcome, {
    status: 'skipped',
    username: 'test-user',
    executionId: 'task-stable',
    reason: 'no-memories',
  });
  await assert.rejects(
    executeInnerCuriosityNoMemories({
      execution: {
        username: 'test-user',
        executionId: 'task-stable',
        idempotencyKey: CONTEXT.idempotencyKey,
        timestamp: NOW,
      },
      memoryCount: 1,
    }, CONTEXT),
    /requires an exact zero/,
  );
});

test('invalid limits and model results fail rather than degrade silently', async () => {
  await assert.rejects(
    executeCuriosityWeightedSampler({}, CONTEXT, { sampleSize: 0 }),
    /sampleSize must be greater than zero/,
  );
  await assert.rejects(
    executeInnerCuriosityMemorySearch({ question: 'What connection matters?' }, CONTEXT, {
      maxTerms: 0,
    }, { query: (async () => []) as any }),
    /maxTerms must be an integer/,
  );
  await assert.rejects(
    executeInnerCuriosityQuestionGenerator({
      memories: MEMORIES,
      personaLoaded: true,
      identity: { name: 'Test Persona' },
    }, CONTEXT, { maxTokens: 0 }, { callModel: (async () => ({ content: 'unused' })) as any }),
    /maxTokens must be an integer/,
  );
  await assert.rejects(
    executeInnerCuriosityQuestionGenerator({
      memories: MEMORIES,
      personaLoaded: true,
      identity: { name: 'Test Persona' },
    }, CONTEXT, {}, { callModel: (async () => ({ content: '' })) as any }),
    /returned empty content/,
  );
  await assert.rejects(
    executeInnerCuriosityAnswerGenerator({
      question: 'What connection matters?',
      personaName: 'Test Persona',
      memories: MEMORIES,
      searchResults: [],
    }, CONTEXT, { temperature: 3 }, { callModel: (async () => ({ content: 'unused' })) as any }),
    /temperature must be from 0 to 2/,
  );
  await assert.rejects(
    executeInnerCuriosityAnswerGenerator({
      question: 'What connection matters?',
      personaName: 'Test Persona',
      memories: MEMORIES,
      searchResults: [],
    }, CONTEXT, {}, { callModel: (async () => ({ content: '' })) as any }),
    /returned empty content/,
  );
});

test('external curiosity research passes a unique toolTaskId and explicit read-only access', async () => {
  const { executeCuriosityResearch, runExternalCuriosityResearch } = await import('./curiosity-research.node.js');
  const requests: Array<Record<string, unknown>> = [];
  const fakeExecuteTool = (async (request: any) => {
    requests.push(request);
    return {
      success: true,
      output: 'Factual reference summary from read-only research.',
      executionTime: 10,
      metadata: {},
    };
  }) as any;

  const first = await runExternalCuriosityResearch('How do rotary encoders track angle?', 'test-user', undefined, fakeExecuteTool);
  const second = await runExternalCuriosityResearch('How do IMU filters reduce drift?', 'test-user', undefined, fakeExecuteTool);
  assert.equal(first, 'Factual reference summary from read-only research.');
  assert.equal(second, 'Factual reference summary from read-only research.');
  assert.equal(requests.length, 2);

  for (const request of requests) {
    assert.equal(typeof request.toolTaskId, 'string');
    assert.match(String(request.toolTaskId), /^curiosity-[0-9a-f-]{36}$/i);
    assert.equal(request.access, 'read-only');
    assert.equal(request.username, 'test-user');
    assert.equal(request.reasoning, true);
    assert.equal(
      request.prompt,
      'Research the supplied curiosity question using read-only web/search or local reference knowledge. Make no file modifications. Return a concise, factual 3-5 sentence summary with key facts and sources.',
    );
  }
  assert.notEqual(requests[0].toolTaskId, requests[1].toolTaskId, 'each curiosity tool call needs its own unique toolTaskId');

  // Also verify executeCuriosityResearch routes web mode through runExternalCuriosityResearch
  const summaryMessages: RouterMessage[][] = [];
  const researched = await executeCuriosityResearch(
    { question: { id: 'q-web-1', question: 'What is a Kalman filter?' } },
    CONTEXT,
    {},
    {
      callModel: (async (request: RouterCallOptions) => {
        summaryMessages.push(request.messages);
        return { content: summaryMessages.length === 1 ? 'kalman filter, state estimation' : 'Kalman filters combine noisy observations.' };
      }) as any,
      search: (async () => []) as any,
      loadConfig: () => ({
        maxOpenQuestions: 3,
        researchMode: 'web',
        innerQuestionMode: 'off',
        minTrustLevel: 'observe',
      }),
      isOwner: () => true,
      loadTrust: () => 'observe',
      executeTool: fakeExecuteTool,
    },
  );
  assert.equal(requests.length, 3);
  assert.equal(requests[2].access, 'read-only');
  assert.match(String(requests[2].toolTaskId), /^curiosity-[0-9a-f-]{36}$/i);
  assert.notEqual(requests[2].toolTaskId, requests[0].toolTaskId);
  assert.notEqual(requests[2].toolTaskId, requests[1].toolTaskId);
  assert.match(String(summaryMessages[1][1].content), /externalResearchEvidence/);
  assert.equal((researched.finding as any).summary, 'Kalman filters combine noisy observations.');
});

test('outward curiosity state enforces max-open inside curiosity-mode graph and web research skips Big Brother in Local mode', async () => {
  const { executeCuriosityResearch } = await import('./curiosity-research.node.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'curiosity-local-gate-'));
  try {
    const localUser = 'local-curiosity-user';
    const etcDir = path.join(tmpDir, 'profiles', localUser, 'etc');
    fs.mkdirSync(etcDir, { recursive: true });
    registerProfileStorageConfigGetter(username => ({
      path: path.join(tmpDir, 'profiles', username),
      type: 'internal',
    }));
    fs.writeFileSync(path.join(etcDir, 'models.json'), JSON.stringify({
      version: '1',
      description: 'Local-only profile',
      defaults: { coder: 'local-9b', persona: 'local-9b', orchestrator: 'local-9b' },
      models: {
        'local-9b': {
          provider: 'llama-cpp',
          model: 'qwen3.5:9b',
          roles: ['coder', 'persona', 'orchestrator'],
          description: 'Local',
          adapters: [],
          options: { endpoint: 'http://127.0.0.1:8080' },
        },
      },
      cognitiveModeMappings: {
        agent: { coder: 'local-9b', persona: 'local-9b', orchestrator: 'local-9b' },
      },
    }));
    fs.writeFileSync(path.join(etcDir, 'operator.json'), JSON.stringify({
      bigBrotherMode: { enabled: false, provider: 'gemini' },
    }));

    // 1. Outward state blocks max-open inside the graph node
    const outwardBlocked = await executeInnerCuriosityState(
      {},
      { username: localUser, userId: localUser, curiosityMode: 'outward' },
      {},
      {
        loadConfig: () => ({ maxOpenQuestions: 5, researchMode: 'web', innerQuestionMode: 'local', minTrustLevel: 'observe' }),
        loadReceipt: () => null,
        countPendingQuestions: async () => 5,
        getQuestion: async () => null,
        loadTrust: () => 'observe',
      },
    );
    assert.equal(outwardBlocked.status, 'skipped');
    assert.equal(outwardBlocked.reason, 'max-open');
    assert.equal(outwardBlocked.shouldSample, false);
    assert.equal(outwardBlocked.shouldGenerateOutward, false);
    assert.deepEqual(outwardBlocked.outcome, {
      status: 'skipped',
      reason: 'max-open',
      openQuestionsBefore: 5,
    });

    // 2. Web research mode skips external CLI execution when profile is in Local mode
    const summaryPayloads: string[] = [];
    const localResearch = await executeCuriosityResearch(
      { question: { id: 'q-local-only', question: 'How do quadruped gaits balance?' } },
      { username: localUser, userId: localUser, cognitiveMode: 'agent' },
      {},
      {
        callModel: (async (req: RouterCallOptions) => {
          summaryPayloads.push(String(req.messages[1]?.content ?? ''));
          return { content: summaryPayloads.length === 1 ? 'quadruped gait, balance' : 'Local memory finding only.' };
        }) as any,
        search: (async () => []) as any,
        loadConfig: () => ({ maxOpenQuestions: 5, researchMode: 'web', innerQuestionMode: 'local', minTrustLevel: 'observe' }),
      },
    );
    assert.equal((localResearch.finding as any).summary, 'Local memory finding only.');
    assert.equal(
      summaryPayloads[1]?.includes('externalResearchEvidence'),
      false,
      'Local-mode profile must not invoke external Big Brother CLI during curiosity research',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('C1: inner-curiosity receipts encrypt via storageClient (0o600, .enc, no .backups) and fail closed when locked', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-curiosity-aes-'));
  const profileRoot = path.join(base, 'vault');
  fs.mkdirSync(profileRoot, { recursive: true });
  const username = `inner-cur-aes-${process.pid}-${Date.now()}`;
  const prevUsersDb = systemPaths.usersDb;
  const prevRun = systemPaths.run;
  systemPaths.usersDb = path.join(base, 'users.json');
  systemPaths.run = path.join(base, 'run');
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'uid-inner-cur-aes',
      username,
      role: 'owner',
      metadata: { profileStorage: { path: profileRoot, type: 'encrypted', encryption: { type: 'aes256' } } },
    }],
  }));
  registerProfileStorageConfigGetter(getProfileStorageConfig);
  initializeEncryption(profileRoot, 'inner-curiosity-pass');
  t.after(() => {
    lockProfile(profileRoot);
    systemPaths.usersDb = prevUsersDb;
    systemPaths.run = prevRun;
    fs.rmSync(base, { recursive: true, force: true });
  });

  const ctx = {
    username,
    userId: username,
    cognitiveMode: 'agent' as const,
    executionId: 'exec-enc-1',
    executionTimestamp: NOW,
    requestedExecutionTimestamp: NOW,
    idempotencyKey: `inner-curiosity:${username}:exec-enc-1`,
  };
  const secretQuestion = 'SECRET_INNER_QUESTION_TOKEN_991';
  const prepared = await executeInnerCuriosityPrepare({
    execution: {
      username,
      executionId: 'exec-enc-1',
      idempotencyKey: ctx.idempotencyKey,
      timestamp: NOW,
    },
    question: secretQuestion,
    answer: 'SECRET_INNER_ANSWER_TOKEN_991',
    memories: MEMORIES,
    searchResults: SEARCH_RESULTS,
    sampling: DIAGNOSTICS,
  }, ctx);
  assert.ok(prepared.prepared);

  const stateDir = path.join(profileRoot, 'state', 'inner-curiosity');
  const digest = createHash('sha256').update(ctx.idempotencyKey).digest('hex');
  const encPath = path.join(stateDir, `${digest}.json.enc`);
  const plainPath = path.join(stateDir, `${digest}.json`);
  assert.equal(fs.existsSync(encPath), true);
  assert.equal(fs.existsSync(plainPath), false);
  assert.equal(fs.existsSync(path.join(stateDir, '.backups')), false);
  assert.equal(fs.statSync(encPath).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(encPath, 'utf8'), new RegExp(secretQuestion));

  const stateRetry = await executeInnerCuriosityState({}, ctx);
  assert.equal(stateRetry.status, 'prepared');
  assert.equal((stateRetry.prepared as InnerCuriosityReceipt).question, secretQuestion);

  lockProfile(profileRoot);
  await assert.rejects(() => executeInnerCuriosityState({}, ctx), /locked/i);
});

test('H2 & M1 & M2: curiosity research blocks non-owner/low-trust before tool execution, forwards AbortSignal, and outward curiosity preserves attribution', async () => {
  const { executeCuriosityResearch } = await import('./curiosity-research.node.js');
  let toolInvoked = 0;
  const controller = new AbortController();
  const seenSignals: Array<AbortSignal | undefined> = [];

  // Non-owner blocked before tool execution
  await executeCuriosityResearch(
    { question: { id: 'q-non-owner', question: 'Check sensors?' } },
    { ...CONTEXT, abortSignal: controller.signal },
    {},
    {
      callModel: (async (req: RouterCallOptions) => {
        seenSignals.push(req.signal);
        return { content: seenSignals.length === 1 ? 'sensors, hardware' : 'Local summary.' };
      }) as any,
      search: (async () => []) as any,
      loadConfig: () => ({ maxOpenQuestions: 3, researchMode: 'web', innerQuestionMode: 'off', minTrustLevel: 'observe' }),
      isOwner: () => false,
      loadTrust: () => 'adaptive_auto',
      executeTool: (async () => { toolInvoked += 1; return { success: true, output: 'nope', executionTime: 1, metadata: {} }; }) as any,
    },
  );
  assert.equal(toolInvoked, 0, 'Non-owner must not invoke Big Brother tool');
  assert.deepEqual(seenSignals, [controller.signal, controller.signal]);

  // Low-trust owner blocked before tool execution
  await executeCuriosityResearch(
    { question: { id: 'q-low-trust', question: 'Check sensors?' } },
    { ...CONTEXT, abortSignal: controller.signal },
    {},
    {
      callModel: (async (req: RouterCallOptions) => {
        const promptText = typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
        return { content: promptText.includes('Extract') ? 'sensors, hardware' : 'Local summary.' };
      }) as any,
      search: (async () => []) as any,
      loadConfig: () => ({ maxOpenQuestions: 3, researchMode: 'web', innerQuestionMode: 'off', minTrustLevel: 'supervised_auto' }),
      isOwner: () => true,
      loadTrust: () => 'observe',
      executeTool: (async () => { toolInvoked += 1; return { success: true, output: 'nope', executionTime: 1, metadata: {} }; }) as any,
    },
  );
  assert.equal(toolInvoked, 0, 'Low-trust user must not invoke Big Brother tool');

  // Outward curiosity preserves id, timestamp, type, role, source, cognitiveMode and forwards signal
  let outwardReq: RouterCallOptions | undefined;
  await executeInnerCuriosityQuestionGenerator(
    {
      memories: [{
        id: 'mem-out-1',
        timestamp: NOW,
        type: 'conversation',
        role: 'user',
        source: 'chat',
        cognitiveMode: 'environment',
        content: 'We tested the servo arm.',
      }],
      personaPrompt: 'Persona voice',
    },
    { ...CONTEXT, curiosityMode: 'outward', abortSignal: controller.signal },
    {},
    {
      callModel: (async (req: RouterCallOptions) => {
        outwardReq = req;
        return { content: 'How did the servo arm test hold up?' };
      }) as any,
    },
  );
  assert.equal(outwardReq?.signal, controller.signal);
  const outwardUserMsg = typeof outwardReq?.messages[1]?.content === 'string'
    ? outwardReq.messages[1].content
    : '';
  assert.match(outwardUserMsg, /"id":"mem-out-1"/);
  assert.match(outwardUserMsg, /"role":"user"/);
  assert.match(outwardUserMsg, /"source":"chat"/);
  assert.match(outwardUserMsg, /"cognitiveMode":"environment"/);
});

test('outward curiosity admission ages out >7d stale pending questions while enforcing maxOpenQuestions on fresh pending questions', async t => {
  const { curiosityQuestionStore } = await import('../../curiosity-questions.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'outward-curiosity-aging-'));
  const username = `curiosity-aging-${process.pid}`;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  registerProfileStorageConfigGetter(candidate => (candidate === username ? { path: root, type: 'internal' } : undefined));

  // Seed 6 multi-month-old stale pending questions (> 7 days old, exceeding maxOpenQuestions: 2)
  const staleIso = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  for (let i = 1; i <= 6; i += 1) {
    await curiosityQuestionStore.create(username, {
      id: `stale-q-${i}`,
      question: `Stale question ${i}?`,
      askedAt: staleIso,
    });
  }
  assert.equal(await curiosityQuestionStore.countPending(username), 6);

  const admitted = await executeInnerCuriosityState(
    {},
    { ...CONTEXT, username, userId: username, curiosityMode: 'outward' },
    {},
    {
      loadConfig: () => ({ maxOpenQuestions: 2, researchMode: 'local', innerQuestionMode: 'local', minTrustLevel: 'observe' }),
      loadTrust: () => 'observe',
      loadReceipt: () => null,
    },
  );
  assert.equal(admitted.status, 'outward', 'Stale >7d pending questions must expire before admission blocks outward curiosity');
  assert.equal(admitted.shouldGenerateOutward, true);
  assert.equal(await curiosityQuestionStore.countPending(username), 0);

  // Fresh (<7d) pending questions reaching maxOpenQuestions: 2 still enforce max_open_questions_reached
  const freshIso = new Date().toISOString();
  for (let i = 1; i <= 2; i += 1) {
    await curiosityQuestionStore.create(username, {
      id: `fresh-q-${i}`,
      question: `Fresh question ${i}?`,
      askedAt: freshIso,
    });
  }
  const capped = await executeInnerCuriosityState(
    {},
    { ...CONTEXT, username, userId: username, curiosityMode: 'outward' },
    {},
    {
      loadConfig: () => ({ maxOpenQuestions: 2, researchMode: 'local', innerQuestionMode: 'local', minTrustLevel: 'observe' }),
      loadTrust: () => 'observe',
      loadReceipt: () => null,
    },
  );
  assert.equal(capped.status, 'skipped');
  assert.equal(capped.reason, 'max-open');
  assert.equal(await curiosityQuestionStore.countPending(username), 2);
});
