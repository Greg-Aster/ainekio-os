import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_GRAPH_SCHEDULER,
  GraphValidationError,
  validateSvelteFlowGraph,
} from './cognitive-graph-schema.js';
import { executionDefinition } from '../durable-execution/graph-contract.js';
import {
  defineNode,
  isSafeCssColor,
  materializeProperties,
  nodeExecutors,
  nodeRegistry,
} from '../nodes/index.js';

function noteNode(id: string, parentId?: string) {
  return {
    id,
    type: 'noteNode',
    position: { x: 0, y: 0 },
    parentId,
    extent: parentId ? 'parent' : undefined,
    data: {
      label: id,
      nodeType: 'cognitive/graph_note',
      properties: { title: id, content: '', style: 'info', frame: true },
    },
  };
}

function graph(nodes: any[], edges: any[] = []) {
  return {
    version: '1.0',
    format: 'svelte-flow',
    name: 'Visual groups',
    scheduler: { ...DEFAULT_GRAPH_SCHEDULER },
    nodes,
    edges,
  };
}

test('accepts an acyclic visual group hierarchy', () => {
  assert.doesNotThrow(() => validateSvelteFlowGraph(graph([
    noteNode('frame'),
    noteNode('child', 'frame'),
  ])));
});

test('rejects cycles in persisted visual group hierarchy', () => {
  assert.throws(
    () => validateSvelteFlowGraph(graph([
      noteNode('frame-a', 'frame-b'),
      noteNode('frame-b', 'frame-a'),
    ])),
    (error: unknown) => error instanceof GraphValidationError
      && error.errors.some(message => message.includes('parent hierarchy contains a cycle')),
  );
});

test('a saved input entry must identify an enabled, always-active input receiver', () => {
  const receiverNode = defineNode({
    id: 'test_schema_event_receiver',
    name: 'Test Schema Event Receiver',
    category: 'utility',
    description: 'Test-only event input receiver for schema validation',
    execution: { eventInput: true },
    inputs: [],
    outputs: [{ name: 'invocation', type: 'object' }],
    properties: { drain: true },
    propertySchemas: { drain: { type: 'boolean', default: true } },
    async execute() { return { invocation: null }; },
  });
  nodeRegistry.set(receiverNode.id, receiverNode);
  nodeExecutors.set(receiverNode.id, receiverNode.execute);
  try {
    const receiver = {
      id: 'input', type: 'utilityNode', position: { x: 0, y: 0 },
      data: { label: 'Receive Input', nodeType: receiverNode.id, properties: { drain: true },
        activation: { mode: 'always' } },
    };
    const configured = { ...graph([]), nodes: [receiver],
      scheduler: { ...DEFAULT_GRAPH_SCHEDULER, eventInputNodeId: receiver.id } };
    assert.doesNotThrow(() => validateSvelteFlowGraph(configured));
    for (const patch of [{ muted: true }, { activation: { mode: 'any-input' } }, { nodeType: 'text_input' }]) {
      assert.throws(() => validateSvelteFlowGraph({ ...configured,
        nodes: [{ ...receiver, data: { ...receiver.data, ...patch } }] }),
      (error: unknown) => error instanceof GraphValidationError && error.errors.some(message => message.includes('eventInputNodeId')));
    }
    assert.throws(() => validateSvelteFlowGraph({ ...configured, nodes: [] }), GraphValidationError);
  } finally {
    nodeRegistry.delete(receiverNode.id);
    nodeExecutors.delete(receiverNode.id);
  }
});

test('C1: rejects prototype-pollution keys in node properties, output conditions, and nested JSON values', () => {
  const protoPropsGraph = JSON.parse(JSON.stringify(graph([{
    id: 'n1',
    type: 'inputNode',
    position: { x: 0, y: 0 },
    data: {
      label: 'Text Input',
      nodeType: 'text_input',
      properties: {},
    },
  }])));
  Object.defineProperty(protoPropsGraph.nodes[0].data.properties, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  assert.throws(
    () => validateSvelteFlowGraph(protoPropsGraph),
    (error: unknown) => error instanceof GraphValidationError
      && error.errors.some(message => message.includes('forbidden prototype property "__proto__"')),
  );

  for (const forbidden of ['constructor', 'prototype', 'toString']) {
    const badCondition = graph([{
      id: 'n1',
      type: 'inputNode',
      position: { x: 0, y: 0 },
      data: {
        label: 'Text Input',
        nodeType: 'text_input',
        properties: { message: 'hi' },
      },
    }, {
      id: 'n2',
      type: 'inputNode',
      position: { x: 100, y: 0 },
      data: {
        label: 'Target',
        nodeType: 'text_input',
        properties: { message: '' },
        activation: {
          mode: 'any-input',
          when: [{ nodeId: 'n1', output: forbidden, truthy: true }],
        },
      },
    }]);
    assert.throws(
      () => validateSvelteFlowGraph(badCondition),
      (error: unknown) => error instanceof GraphValidationError,
      `Output condition key "${forbidden}" must be rejected`,
    );
  }

  const badPropertyKey = graph([{
    id: 'n1',
    type: 'inputNode',
    position: { x: 0, y: 0 },
    data: {
      label: 'Text Input',
      nodeType: 'text_input',
      properties: { constructor: 'evil' },
    },
  }]);
  assert.throws(
    () => validateSvelteFlowGraph(badPropertyKey),
    (error: unknown) => error instanceof GraphValidationError
      && error.errors.some(message => message.includes('forbidden prototype property "constructor"')),
  );

  // materializeProperties skips forbidden keys without invoking __proto__ setter
  const hostile = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":"bad","safe":"ok"}');
  const materialized = materializeProperties(
    { safe: 'default' },
    { safe: { type: 'text', default: 'default' } },
    hostile,
  );
  assert.equal(({} as any).polluted, undefined);
  assert.equal(Object.hasOwn(materialized, '__proto__'), false);
  assert.equal(Object.hasOwn(materialized, 'constructor'), false);
  assert.equal(materialized.safe, 'ok');
});

test('C1: validates type="color" properties and safe CSS color allowlist', () => {
  assert.equal(isSafeCssColor('#fff'), true);
  assert.equal(isSafeCssColor('#3b82f6'), true);
  assert.equal(isSafeCssColor('#3b82f6cc'), true);
  assert.equal(isSafeCssColor('rgb(10, 20, 30)'), true);
  assert.equal(isSafeCssColor('rgba(10, 20, 30, 0.5)'), true);
  assert.equal(isSafeCssColor('hsl(210, 50%, 40%)'), true);
  assert.equal(isSafeCssColor('rebeccapurple'), true);

  for (const unsafe of [
    'red; background: url(https://evil.example/x)',
    'expression(alert(1))',
    'url(javascript:alert(1))',
    '#fff\ncolor: red',
    'red !important',
    'var(--injected)',
  ]) {
    assert.equal(isSafeCssColor(unsafe), false, `Expected "${unsafe}" to be rejected`);
  }

  const validColorGraph = graph([{
    id: 'buf',
    type: 'outputNode',
    position: { x: 0, y: 0 },
    data: {
      label: 'Inner Dialogue',
      nodeType: 'inner_dialogue_buffer',
      properties: { displayColor: '#3b82f6' },
    },
  }]);
  assert.doesNotThrow(() => validateSvelteFlowGraph(validColorGraph));

  const invalidColorGraph = graph([{
    id: 'buf',
    type: 'outputNode',
    position: { x: 0, y: 0 },
    data: {
      label: 'Inner Dialogue',
      nodeType: 'inner_dialogue_buffer',
      properties: { displayColor: 'red; background-image: url(https://evil.test/p.png)' },
    },
  }]);
  assert.throws(
    () => validateSvelteFlowGraph(invalidColorGraph),
    (error: unknown) => error instanceof GraphValidationError
      && error.errors.some(message => message.includes('valid CSS color')),
  );
});

test('M1: edge.data.perIteration is validated as boolean and included in executionDefinition graphHash', () => {
  const baseNodes = [
    { id: 'a', type: 'inputNode', position: { x: 0, y: 0 }, data: { label: 'A', nodeType: 'text_input', properties: {} } },
    { id: 'b', type: 'outputNode', position: { x: 100, y: 0 }, data: { label: 'B', nodeType: 'conversation_buffer', properties: {} } },
  ];
  const validFalse = validateSvelteFlowGraph(graph(baseNodes, [
    { id: 'e1', source: 'a', target: 'b', sourceHandle: 'text', targetHandle: 'userMessage', data: { perIteration: false } },
  ]));
  const validTrue = validateSvelteFlowGraph(graph(baseNodes, [
    { id: 'e1', source: 'a', target: 'b', sourceHandle: 'text', targetHandle: 'userMessage', data: { perIteration: true } },
  ]));
  assert.notEqual(
    executionDefinition(validFalse).graphHash,
    executionDefinition(validTrue).graphHash,
    'Changing edge.data.perIteration must change executionDefinition graphHash',
  );
  assert.throws(
    () => validateSvelteFlowGraph(graph(baseNodes, [
      { id: 'e1', source: 'a', target: 'b', sourceHandle: 'text', targetHandle: 'userMessage', data: { perIteration: 'yes' } },
    ])),
    (error: unknown) => error instanceof GraphValidationError
      && error.errors.some(message => message.includes('perIteration')),
  );
});

test('Scope 4: scheduler.executionMode and Orange tool_capability fan-in validate cleanly', async () => {
  const toolDef = nodeRegistry.get('tool_capability');
  assert.ok(toolDef, 'tool_capability must be registered in nodeRegistry');
  assert.equal(toolDef.category, 'skill');
  assert.equal(toolDef.color, '#fb923c');

  const execResult = await toolDef.execute({}, {}, { toolName: 'sense_environment' });
  assert.deepEqual(execResult, { tool: { toolName: 'sense_environment' } });

  const scope4Graph = {
    ...graph([
      { id: 'hist', type: 'contextNode', position: { x: 0, y: 0 }, data: { label: 'History', nodeType: 'conversation_history', properties: {} } },
      { id: 't1', type: 'skillNode', position: { x: 0, y: 120 }, data: { label: 'Sense', nodeType: 'tool_capability', properties: { toolName: 'sense_environment' } } },
      { id: 't2', type: 'skillNode', position: { x: 0, y: 240 }, data: { label: 'Speak', nodeType: 'tool_capability', properties: { toolName: 'speak_aloud' } } },
      { id: 'llm', type: 'llmNode', position: { x: 300, y: 120 }, data: { label: 'Model', nodeType: 'model_router', properties: { role: 'persona' } } },
    ], [
      { id: 'e-h', source: 'hist', sourceHandle: 'history', target: 'llm', targetHandle: 'messages' },
      { id: 'e-t1', source: 't1', sourceHandle: 'tool', target: 'llm', targetHandle: 'tools' },
      { id: 'e-t2', source: 't2', sourceHandle: 'tool', target: 'llm', targetHandle: 'tools' },
    ]),
    scheduler: { ...DEFAULT_GRAPH_SCHEDULER, executionMode: 'capability-loop' as const },
  };
  const validated = validateSvelteFlowGraph(scope4Graph);
  assert.equal(validated.scheduler.executionMode, 'capability-loop');

  assert.throws(
    () => validateSvelteFlowGraph({
      ...scope4Graph,
      scheduler: { ...DEFAULT_GRAPH_SCHEDULER, executionMode: 'invalid-mode' as any },
    }),
    (error: unknown) => error instanceof GraphValidationError
      && error.errors.some(message => message.includes('executionMode')),
  );
});
