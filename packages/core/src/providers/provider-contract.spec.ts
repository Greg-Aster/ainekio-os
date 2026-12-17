import assert from "node:assert/strict";
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { callLlamaCpp } from './llama-cpp.js';
import { callRemoteProvider } from './remote.js';
import { RunPodServerlessProvider } from './runpod.js';

test('rejects incomplete provider configuration at construction', () => {
  assert.throws(
    () => new RunPodServerlessProvider({ apiKey: '', endpointId: 'endpoint' }),
    /API key is required/,
  );
  assert.throws(
    () => new RunPodServerlessProvider({ apiKey: 'token', endpointId: '../evil' }),
    /invalid characters/,
  );
});

test('honors a zero-retry RunPod policy', async (context) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('offline');
  };
  context.after(() => {
    globalThis.fetch = originalFetch;
  });

  const provider = new RunPodServerlessProvider({
    apiKey: 'token',
    endpointId: 'endpoint',
    maxRetries: 0,
  });
  await assert.rejects(
    provider.generate([{ role: 'user', content: 'hello' }]),
    /Network error: offline/,
  );
  assert.equal(calls, 1);
});

test('direct Gemini API sends x-goog-api-key header, preserves system instructions, inline images, and normalized JSON schemas', async () => {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string | string[] | undefined> = {};
  let capturedBody: any = null;
  const server = createServer(async (req, res) => {
    capturedUrl = req.url || '';
    capturedHeaders = req.headers;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    capturedBody = JSON.parse(raw);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      modelVersion: 'gemini-3.5-flash-lite',
      candidates: [{ content: { parts: [{ text: '{"kind":"none","done":true}' }] } }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6, totalTokenCount: 18 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as import('node:net').AddressInfo).port;
  try {
    const response = await callRemoteProvider(
      { provider: 'gemini', apiKey: 'test-key', endpoint: `http://127.0.0.1:${port}/v1beta`, model: 'gemini-3.5-flash-lite' },
      [
        { role: 'system', content: 'Ainekio OS persona system prompt.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What do you see?' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/2Q==' } },
          ],
        },
      ],
      {
        temperature: 0.2,
        jsonSchema: {
          type: 'object',
          required: ['kind', 'done'],
          properties: {
            kind: { const: 'none' },
            done: { type: 'boolean' },
          },
        },
      },
    );
    assert.equal(capturedUrl, '/v1beta/models/gemini-3.5-flash-lite:generateContent');
    assert.equal(capturedHeaders['x-goog-api-key'], 'test-key');
    assert.deepEqual(capturedBody.systemInstruction, { parts: [{ text: 'Ainekio OS persona system prompt.' }] });
    assert.deepEqual(capturedBody.contents, [{
      role: 'user',
      parts: [
        { text: 'What do you see?' },
        { inlineData: { mimeType: 'image/jpeg', data: '/9j/2Q==' } },
      ],
    }]);
    assert.equal(capturedBody.generationConfig.responseMimeType, 'application/json');
    assert.deepEqual(capturedBody.generationConfig.responseJsonSchema.properties.kind, {
      type: 'string',
      enum: ['none'],
    });
    assert.equal(capturedBody.generationConfig.thinkingConfig, undefined);
    assert.equal(response.provider, 'gemini');
    assert.equal(response.content, '{"kind":"none","done":true}');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('llama.cpp surfaces thinking-only empty completions distinctly without leaking reasoning as content', async () => {
  const server = createServer(async (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      model: 'test-model',
      choices: [{
        finish_reason: 'stop',
        message: {
          role: 'assistant',
          content: '',
          reasoning_content: 'Internal reasoning tokens that stopped before producing a reply.',
        },
      }],
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as import('node:net').AddressInfo).port;
  try {
    await assert.rejects(
      callLlamaCpp(
        {
          endpoint: `http://127.0.0.1:${port}`,
          model: 'test-model',
          contextWindow: 4096,
          maxTokens: 512,
          temperature: 0.7,
          topP: 0.9,
          enableThinking: true,
          capabilities: ['text'],
        },
        [{ role: 'user', content: 'Inspect surroundings.' }],
      ),
      /thinking-only completion \(64 chars\)/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
