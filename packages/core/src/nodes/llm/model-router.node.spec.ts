import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-model-router-node-'));
process.env.METAHUMAN_ROOT = root;
globalThis.fetch = async () => { throw new Error('No model services in Model Router node tests'); };
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const router = await import('../../models/model-router.js');
const calls: Parameters<typeof router.callLLM>[0][] = [];
let nextCallResult: Record<string, any> = { content: '{"ok":true}' };
mock.module(new URL('../../models/model-router.ts', import.meta.url).href, { namedExports: { ...router,
  callLLM: async (request: Parameters<typeof router.callLLM>[0]) => {
    calls.push(request);
    return nextCallResult;
  },
} });
const { ModelRouterNode } = await import('./model-router.node.js');
const { getNodeSchema } = await import('../index.js');
after(() => { eventBus.disconnect(); fs.rmSync(root, { recursive: true, force: true }); });

test('Model Router exposes the same optional reasoning input in runtime and browser schemas', () => {
  const expected = { name: 'enableThinking', type: 'boolean', optional: true,
    description: 'Optional reasoning override; a connection takes precedence over Reasoning.' };
  assert.deepEqual(ModelRouterNode.inputs.find(input => input.name === 'enableThinking'), expected);
  assert.deepEqual(getNodeSchema('model_router')?.inputs.find(input => input.name === 'enableThinking'), expected);
});

for (const { name, input, property, expected } of [
  { name: 'connected true enables reasoning over an unchecked property', input: true, property: false, expected: true },
  { name: 'connected false disables reasoning over a checked property', input: false, property: true, expected: false },
  { name: 'unconnected input retains a checked property', input: undefined, property: true, expected: true },
  { name: 'unconnected input retains an unchecked property', input: undefined, property: false, expected: false },
]) test(name, async () => {
  const messages = [{ role: 'system', content: 'Recorded graph instruction.' }, { role: 'user', content: 'Recorded evidence.' }];
  const jsonSchema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const controller = new AbortController();
  const emitProgress = () => {};
  const before = calls.length;
  const result = await ModelRouterNode.execute({ messages, role: 'autonomy', jsonSchema,
    ...(input === undefined ? {} : { enableThinking: input }) },
  { username: 'fixture', cognitiveMode: 'environment', abortSignal: controller.signal, emitProgress },
  { role: 'persona', enableThinking: property, format: 'json', maxTokens: -1, temperature: 0.7, repeatPenalty: 1.1 });
  assert.equal(calls.length, before + 1, 'A connected setting changes one inference, without a second call');
  assert.deepEqual(calls.at(-1), { role: 'autonomy', messages, userId: 'fixture', cognitiveMode: 'environment',
    options: { enableThinking: expected, maxTokens: -1, repeatPenalty: 1.1, temperature: 0.7, format: 'json', jsonSchema },
    onProgress: emitProgress, signal: controller.signal });
  assert.deepEqual(result, { response: '{"ok":true}', thinking: null, toolCalls: [], finishReason: null, timings: null });
});

test('Model Router forwards native tool-calling inputs and exposes thinking, toolCalls, finishReason, and timings', async () => {
  const schema = getNodeSchema('model_router');
  for (const inputName of ['tools', 'toolChoice', 'parallelToolCalls', 'cachePrompt']) {
    assert.ok(ModelRouterNode.inputs.some(input => input.name === inputName), `Missing runtime input ${inputName}`);
    assert.ok(schema?.inputs.some(input => input.name === inputName), `Missing schema input ${inputName}`);
  }
  for (const outputName of ['response', 'thinking', 'toolCalls', 'finishReason', 'timings']) {
    assert.ok(ModelRouterNode.outputs.some(output => output.name === outputName), `Missing runtime output ${outputName}`);
    assert.ok(schema?.outputs.some(output => output.name === outputName), `Missing schema output ${outputName}`);
  }

  const tools = [{
    type: 'function' as const,
    function: { name: 'speak_aloud', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
  }];
  const expectedToolCalls = [{
    id: 'call_1',
    type: 'function' as const,
    function: { name: 'speak_aloud', arguments: '{"text":"Checking desk"}' },
  }];
  const expectedTimings = { cacheN: 980, promptN: 42, promptMs: 85, predictedN: 24, predictedMs: 310 };
  const previous = nextCallResult;
  nextCallResult = {
    content: '',
    thinking: 'Let the user know before approaching.',
    toolCalls: expectedToolCalls,
    finishReason: 'tool_calls',
    timings: expectedTimings,
  };
  try {
    const messages = [{ role: 'user', content: 'Find my keys' }];
    const result = await ModelRouterNode.execute(
      { messages, tools, toolChoice: 'required', parallelToolCalls: false, cachePrompt: true, enableThinking: true },
      { username: 'fixture', cognitiveMode: 'environment' },
      { role: 'planner', format: 'json', maxTokens: -1, temperature: 0.2, repeatPenalty: 1.05 },
    );
    const forwarded = calls.at(-1)!;
    assert.deepEqual(forwarded.options?.tools, tools);
    assert.equal(forwarded.options?.toolChoice, 'required');
    assert.equal(forwarded.options?.parallelToolCalls, false);
    assert.equal(forwarded.options?.cachePrompt, true);
    assert.equal(forwarded.options?.format, undefined, 'JSON format must not conflict with native tools');
    assert.equal(forwarded.options?.jsonSchema, undefined, 'jsonSchema must not conflict with native tools');
    assert.deepEqual(result, {
      response: '',
      thinking: 'Let the user know before approaching.',
      toolCalls: expectedToolCalls,
      finishReason: 'tool_calls',
      timings: expectedTimings,
    });
  } finally {
    nextCallResult = previous;
  }
});

test('Model Router forwards toolAccess read-only and honors already-aborted signals', async () => {
  const before = calls.length;
  await ModelRouterNode.execute(
    { messages: [{ role: 'user', content: 'Review changes' }], toolAccess: 'read-only' },
    { username: 'fixture', cognitiveMode: 'dual' },
    { role: 'coder' },
  );
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1)?.options?.toolAccess, 'read-only');

  const aborted = new AbortController();
  aborted.abort(new DOMException('Cancelled model router', 'AbortError'));
  await assert.rejects(
    ModelRouterNode.execute(
      { messages: [{ role: 'user', content: 'Skip me' }], precomputedResponse: 'cached' },
      { username: 'fixture', abortSignal: aborted.signal },
      {},
    ),
    /Cancelled model router|AbortError/,
  );
});
