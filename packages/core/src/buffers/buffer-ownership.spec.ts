import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../storage/paths.js';
import { ConversationBufferNode } from '../nodes/output/conversation-buffer.node.js';
import { InnerDialogueBufferNode } from '../nodes/output/inner-dialogue-buffer.node.js';
import { InnerDialogueSaverNode } from '../nodes/cognitive/inner-dialogue-saver.node.js';
import { MemoryCaptureNode } from '../nodes/output/memory-capture.node.js';
import { RobotBufferNode } from '../nodes/output/robot-buffer.node.js';
import { SystemBufferNode } from '../nodes/output/system-buffer.node.js';

const sourceRoots = [
  path.join(ROOT, 'packages/core/src'),
  path.join(ROOT, 'brain'),
];

function sourceFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(target));
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) files.push(target);
  }
  return files;
}

const files = sourceRoots.flatMap(sourceFiles);
const relative = (file: string) => path.relative(ROOT, file);
const storageOwner = 'packages/core/src/buffers/conversation-buffer.ts';
const designatedNodes = new Set([
  'packages/core/src/api/handlers/terminal.ts',
  'packages/core/src/nodes/output/conversation-buffer.node.ts',
  'packages/core/src/nodes/output/inner-dialogue-buffer.node.ts',
  'packages/core/src/nodes/output/system-buffer.node.ts',
  'packages/core/src/nodes/output/robot-buffer.node.ts',
]);

const entryPrimitiveCallers = files
  .filter(file => fs.readFileSync(file, 'utf8').includes('writeBufferEntry'))
  .map(relative)
  .sort();
assert.deepEqual(
  entryPrimitiveCallers,
  [storageOwner, 'packages/core/src/durable-execution/coordinator-outbox.ts'].sort(),
  'Only the storage owner and committed-output relay may reference the physical buffer write primitive',
);
assert.deepEqual(files.filter(file => fs.readFileSync(file, 'utf8').includes('admitBufferEntry')).map(relative).sort(),
  [storageOwner, ...designatedNodes].sort(),
  'Only the four designated nodes admit buffer entries through the shared owner');

const retiredNames = [
  'appendToUserBuffer',
  'appendReflectionToBuffer',
  'appendDreamToBuffer',
  'appendDaydreamToBuffer',
  'appendReasoningToBuffer',
  'appendSystemMessageToBuffer',
  'appendExecutionProgressToBuffer',
  'appendAgencyMessageToBuffer',
];
for (const name of retiredNames) {
  assert.equal(
    files.some(file => fs.readFileSync(file, 'utf8').includes(name)),
    false,
    `Retired direct writer must be absent: ${name}`,
  );
}

assert.equal(ConversationBufferNode.id, 'conversation_buffer');
assert.equal(InnerDialogueBufferNode.id, 'inner_dialogue_buffer');
assert.equal(MemoryCaptureNode.id, 'memory_capture');
assert.equal(InnerDialogueSaverNode.id, 'inner_dialogue_saver');
assert.deepEqual(MemoryCaptureNode.inputs.map(input => input.name), ['entry', 'entries', 'passthrough']);
assert.deepEqual(InnerDialogueSaverNode.inputs.map(input => input.name), ['entry', 'entries', 'gate']);
assert.equal(SystemBufferNode.id, 'system_buffer');
assert.equal(RobotBufferNode.id, 'robot_buffer');

const bufferAdmissionSource = fs.readFileSync(
  path.join(ROOT, 'packages/core/src/buffers/buffer-admission.ts'),
  'utf8',
);
assert.doesNotMatch(
  bufferAdmissionSource,
  /inner-buffer-admission/,
  'Inner Dialogue admission must use the canonical nodes without a standalone graph',
);
assert.match(bufferAdmissionSource, /inner-dialogue-buffer\.node/);
assert.match(bufferAdmissionSource, /inner-dialogue-saver\.node/);

assert.doesNotMatch(
  bufferAdmissionSource,
  /system-event/,
  'System event admission must use SystemBufferNode directly without a standalone graph',
);
assert.match(bufferAdmissionSource, /system-buffer\.node/);

assert.doesNotMatch(
  bufferAdmissionSource,
  /robot-buffer-admission/,
  'Robot bridge admission must use RobotBufferNode directly without a standalone graph',
);
assert.match(bufferAdmissionSource, /robot-buffer\.node/);

const conversationBufferSource = fs.readFileSync(
  path.join(ROOT, 'packages/core/src/nodes/output/conversation-buffer.node.ts'),
  'utf8',
);
const innerBufferSource = fs.readFileSync(
  path.join(ROOT, 'packages/core/src/nodes/output/inner-dialogue-buffer.node.ts'),
  'utf8',
);
assert.doesNotMatch(conversationBufferSource, /captureEvent(?:WithDetails)?/);
assert.doesNotMatch(
  conversationBufferSource,
  /context\.(?:bufferEntry|userMessage|userMessageAdmitted)/,
  'Conversation persistence must come only from explicit graph edges',
);
assert.doesNotMatch(innerBufferSource, /captureEvent(?:WithDetails)?/);

const graphDirectory = path.join(ROOT, 'etc/cognitive-graphs');
assert.equal(
  fs.existsSync(path.join(graphDirectory, 'conversation-buffer-admission.json')),
  false,
  'Conversation turns must be owned by their producing graph, not a standalone admission graph',
);
assert.equal(
  fs.existsSync(path.join(graphDirectory, 'inner-buffer-admission.json')),
  false,
  'Inner Dialogue producers outside a graph must reuse the canonical nodes without a standalone admission graph',
);
assert.equal(
  fs.existsSync(path.join(graphDirectory, 'system-event.json')),
  false,
  'System event admission must reuse SystemBufferNode directly without a 1-node LangGraph wrapper',
);
assert.equal(
  fs.existsSync(path.join(graphDirectory, 'robot-buffer-admission.json')),
  false,
  'Robot bridge admission must reuse RobotBufferNode directly without a 1-node LangGraph wrapper',
);
assert.equal(
  fs.existsSync(path.join(graphDirectory, 'robot-wake-up-mode.json')),
  false,
  'Wake body events must route into unified environment-mode.json without a retired wake-up graph',
);
assert.equal(
  fs.existsSync(path.join(graphDirectory, 'fast-body-event-mode.json')),
  false,
  'Physical body events must route into unified environment-mode.json without a retired fast-body-event graph',
);
const conversationGraphFiles: string[] = [];
for (const fileName of fs.readdirSync(graphDirectory)) {
  if (!fileName.endsWith('.json')) continue;
  const graph = JSON.parse(fs.readFileSync(path.join(graphDirectory, fileName), 'utf8'));
  const nodes = graph.nodes || [];
  const edges = graph.edges || [];
  const allConversationBuffers = nodes.filter(
    (node: any) => node.data?.nodeType === 'conversation_buffer',
  );
  const conversationBuffers = allConversationBuffers.filter(
    (node: any) => node.data?.properties?.mode !== 'terminal',
  );
  if (conversationBuffers.length > 0) conversationGraphFiles.push(fileName);
  const conversationSavers = nodes.filter((node: any) => node.data?.nodeType === 'memory_capture');
  for (const buffer of conversationBuffers) {
    assert.equal(
      edges.some((edge: any) => edge.target === buffer.id && edge.targetHandle === 'conversationHistory'),
      false,
      `${fileName} must not route unused history into Conversation Buffer`,
    );
    assert.ok(
      conversationSavers.some((saver: any) => edges.some((edge: any) => edge.source === buffer.id
        && edge.sourceHandle === 'entries'
        && edge.target === saver.id
        && edge.targetHandle === 'entries')),
      `${fileName} must route every Conversation Buffer entry to a Conversation Memory Saver`,
    );
  }

  const innerBuffers = nodes.filter((node: any) => node.data?.nodeType === 'inner_dialogue_buffer');
  const innerSavers = nodes.filter((node: any) => node.data?.nodeType === 'inner_dialogue_saver');
  const dreamSavers = nodes.filter((node: any) => node.data?.nodeType === 'dreamer_dream_saver');

  const conversationTtsNodes = fileName === 'environment-mode.json'
    ? []
    : nodes.filter((node: any) => (
      node.data?.nodeType === 'tts' && node.data?.properties?.defaultMode === 'conversation'
    ));
  for (const tts of conversationTtsNodes) {
    // The typed entry port accepts either role. Identify the assistant owner by
    // the saved response that actually reaches speech, not by its input port.
    const connects = (source: string, sourceHandle: string, target: string, targetHandle: string) =>
      edges.some((edge: any) => edge.source === source && edge.sourceHandle === sourceHandle
        && edge.target === target && edge.targetHandle === targetHandle);
    const responseBuffers = [
      ...allConversationBuffers.filter((buffer: any) =>
        connects(buffer.id, 'response', tts.id, 'conversation') || conversationSavers.some((saver: any) =>
          connects(buffer.id, 'entries', saver.id, 'entries')
          && connects(buffer.id, 'response', saver.id, 'passthrough')
          && connects(saver.id, 'passthrough', tts.id, 'conversation'))),
      ...innerBuffers.filter((buffer: any) =>
        innerSavers.some((saver: any) =>
          connects(buffer.id, 'entries', saver.id, 'entries')
          && connects(saver.id, 'text', tts.id, 'conversation'))),
    ];
    assert.equal(responseBuffers.length, 1,
      `${fileName} must speak the exact response retained by one conversation owner`);
  }

  for (const buffer of innerBuffers) {
    const downstreamInnerSaver = innerSavers.some((saver: any) => edges.some((edge: any) => edge.source === buffer.id
      && edge.sourceHandle === 'entries'
      && edge.target === saver.id
      && edge.targetHandle === 'entries'));
    const upstreamDreamSaver = dreamSavers.some((saver: any) => edges.some((edge: any) => edge.source === saver.id
      && ['bufferEntries', 'dream'].includes(edge.sourceHandle)
      && edge.target === buffer.id
      && ['entries', 'text'].includes(edge.targetHandle)));
    assert.ok(
      downstreamInnerSaver || upstreamDreamSaver,
      `${fileName} must route every Inner Dialogue Buffer entry through a specialized long-term saver`,
    );
  }
}

assert.deepEqual(conversationGraphFiles.sort(), [
  'big-brother-tool-mode.json',
  'curiosity-mode.json',
  'dual-mode.json',
  'environment-conversation-mode.json',
  'system-code-review-mode.json',
]);

const directInnerDialogueCapture = files.filter(file => {
  const source = fs.readFileSync(file, 'utf8');
  if (relative(file) === 'packages/core/src/nodes/cognitive/inner-dialogue-saver.node.ts') return false;
  return /type:\s*['"]inner_dialogue['"]/.test(source);
}).map(relative);
assert.deepEqual(
  directInnerDialogueCapture,
  [],
  'Production inner-dialogue writers must admit through the buffer and specialized saver workflow',
);

const legacyNodeTypes = new Set(['buffer_manager', 'inner_dialogue_capture', 'reasoning_capture', 'dual_writer']);
for (const fileName of fs.readdirSync(graphDirectory)) {
  if (!fileName.endsWith('.json')) continue;
  const graph = JSON.parse(fs.readFileSync(path.join(graphDirectory, fileName), 'utf8'));
  for (const node of graph.nodes || []) {
    assert.equal(
      legacyNodeTypes.has(node.data?.nodeType),
      false,
      `${fileName} contains retired node type ${node.data?.nodeType}`,
    );
  }
}

const settings = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc/chat-settings.json'), 'utf8')).settings;
for (const key of ['conversationBufferLimit', 'innerBufferLimit', 'systemBufferLimit', 'robotBufferLimit']) {
  assert.ok(settings[key], `Canonical retention setting is required: ${key}`);
}
for (const key of [
  'maxHistoryMessages',
  'innerDialogHistoryLimit',
  'innerDialogHistoryDays',
  'contextInfluence',
  'historyInfluence',
  'facetInfluence',
  'temperature',
  'semanticSearchThreshold',
  'maxContextChars',
  'userInputPriority',
]) {
  assert.equal(settings[key], undefined, `Legacy retention/unwired setting must be absent: ${key}`);
}

const publicCore = fs.readFileSync(path.join(ROOT, 'packages/core/src/index.ts'), 'utf8');
assert.doesNotMatch(publicCore, /export \* from ['"]\.\/conversation-buffer/);
assert.doesNotMatch(publicCore, /\bwriteBufferEntry\b/);
assert.doesNotMatch(publicCore, /\bsubmitBufferEntry\b/);
assert.doesNotMatch(publicCore, /\bsubmitConversationEntry\b|\bsubmitAgencyConversationEntry\b/);

const productionSource = files.map(file => fs.readFileSync(file, 'utf8')).join('\n');
for (const retiredConversationPath of [
  'conversation-buffer-admission',
  'userMessageAdmitted',
  'submitConversationEntry',
  'submitAgencyConversationEntry',
  'handleAppendBuffer',
]) {
  assert.equal(
    productionSource.includes(retiredConversationPath),
    false,
    `Retired conversation admission path must be absent: ${retiredConversationPath}`,
  );
}

console.log('buffer-ownership.spec.ts: all assertions passed');
