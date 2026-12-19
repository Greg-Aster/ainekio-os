import assert from 'node:assert/strict';
import test from 'node:test';

import { ContextBuilderNode } from './context-builder.node.js';

test('ContextBuilderNode deduplicates trailing user turn already flushed to conversation history', async () => {
  const result = await ContextBuilderNode.execute(
    {
      query: 'What did we decide yesterday?',
      conversationHistory: [
        { role: 'user', content: 'Hello there', timestamp: '2026-10-10T01:00:00Z' },
        { role: 'assistant', content: 'Hi! How can I help?', timestamp: '2026-10-10T01:00:05Z' },
        {
          role: 'user',
          content: 'What did we decide yesterday?',
          timestamp: '2026-10-10T01:01:00Z',
          meta: { idempotencyKey: 'turn-1:user' },
        },
      ],
      personaText: 'You are Greg.',
    },
    {
      userMessage: 'What did we decide yesterday?',
      idempotencyKey: 'turn-1',
    },
    {},
  );

  assert.deepEqual(
    result.messages.map((m: { role: string }) => m.role),
    ['system', 'user', 'assistant', 'user'],
  );
  assert.equal(result.messages[1].content, 'Hello there');
  assert.equal(result.messages[2].content, 'Hi! How can I help?');
  assert.equal(result.messages[3].content, 'What did we decide yesterday?');
});

test('ContextBuilderNode treats empty contextPackage {} as absent and still deduplicates active user turn', async () => {
  const history = [
    { role: 'user', content: 'Earlier question', timestamp: '2026-10-10T01:00:00Z' },
    { role: 'assistant', content: 'Earlier answer', timestamp: '2026-10-10T01:00:05Z' },
    { role: 'user', content: 'Follow-up question', timestamp: '2026-10-10T01:01:00Z' },
  ];

  const result = await ContextBuilderNode.execute(
    {
      query: 'Follow-up question',
      conversationHistory: history,
      memories: [{ content: 'Memory snippet', timestamp: '2026-10-09T12:00:00Z' }],
    },
    {
      userMessage: 'Follow-up question',
      contextPackage: {},
    },
    {},
  );

  assert.ok(Array.isArray(result.context.conversationHistory), 'empty contextPackage must not drop conversationHistory');
  assert.equal(result.context.conversationHistory.length, 3);
  assert.equal(typeof result.context.timestamp, 'string');
  assert.deepEqual(
    result.messages.map((m: { role: string }) => m.role),
    ['system', 'user', 'assistant', 'user'],
  );
  assert.match(result.messages[3].content, /Relevant memories:/);
  assert.match(result.messages[3].content, /Follow-up question/);
});

test('ContextBuilderNode deduplicates trailing user turn by idempotencyKey even when text differs slightly', async () => {
  const result = await ContextBuilderNode.execute(
    {
      query: 'Normalized current query',
      conversationHistory: [
        { role: 'user', content: 'First turn' },
        { role: 'assistant', content: 'First reply' },
        {
          role: 'user',
          content: 'Raw flushed user text',
          meta: { idempotencyKey: 'occ-42:user' },
        },
      ],
    },
    {
      userMessage: 'Normalized current query',
      graphExecution: { occurrenceId: 'occ-42' },
    },
    {},
  );

  assert.deepEqual(
    result.messages.map((m: { role: string }) => m.role),
    ['system', 'user', 'assistant', 'user'],
  );
  assert.equal(result.messages[3].content, 'Normalized current query');
});

test('ContextBuilderNode retains trailing user turn when it belongs to an earlier unrelated turn', async () => {
  const result = await ContextBuilderNode.execute(
    {
      query: 'Second unanswered message',
      conversationHistory: [
        { role: 'user', content: 'First unanswered message', meta: { idempotencyKey: 'old-turn:user' } },
      ],
    },
    {
      userMessage: 'Second unanswered message',
      idempotencyKey: 'new-turn',
    },
    {},
  );

  assert.deepEqual(
    result.messages.map((m: { role: string }) => m.role),
    ['system', 'user', 'user'],
  );
  assert.equal(result.messages[1].content, 'First unanswered message');
  assert.equal(result.messages[2].content, 'Second unanswered message');
});
