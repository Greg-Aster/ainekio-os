import { getNodeSchema } from '../packages/core/src/nodes/index.js';
import { groupCanvasProperties } from '../apps/site/src/lib/client/flow-editor/node-property-presentation.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { responsePipelineCardTypeForReply } from '../apps/site/src/lib/client/conversation-transport.js';
import { ModelRouterNode } from '../packages/core/src/nodes/llm/model-router.node.js';
import {
  SLIM_TRIAGE_JSON_SCHEMA,
  parseSlimTriageOutput,
  parseEnvironmentIntentRouting,
} from '../packages/core/src/nodes/llm/orchestrator-llm.node.js';

const graph = JSON.parse(fs.readFileSync(
  new URL('../etc/cognitive-graphs/environment-mode.json', import.meta.url),
  'utf8',
)) as {
  scheduler?: { maxLoopIterations?: number };
  nodes: Array<{
    id: string;
    data: {
      label?: string;
      nodeType: string;
      comment?: string;
      properties?: Record<string, unknown>;
      activation?: { when?: Array<{ nodeId: string; output: string; truthy?: boolean }> };
    };
  }>;
  edges: Array<{
    source: string;
    target: string;
    sourceHandle: string;
    targetHandle: string;
    data?: { kind?: string; loop?: boolean; when?: { output: string; truthy?: boolean; notEquals?: unknown; equals?: unknown } };
  }>;
};

function hasEdge(source: string, sourceHandle: string, target: string, targetHandle: string): boolean {
  return graph.edges.some(edge => (
    edge.source === source
    && edge.sourceHandle === sourceHandle
    && edge.target === target
    && edge.targetHandle === targetHandle
  ));
}

test('Environment Mode runs the unified 14-node direct native tool loop with visible TTS and single Robot Status writer', () => {
  assert.equal(graph.scheduler?.maxLoopIterations, 0, 'Gate 3 forbidden: environment-mode loop stays unbounded');
  const ttsThinkingOut = graph.nodes.find(node => node.id === 'tts-thinking-out');
  assert.equal(graph.nodes.length, ttsThinkingOut ? 14 : 13);

  const turnInput = graph.nodes.find(node => node.id === 'turn-input')!;
  const history = graph.nodes.find(node => node.id === 'conversation-history')!;
  const contextBuilder = graph.nodes.find(node => node.id === 'loop-context-init')!;
  const reasoningModel = graph.nodes.find(node => node.id === 'reasoning-model')!;
  const toolDispatch = graph.nodes.find(node => node.id === 'tool-dispatch')!;
  const innerDialogueOut = graph.nodes.find(node => node.id === 'inner-dialogue-out')!;
  const innerDialogueSaver = graph.nodes.find(node => node.id === 'inner-dialogue-saver')!;
  const ttsOut = graph.nodes.find(node => node.id === 'tts-out')!;
  const toolWait = graph.nodes.find(node => node.id === 'tool-wait')!;
  const deliverReply = graph.nodes.find(node => node.id === 'deliver-reply')!;
  const imageOut = graph.nodes.find(node => node.id === 'image-out')!;
  const statusOut = graph.nodes.find(node => node.id === 'robot-status-out')!;

  assert.equal(graph.nodes.some(node => node.id === 'fast-triage'), false, 'fast-triage must be retired from environment-mode.json');
  assert.equal(graph.nodes.some(node => node.id === 'memory-search'), false, 'pre-turn memory-search must be retired from environment-mode.json');
  assert.equal(graph.nodes.some(node => node.id === 'fast-one-shot'), false, 'fast-one-shot must be retired from environment-mode.json');
  assert.equal(graph.nodes.some(node => node.data.nodeType === 'orchestrator_llm'), false);
  assert.equal(graph.nodes.some(node => node.data.nodeType === 'memory_router'), false);
  assert.equal(graph.nodes.some(node => node.data.properties?.role === 'environmentActionSelector'), false);

  assert.equal(turnInput.data.nodeType, 'environment_event_request');
  assert.equal(turnInput.data.properties?.saveToBuffer, true);
  assert.equal(turnInput.data.properties?.saveToLongTermMemory, true);
  assert.equal(history.data.properties?.includeInnerDialogue, true);
  assert.equal(reasoningModel.data.properties?.role, 'persona');
  assert.equal(reasoningModel.data.properties?.enableThinking, false);
  assert.equal(contextBuilder.data.properties?.purpose, 'tool_loop');
  assert.equal(toolDispatch.data.nodeType, 'embodied_tool_dispatch');
  assert.equal(innerDialogueOut.data.nodeType, 'inner_dialogue_buffer');
  assert.equal(innerDialogueSaver.data.nodeType, 'inner_dialogue_saver');
  assert.deepEqual(innerDialogueSaver.data.activation?.when, [{ nodeId: 'tool-dispatch', output: 'hasInnerThoughts', truthy: true }]);
  if (ttsThinkingOut) {
    assert.equal(ttsThinkingOut.data.nodeType, 'tts');
    assert.equal(ttsThinkingOut.data.properties?.defaultMode, 'inner');
    assert.deepEqual(ttsThinkingOut.data.activation, {
      mode: 'required-inputs',
      requiredInputs: ['innerDialogue'],
    });
  }
  assert.equal(toolWait.data.nodeType, 'embodied_tool_wait');
  assert.equal(ttsOut.data.nodeType, 'tts');
  assert.equal(ttsOut.data.properties?.defaultMode, 'conversation');
  assert.equal(deliverReply.data.nodeType, 'workflow_call');
  assert.equal(deliverReply.data.properties?.graph, 'environment-conversation');
  assert.equal(imageOut.data.nodeType, 'image_output');
  assert.deepEqual(imageOut.data.activation?.when, [{ nodeId: 'tool-wait', output: 'hasVisualObservation', truthy: true }]);
  assert.equal(statusOut.data.nodeType, 'robot_status_out');
  assert.equal(graph.nodes.filter(n => n.data.nodeType === 'tts').length, ttsThinkingOut ? 2 : 1);
  assert.equal(graph.nodes.filter(n => n.data.nodeType === 'inner_dialogue_buffer').length, 1);
  assert.equal(graph.nodes.filter(n => n.data.nodeType === 'inner_dialogue_saver').length, 1);
  assert.equal(graph.nodes.filter(n => n.data.nodeType === 'robot_status_out').length, 1);

  const nodeIds = graph.nodes.map(node => node.id);
  assert.ok(nodeIds.indexOf('inner-dialogue-out') < nodeIds.indexOf('inner-dialogue-saver'));
  assert.ok(nodeIds.indexOf('inner-dialogue-saver') < nodeIds.indexOf('tool-wait'));

  assert.equal(hasEdge('turn-input', 'memories', 'loop-context-init', 'memories'), true);
  assert.equal(hasEdge('robot-state', 'batteryVoltage', 'loop-context-init', 'batteryVoltage'), true);
  assert.equal(hasEdge('robot-state', 'bodyState', 'loop-context-init', 'bodyState'), true);
  assert.equal(hasEdge('loop-context-init', 'messages', 'reasoning-model', 'messages'), true);
  assert.equal(hasEdge('loop-context-init', 'tools', 'reasoning-model', 'tools'), true);
  assert.equal(hasEdge('loop-context-init', 'modelRole', 'reasoning-model', 'role'), true);
  assert.equal(hasEdge('loop-context-init', 'enableThinking', 'reasoning-model', 'enableThinking'), true);
  assert.equal(hasEdge('loop-context-init', 'reasoningEffort', 'reasoning-model', 'reasoningEffort'), true);
  assert.equal(hasEdge('loop-context-init', 'enableThinking', 'tool-dispatch', 'enableThinking'), true);
  assert.equal(hasEdge('loop-context-init', 'reasoningEffort', 'tool-dispatch', 'reasoningEffort'), true);
  const initMsgEdge = graph.edges.find(edge => edge.source === 'loop-context-init' && edge.sourceHandle === 'messages' && edge.target === 'reasoning-model');
  const initThinkingEdge = graph.edges.find(edge => edge.source === 'loop-context-init' && edge.sourceHandle === 'enableThinking' && edge.target === 'reasoning-model');
  assert.equal(initMsgEdge?.data?.when, undefined, 'loop-context-init.messages feeds reasoning-model unconditionally');
  assert.equal(initThinkingEdge?.data?.when, undefined, 'loop-context-init.enableThinking feeds reasoning-model unconditionally');
  assert.equal(hasEdge('tool-dispatch', 'innerEntries', 'inner-dialogue-out', 'entries'), true);
  assert.equal(hasEdge('tool-dispatch', 'innerSpeechText', 'inner-dialogue-out', 'passthrough'), true);
  assert.equal(hasEdge('inner-dialogue-out', 'entries', 'inner-dialogue-saver', 'entries'), true);
  if (ttsThinkingOut) {
    assert.equal(hasEdge('inner-dialogue-out', 'passthrough', 'tts-thinking-out', 'innerDialogue'), true);
    const thinkingEdge = graph.edges.find(edge => edge.source === 'inner-dialogue-out' && edge.target === 'tts-thinking-out');
    assert.deepEqual(thinkingEdge?.data?.when, { output: 'passthrough', notEquals: '' });
    const orderingEdge = graph.edges.find(edge => (
      edge.source === 'tts-thinking-out'
      && edge.sourceHandle === 'queued'
      && edge.target === 'tts-out'
      && edge.targetHandle === 'text'
    ));
    assert.equal(orderingEdge?.data?.kind, 'control', 'tts-thinking-out -> tts-out topological control edge orders Kiolec before Kokoro');
  }
  const trainOfThought = JSON.parse(
    fs.readFileSync(new URL('../etc/cognitive-graphs/train-of-thought.json', import.meta.url), 'utf8'),
  ) as { nodes: Array<{ id: string; data: { nodeType: string; properties?: Record<string, unknown> } }> };
  const trainPersist = trainOfThought.nodes.find(node => node.id === 'persist');
  assert.equal(trainPersist?.data.nodeType, 'inner_dialogue_buffer');
  assert.equal(trainPersist?.data.properties?.role, 'thought', 'train-of-thought persists narrative synthesis as continuity-bearing thought');
  assert.equal(hasEdge('tool-dispatch', 'speechText', 'tts-out', 'conversation'), true);
  assert.equal(hasEdge('tool-dispatch', 'dispatchState', 'tool-wait', 'dispatchState'), true);
  assert.equal(hasEdge('tool-wait', 'messages', 'reasoning-model', 'messages'), true);
  assert.equal(hasEdge('tool-wait', 'enableThinking', 'reasoning-model', 'enableThinking'), true);
  assert.equal(hasEdge('tool-wait', 'reasoningEffort', 'reasoning-model', 'reasoningEffort'), true);
  assert.equal(hasEdge('tool-wait', 'loopState', 'tool-dispatch', 'loopState'), true);
  assert.equal(hasEdge('tool-wait', 'deliveryContext', 'deliver-reply', 'context'), true);
  assert.equal(hasEdge('tool-wait', 'visualObservation', 'image-out', 'visualObservation'), true);
  assert.equal(hasEdge('tool-wait', 'taskDecision', 'robot-status-out', 'taskDecision'), true);

  const delivery = JSON.parse(fs.readFileSync(new URL('../etc/cognitive-graphs/environment-conversation-mode.json', import.meta.url), 'utf8'));
  assert.ok(delivery.edges.some((edge: any) => edge.source === 'response' && edge.target === 'conversation-buffer'));

  for (const retired of [
    'movement_generator',
    'environment_send_action',
    'environment_result_wait',
    'environment_task_planner',
    'environment_expression_feedback',
    'environment_action_context_input',
    'environment_feedback',
    'environment_map_input',
    'smart_router',
    'search_interpreter',
    'thinking_stripper',
    'debug_output_viewer',
    'environment_chat',
  ]) {
    assert.equal(graph.nodes.some(node => node.data.nodeType === retired), false, `${retired} must remain retired`);
  }
  assert.equal(graph.nodes.some(node => node.data.properties?.graph === 'robot-action-result'), false);
});

test('ModelRouterNode exposes every consumed setting and Slim Triage / legacy intent parsers validate strictly', () => {
  const optionalOverrideOnlyKeys = new Set(['topK']);
  const defaults = Object.keys(ModelRouterNode.properties ?? {}).sort();
  const editable = Object.keys(ModelRouterNode.propertySchemas ?? {}).sort();
  assert.deepEqual(editable.filter(key => !optionalOverrideOnlyKeys.has(key)), defaults);
  assert.equal(ModelRouterNode.properties?.repeatPenalty, 1.15);
  assert.equal(ModelRouterNode.propertySchemas?.repeatPenalty?.advanced, true);
  for (const key of editable) {
    assert.ok(ModelRouterNode.propertySchemas?.[key]?.description, `${key} has right-panel help text`);
  }
  assert.equal(ModelRouterNode.outputs.find(output => output.name === 'response')?.type, 'string');

  const slim = parseSlimTriageOutput(JSON.stringify({ route: 'multi_step_loop', needsMemory: true, needsToolUse: false, memoryQuery: 'keys' }));
  assert.equal(slim.route, 'multi_step_loop');
  assert.equal(slim.needsMemory, true);
  assert.ok(SLIM_TRIAGE_JSON_SCHEMA.properties.memoryOrder);
  assert.ok(SLIM_TRIAGE_JSON_SCHEMA.properties.memoryTimeRange);
  assert.ok(SLIM_TRIAGE_JSON_SCHEMA.properties.memorySleepCycle);

  const selection = { needsResponse: true, needsAction: true, needsGoalReview: false, needsToolUse: false, taskPlanner: 'specialist', taskContext: ['robotStatus', 'environment'], conversationContext: [] };
  assert.deepEqual(parseEnvironmentIntentRouting(JSON.stringify(selection)), selection);
  assert.throws(() => parseEnvironmentIntentRouting('{"needsResponse":true}'), /requires boolean needsAction/);
});

test('ordinary selected-message replies remain on Environment Mode while dedicated cards retain their pipeline', () => {
  assert.equal(responsePipelineCardTypeForReply({ cognitiveMode: 'environment', cardType: 'selected_card' }), null);
  assert.equal(responsePipelineCardTypeForReply({ cognitiveMode: 'environment', cardType: 'assistant_message' }), null);
  assert.equal(responsePipelineCardTypeForReply({ cognitiveMode: 'environment', cardType: 'curiosity', questionId: 'question-one' }), 'curiosity_response');
  assert.equal(responsePipelineCardTypeForReply({
    cognitiveMode: 'environment',
    cardType: 'clarifying_questions',
    desireId: 'desire-one',
    dialogueSource: 'agency-system',
  }), 'clarifying_questions');
  assert.equal(responsePipelineCardTypeForReply({ cognitiveMode: 'dual', cardType: 'selected_card' }), null);
});

test('intent orchestrator opens its actual prompt ahead of routing settings', () => {
  const orchestrator = getNodeSchema('orchestrator_llm')!;
  const groups = groupCanvasProperties(orchestrator.propertySchemas);
  assert.equal(orchestrator.presentation?.defaultExpanded, true);
  assert.deepEqual(groups.primary.map(([key]) => key), ['systemPrompt', 'userPromptTemplate', 'autonomySystemPrompt', 'autonomyUserPromptTemplate']);
  assert.ok(groups.settings.some(([key]) => key === 'outputContract'));
});
