import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './paths.js';
import { canWriteMemory } from './memory-policy.js';
import { environmentContextBuilderNode } from './nodes/environment/context-builder.node.js';
import { UserInputNode } from './nodes/input/user-input.node.js';
import { MemoryCaptureNode } from './nodes/output/memory-capture.node.js';
import { ConversationBufferNode } from './nodes/output/conversation-buffer.node.js';
import { createRobotBufferMessage, RobotBufferNode } from './nodes/output/robot-buffer.node.js';

const graph = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'etc/cognitive-graphs/environment-mode.json'), 'utf8'),
) as {
  nodes: Array<{ id: string; data?: { nodeType?: string; properties?: Record<string, unknown>; activation?: { when?: Array<{ nodeId: string; output: string; truthy?: boolean }> } } }>;
  edges: Array<{ source: string; target: string; sourceHandle?: string; targetHandle?: string; data?: { when?: { output: string; truthy?: boolean; notEquals?: unknown }; kind?: string } }>;
};
const conversationBufferSource = fs.readFileSync(
  path.join(ROOT, 'packages/core/src/nodes/output/conversation-buffer.node.ts'),
  'utf8',
);
const robotBufferSource = fs.readFileSync(
  path.join(ROOT, 'packages/core/src/nodes/output/robot-buffer.node.ts'),
  'utf8',
);
const executionEngineSource = fs.readFileSync(
  path.join(ROOT, 'packages/core/src/queue/execution-engine.ts'),
  'utf8',
);

assert.match(conversationBufferSource, /admitBufferEntry/);
assert.doesNotMatch(
  conversationBufferSource,
  /writeFileSync/,
  'Conversation Buffer must delegate persistence to the canonical service',
);
assert.match(robotBufferSource, /admitBufferEntry/);
assert.doesNotMatch(
  robotBufferSource,
  /writeFileSync/,
  'Robot Buffer must delegate persistence to the canonical conversation-buffer service',
);

const deliveryGraph = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'etc/cognitive-graphs/environment-conversation-mode.json'), 'utf8'),
) as typeof graph;

const nodeId = (g: typeof graph, nodeType: string): string => {
  const matches = g.nodes.filter(node => node.data?.nodeType === nodeType && !node.id.startsWith('input-'));
  assert.equal(matches.length, 1, `Graph must contain exactly one ${nodeType} node`);
  return matches[0]!.id;
};
const hasEdge = (g: typeof graph, source: string, sourceHandle: string, target: string, targetHandle: string): boolean =>
  g.edges.some(edge =>
    edge.source === source
    && edge.sourceHandle === sourceHandle
    && edge.target === target
    && edge.targetHandle === targetHandle,
  );

// Unified 14-node direct tool-loop environment-mode.json ownership contract
assert.equal(graph.nodes.length, 14, 'Environment Mode uses the consolidated 14-node direct tool-loop topology');
const turnInputId = nodeId(graph, 'environment_event_request');
assert.equal(graph.nodes.find(node => node.id === turnInputId)?.data?.properties?.saveToBuffer, true);
assert.equal(graph.nodes.find(node => node.id === turnInputId)?.data?.properties?.saveToLongTermMemory, true);
const historyId = nodeId(graph, 'conversation_history');
assert.equal(graph.nodes.find(node => node.id === historyId)?.data?.properties?.includeInnerDialogue, true);
assert.equal(graph.nodes.some(node => node.data?.nodeType === 'orchestrator_llm'), false, 'Consolidated direct tool-loop omits retired fast-triage orchestrator_llm');
assert.equal(graph.nodes.some(node => node.data?.nodeType === 'memory_router'), false, 'Consolidated direct tool-loop omits retired memory_router fast lane');
const bridgeInputId = nodeId(graph, 'environment_bridge_input');
const contextId = nodeId(graph, 'environment_context_builder');
assert.equal(graph.nodes.find(node => node.id === contextId)?.data?.properties?.purpose, 'tool_loop');
const reasoningModelId = nodeId(graph, 'model_router');
const dispatchId = nodeId(graph, 'embodied_tool_dispatch');
const waitId = nodeId(graph, 'embodied_tool_wait');
const innerBufferId = nodeId(graph, 'inner_dialogue_buffer');
const innerSaverId = nodeId(graph, 'inner_dialogue_saver');
const deliverReplyId = nodeId(graph, 'workflow_call');
assert.equal(graph.nodes.find(node => node.id === deliverReplyId)?.data?.properties?.graph, 'environment-conversation');
const imageOutId = nodeId(graph, 'image_output');
const robotStatusOutId = nodeId(graph, 'robot_status_out');
const ttsNodes = graph.nodes.filter(node => node.data?.nodeType === 'tts');
assert.ok(ttsNodes.some(node => node.id === 'tts-out' && node.data?.properties?.defaultMode === 'conversation'));

assert.ok(hasEdge(graph, historyId, 'history', contextId, 'conversationHistory'));
assert.ok(hasEdge(graph, turnInputId, 'memories', contextId, 'memories'));
assert.ok(hasEdge(graph, turnInputId, 'message', contextId, 'instruction'));
assert.ok(hasEdge(graph, bridgeInputId, 'observation', contextId, 'observation'));
assert.ok(hasEdge(graph, bridgeInputId, 'batteryVoltage', contextId, 'batteryVoltage'));
assert.ok(hasEdge(graph, bridgeInputId, 'bodyState', contextId, 'bodyState'));
assert.ok(hasEdge(graph, contextId, 'messages', reasoningModelId, 'messages'));
assert.ok(hasEdge(graph, contextId, 'tools', reasoningModelId, 'tools'));
assert.ok(hasEdge(graph, dispatchId, 'innerEntries', innerBufferId, 'entries'));
assert.ok(hasEdge(graph, innerBufferId, 'entries', innerSaverId, 'entries'));
assert.ok(hasEdge(graph, dispatchId, 'speechText', 'tts-out', 'conversation'));
assert.ok(hasEdge(graph, dispatchId, 'dispatchState', waitId, 'dispatchState'));
assert.ok(hasEdge(graph, waitId, 'deliveryContext', deliverReplyId, 'context'));
assert.ok(hasEdge(graph, waitId, 'visualObservation', imageOutId, 'visualObservation'));
assert.ok(hasEdge(graph, waitId, 'taskDecision', robotStatusOutId, 'taskDecision'));

assert.equal(
  graph.nodes.some(node => [
    'instruction_resolver',
    'environment_observation',
    'environment_instruction_interpreter',
    'environment_prompt',
    'environment_task_input',
    'environment_task_preparation',
    'environment_task_reducer',
    'environment_action_context_input',
    'environment_feedback',
    'response_synthesizer',
    'buffer_manager',
    'inner_dialogue_capture',
    'reasoning_capture',
  ].includes(node.data?.nodeType || '')),
  false,
  'Environment Mode must not retain retired pre-overhaul input, task, or legacy buffer nodes',
);
assert.doesNotMatch(
  executionEngineSource,
  /environmentTaskInstruction|environmentActionSource/,
  'The queue owner must not inject hidden instruction or provenance channels around graph edges',
);

// Shared outward delivery subgraph (environment-conversation-mode.json) owns Conversation Buffer, Memory Saver, Cockpit text, Stream Writer, and optional standalone TTS
const deliveryResultId = nodeId(deliveryGraph, 'environment_conversation_result');
const bufferId = nodeId(deliveryGraph, 'conversation_buffer');
const captureId = nodeId(deliveryGraph, 'memory_capture');
const sendTextId = nodeId(deliveryGraph, 'environment_send_text');
const streamId = nodeId(deliveryGraph, 'stream_writer');
const deliveryTtsId = nodeId(deliveryGraph, 'tts');
assert.ok(hasEdge(deliveryGraph, deliveryResultId, 'response', bufferId, 'response'));
assert.equal(deliveryGraph.edges.some(edge => edge.target === bufferId && edge.targetHandle === 'userMessage'), false);
assert.ok(hasEdge(deliveryGraph, bufferId, 'entries', captureId, 'entries'));
assert.ok(hasEdge(deliveryGraph, bufferId, 'response', captureId, 'passthrough'));
assert.ok(hasEdge(deliveryGraph, captureId, 'passthrough', sendTextId, 'text'));
assert.ok(hasEdge(deliveryGraph, captureId, 'passthrough', streamId, 'response'));
assert.ok(hasEdge(deliveryGraph, captureId, 'passthrough', deliveryTtsId, 'conversation'));
assert.equal(ConversationBufferNode.id, 'conversation_buffer');
assert.equal(RobotBufferNode.id, 'robot_buffer');

const robotMessage = createRobotBufferMessage({
  status: 'coordinated_for_adapter',
  message: 'Environment command queued for connected adapter session robot-1.',
  targetSessionId: 'robot-1',
  commandCount: 1,
});
assert.equal(robotMessage.role, 'robot');
assert.match(robotMessage.content, /coordinated_for_adapter/);
assert.equal(robotMessage.meta.direction, 'outbound');
assert.equal(robotMessage.meta.targetSessionId, 'robot-1');

const robotLifecycleMessage = createRobotBufferMessage({
  direction: 'inbound',
  status: 'completed',
  message: 'done',
  targetSessionId: 'robot-1',
  actionId: 'action-1',
  feedback: {
    id: 'feedback-1',
    type: 'completed',
    message: 'done',
  },
});
assert.equal(robotLifecycleMessage.content, 'Robot action completed: done');
assert.equal(robotLifecycleMessage.meta.direction, 'inbound');
assert.equal(robotLifecycleMessage.meta.actionId, 'action-1');
assert.equal(robotLifecycleMessage.meta.idempotencyKey, 'environment-feedback:feedback-1');

assert.equal(canWriteMemory('environment', 'conversation'), true);
assert.equal(canWriteMemory('environment', 'tool_invocation'), false);
assert.equal(canWriteMemory('agent', 'conversation'), false);

const humanInput = await UserInputNode.execute({}, {
  userMessage: 'Current human instruction.',
}, {});
assert.equal(humanInput.message, 'Current human instruction.');
assert.equal(humanInput.instructionSource, 'user');

const context = await environmentContextBuilderNode.execute({
  observation: {
    environmentId: 'test',
    adapter: 'test-adapter',
    sessionId: 'robot-1',
    timestamp: new Date().toISOString(),
    capabilities: { actions: ['requestMotion'] },
  },
  instruction: 'What is my name?',
  userInstruction: 'What is my name?',
  routingAnalysis: {
    needsResponse: true,
    needsConversationHistory: true,
    needsMemory: true,
    needsRobotStatus: false,
    needsEnvironment: true,
    needsVision: false,
    needsAction: false,
  },
  conversationHistory: [
    { role: 'user', content: 'My name is Greg.' },
    { role: 'assistant', content: 'Nice to meet you, Greg.' },
  ],
  memories: [{ content: 'User: My name is Greg.\n\nAssistant: Nice to meet you, Greg.' }],
}, {}, {});

assert.equal(context.messages.length, 2);
assert.doesNotMatch(String(context.messages[0]?.content), /My name is Greg/);
const memorySelectorEnvelope = JSON.parse(String(context.messages.at(-1)?.content)) as {
  currentInstruction: string;
  currentEnvironment: { capabilities: { actions: string[] } };
  memories: Array<string | { content?: string }>;
};
assert.equal(memorySelectorEnvelope.currentInstruction, 'What is my name?');
assert.deepEqual(memorySelectorEnvelope.currentEnvironment.capabilities.actions, ['requestMotion']);
const firstMemory = memorySelectorEnvelope.memories[0];
assert.match(typeof firstMemory === 'string' ? firstMemory : firstMemory?.content ?? '', /My name is Greg/);
assert.equal(
  JSON.stringify(memorySelectorEnvelope.memories).match(/My name is Greg/g)?.length,
  1,
  'Each selected memory enters the memory section exactly once',
);
assert.deepEqual(context.context.contextSelection, {
  recentHistory: true,
  recentHistoryCount: 2,
  semanticMemory: true,
});

const unifiedInnerDialogue = Array.from({ length: 10 }, (_, index) => ({
  role: 'system',
  content: `[Inner thought - daydream]: remembered daydream ${index + 1}`,
}));
const fullConversationWindow = Array.from({ length: 25 }, (_, index) => ({
  role: index % 2 === 0 ? 'user' : 'assistant',
  content: `conversation message ${index + 1}`,
}));
const selfContainedContext = await environmentContextBuilderNode.execute({
  observation: {
    environmentId: 'test',
    adapter: 'test-adapter',
    sessionId: 'robot-1',
    timestamp: new Date().toISOString(),
    capabilities: { actions: [] },
  },
  instruction: 'Hello, how are you?',
  userInstruction: 'Hello, how are you?',
  routingAnalysis: {
    needsResponse: true,
    needsConversationHistory: false,
    needsMemory: false,
    needsRobotStatus: false,
    needsEnvironment: false,
    needsVision: false,
    needsAction: false,
  },
  conversationHistory: [...unifiedInnerDialogue, ...fullConversationWindow],
  memories: [{ content: 'A stale movement request from an earlier turn.' }],
}, {}, {});

const selfContainedMessages = selfContainedContext.messages as Array<{ role: string; content: string }>;
assert.equal(
  selfContainedMessages.length,
  2,
  'A self-contained message receives only supporting context and the current task',
);
assert.equal(
  selfContainedMessages.some(message => message.content.includes('stale movement request')),
  false,
  'Unselected memory output must not enter the selector context',
);
const selfContainedEnv = JSON.parse(String(selfContainedMessages.at(-1)?.content)).currentEnvironment;
assert.deepEqual(selfContainedEnv.state, {}, 'Unselected environment omits mutable body/room state while keeping capability catalog');
assert.deepEqual(selfContainedEnv.visualFrames, []);
assert.deepEqual(selfContainedEnv.feedback, []);
assert.deepEqual(selfContainedContext.context.contextAdmission, {
  environment: true,
  vision: false,
  actionContracts: false,
  selector: true,
});

const followUpInstruction = 'What did you mean by that?';
const followUpContext = await environmentContextBuilderNode.execute({
  observation: {
    environmentId: 'test',
    adapter: 'test-adapter',
    sessionId: 'robot-1',
    timestamp: new Date().toISOString(),
    capabilities: { actions: [] },
  },
  instruction: followUpInstruction,
  userInstruction: followUpInstruction,
  routingAnalysis: {
    needsResponse: true,
    needsConversationHistory: true,
    needsMemory: false,
    needsRobotStatus: false,
    needsEnvironment: false,
    needsVision: false,
    needsAction: false,
  },
  conversationHistory: [
    ...unifiedInnerDialogue,
    ...fullConversationWindow,
    { role: 'user', content: followUpInstruction },
  ],
}, {}, {});

const followUpMessages = followUpContext.messages as Array<{ role: string; content: string }>;
const followUpEnvelope = JSON.parse(followUpMessages.at(-1)?.content ?? '{}') as {
  currentInstruction: string;
  recentConversation: Array<{ role: string; content: string }>;
};
assert.deepEqual(
  followUpEnvelope.recentConversation,
  fullConversationWindow,
  'A genuine follow-up receives the entire dialogue window supplied by Buffer History once inside the selector envelope',
);
assert.equal(
  followUpEnvelope.recentConversation.some(message => message.content.includes('[Inner thought - daydream]')),
  false,
  'Inner dialogue is not injected as ordinary recent conversation',
);
assert.equal(
  followUpEnvelope.recentConversation.filter(message => message.content === followUpInstruction).length,
  0,
  'The early-persisted current user message must be removed from recent history',
);
assert.equal(followUpEnvelope.currentInstruction, followUpInstruction);
assert.equal(followUpMessages.length, 2, 'The compact selector prompt has one system and one user message');

const currentStateContext = await environmentContextBuilderNode.execute({
  observation: {
    environmentId: 'test',
    adapter: 'test-adapter',
    sessionId: 'robot-1',
    timestamp: new Date().toISOString(),
    capabilities: { actions: ['requestMotion'] },
    state: { batteryPercent: 72 },
  },
  instruction: 'What is the current battery level?',
  userInstruction: 'What is the current battery level?',
  routingAnalysis: {
    needsResponse: true,
    needsConversationHistory: false,
    needsMemory: false,
    needsRobotStatus: false,
    needsEnvironment: true,
    needsVision: false,
    needsAction: false,
  },
}, {}, { systemPrompt: 'EXECUTION GROUNDING CONTRACT' });

assert.match(String(currentStateContext.message), /batteryPercent/);
assert.match(String(currentStateContext.messages[0]?.content), /EXECUTION GROUNDING CONTRACT/);
assert.deepEqual(currentStateContext.context.contextAdmission, {
  environment: true,
  vision: false,
  actionContracts: true,
  selector: true,
});

const emptyCapture = await MemoryCaptureNode.execute({
  entries: [],
}, {
  cognitiveMode: 'environment',
  recordPersonaMemory: true,
  userId: 'test-user',
}, {});
assert.equal(emptyCapture.saved, false);
assert.equal(emptyCapture.reason, 'No admitted conversation entries');

console.log('environment-conversation-memory.spec.ts passed');
