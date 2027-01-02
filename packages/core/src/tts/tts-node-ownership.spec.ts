import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../storage/paths.js';

const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

const chat = read('apps/site/src/components/ChatInterface.svelte');
const centerContent = read('apps/site/src/components/CenterContent.svelte');
const queueConsumer = read('apps/site/src/components/TTSQueueConsumer.svelte');
const ttsComposable = read('apps/site/src/lib/client/composables/useTTS.ts');
const ttsPlaybackHelpers = read('apps/site/src/lib/client/composables/tts-playback-helpers.ts');
const speechPreference = read('apps/site/src/lib/client/assistant-speech-preference.ts');
const queueHandler = read('packages/core/src/api/handlers/tts-queue-stream.ts');
const synthesisStreamHandler = read('packages/core/src/api/handlers/tts-stream.ts');
const deliveryQueue = read('packages/core/src/tts/delivery-queue.ts');
const transport = read('apps/site/src/pages/api/[...path].ts');
const router = read('packages/core/src/api/router.ts');
const unifiedQueueHandler = read('packages/core/src/api/handlers/unified-queue.ts');
const environmentBridgeHandler = read('packages/core/src/api/handlers/environment-bridge.ts');

assert.ok(
  !chat.includes('speakAssistantResponse'),
  'ChatInterface must not infer TTS admission from assistant response text',
);
assert.ok(
  !chat.includes('lastAutoSpoken'),
  'ChatInterface must not retain timer/text deduplication for duplicate TTS admissions',
);
assert.doesNotMatch(
  chat,
  /tts-queue-stream|playAdmittedTTSItem|connectTTSQueueStream/,
  'ChatInterface must not own the node-admitted TTS queue lifecycle',
);
assert.equal(
  (chat.match(/ttsApi\.speak\(/g) || []).length,
  1,
  'ChatInterface may call TTS only for the explicit user speak action',
);
assert.ok(
  chat.includes('on:speakMessage='),
  'the explicit user speak-message control must remain available',
);
assert.match(
  chat,
  /let ttsEnabled = true;/,
  'node-admitted speech must be enabled by default',
);
assert.match(
  chat,
  /ttsEnabled = p\.speechDisabled !== true;/,
  'only the explicit disable-speech preference may suppress node-admitted playback',
);
assert.match(
  chat,
  /speechDisabled: !ttsEnabled/,
  'the main chat speech button must persist the explicit disable-speech preference',
);
assert.match(
  chat,
  /JSON\.stringify\(speechOutputSettings\(next\)\)/,
  'the main chat speech button must synchronize its disable state for server-owned robot speech',
);
assert.match(
  chat,
  /on:click=\{toggleAssistantSpeech\}/,
  'the main chat speech button must use the canonical speech toggle',
);
assert.match(
  chat,
  /async function toggleAssistantSpeech\(\): Promise<void> \{[\s\S]*?if \(!response\.ok\) throw[\s\S]*?ttsEnabled = next !== 'off';[\s\S]*?saveChatPrefs\(\);[\s\S]*?interruptAssistantSpeech\('speech-disabled'\)/,
  'disabling speech from the main chat must stop current audio, cancel synthesis, and persist the choice',
);
assert.doesNotMatch(
  chat,
  /enableAssistantSpeech/,
  'microphone modes must not override the explicit disable-speech preference',
);
assert.match(
  centerContent,
  /import TTSQueueConsumer from ['"]\.\/TTSQueueConsumer\.svelte['"]/,
  'the always-mounted application center must import the admitted TTS queue consumer',
);
const queueConsumerMount = centerContent.indexOf('<TTSQueueConsumer />');
const firstViewBranch = centerContent.search(/\{#if\s+\$activeView\b/);
assert.ok(
  queueConsumerMount >= 0 && firstViewBranch >= 0 && queueConsumerMount < firstViewBranch,
  'the admitted TTS queue consumer must mount outside the Chat view condition',
);
assert.match(
  queueConsumer,
  /apiEventSource\(`\/api\/tts-queue-stream\?consumerId=\$\{encodeURIComponent\(consumerId\)\}/,
  'the app-level consumer must identify itself to the node-owned local TTS queue',
);
assert.match(
  queueConsumer,
  /readAssistantSpeechEnabled\(\)[\s\S]*?ttsApi\.speak\(/,
  'the app-level consumer must honor the explicit speech disable preference before playback',
);
assert.doesNotMatch(
  queueConsumer,
  /viewDependency|document\.hidden|shouldPlayAdmittedSpeech|innerDialogueVisible/,
  'automatic playback must not stop when Chat unmounts, the tab hides, or passive Chat streams suspend',
);
assert.match(
  speechPreference,
  /speechDisabled[^]*?=== true/,
  'only speechDisabled=true may suppress app-level admitted playback',
);
assert.match(
  ttsComposable,
  /const sharedTTSApi = createTTS\(\);[\s\S]*?export function useTTS\(\) \{[\s\S]*?return sharedTTSApi;/,
  'manual and automatic speech must share one audio channel and browser unlock state',
);
assert.doesNotMatch(
  ttsComposable,
  /fetchSpeechOutputTarget|outputTarget === 'robot'/,
  'the browser playback actuator must not choose or invoke outward robot delivery',
);
assert.doesNotMatch(
  synthesisStreamHandler,
  /renderRobotSpeech|getSpeechOutputSettings|outputTarget/,
  'the local synthesis stream must not provide an alternate robot delivery route',
);
assert.doesNotMatch(
  queueHandler,
  /popTTSQueue/,
  'the queue stream must never remove speech before delivery is acknowledged',
);
assert.match(
  queueHandler,
  /claimNextTTS\([\s\S]*?handleTtsQueueDelivery[\s\S]*?updateTTSDelivery/,
  'the core queue handler must own claim and delivery acknowledgement',
);
assert.match(
  queueConsumer,
  /action: DeliveryAction[\s\S]*?'renew'[\s\S]*?outcome === 'completed'[\s\S]*?'interrupt'[\s\S]*?'retry'/,
  'the playback client must renew its lease and distinguish completion, interruption, and failure',
);
assert.match(
  queueConsumer,
  /audioUnlocked = await ttsApi\.ensureAudioUnlocked\(\)[\s\S]*?if \(!audioUnlocked\)[\s\S]*?updateDelivery\(item, 'retry'\)[\s\S]*?pauseQueueUntilAudioUnlocked\(\)/,
  'audio-blocked playback must release its lease and pause claims until a user gesture',
);
assert.match(
  queueConsumer,
  /onMount\([\s\S]*?armAudioUnlockListeners\(\)[\s\S]*?enableQueuePlayback\(\)/,
  'the queue consumer must establish audio readiness before opening its claim stream',
);
assert.match(
  ttsPlaybackHelpers,
  /export async function resumeAudioContextWithTimeout[\s\S]*?Promise\.race/,
  'browser audio unlock helper must race context.resume against a bounded timeout',
);
assert.match(
  ttsComposable,
  /resumeAudioContextWithTimeout[\s\S]*?ensureAudioUnlocked\(\): Promise<boolean>/,
  'browser audio unlock must have an explicit bounded readiness result',
);
assert.match(
  deliveryQueue,
  /interrupt\([\s\S]*?advanceGeneration[\s\S]*?queue\.items = \[\][\s\S]*?updateDelivery\(/,
  'the TTS delivery owner must atomically supersede queued speech and retain explicit item lifecycle updates',
);
assert.match(
  router,
  /method: 'POST', pattern: '\/api\/tts-queue-delivery', handler: handleTtsQueueDelivery/,
  'Core must register TTS delivery over its existing handler',
);
assert.match(
  router,
  /method: 'POST', pattern: '\/api\/tts-queue-interrupt', handler: handleTtsQueueInterrupt/,
  'Core must register TTS interruption over its existing handler',
);
assert.match(transport, /export const ALL = astroHandler/);
assert.match(
  chat,
  /sendMessage\(\)[\s\S]*?interruptAssistantSpeech\('user-input'\)/,
  'new chat input must interrupt prior speech without waiting for audio completion',
);
assert.match(
  queueConsumer,
  /data\.type === 'interrupt'[\s\S]*?activeDeliveryId[\s\S]*?interruptPlaybackRequest\(activeDeliveryId, 'interrupted'\)/,
  'server-owned supersession must stop only the correlated queue playback request',
);
assert.match(
  unifiedQueueHandler,
  /(?:body\.type|workType) === 'user_message'[\s\S]*?beginTTSUserTurn[\s\S]*?ttsGeneration/,
  'the work coordinator must capture a speech generation when it accepts user input',
);
assert.match(
  environmentBridgeHandler,
  /environmentObservationStartsUserTurn[\s\S]*?event\.source === 'player'[\s\S]*?beginTTSUserTurn/,
  'Environment Bridge player input must use the same core interruption contract',
);

const ttsNode = read('packages/core/src/nodes/output/tts.node.ts');
assert.match(
  ttsNode,
  /generation:[\s\S]*?context\.ttsGeneration/,
  'tts-out must preserve the generation captured by the user-input owner',
);
assert.match(
  ttsNode,
  /const route = settings\.outputTarget[\s\S]*?if \(route === 'robot'\)[\s\S]*?renderRobot\([\s\S]*?dependencies\.queue/,
  'the standard TTS node must use the saved destination for all workflow speech before browser admission',
);

const apiHandlerRoot = path.join(ROOT, 'packages/core/src/api/handlers');
for (const entry of fs.readdirSync(apiHandlerRoot, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.spec.ts')) continue;
  const source = fs.readFileSync(path.join(apiHandlerRoot, entry.name), 'utf8');
  assert.doesNotMatch(
    source,
    /\b(?:queueTTS|renderRobotSpeech)\s*\(/,
    `API handler ${entry.name} must use graph-owned TTS Output rather than invoke a delivery actuator directly`,
  );
}

const environmentModeGraph = JSON.parse(
  read('etc/cognitive-graphs/environment-mode.json'),
) as {
  nodes: Array<{
    id: string;
    type?: string;
    data?: { nodeType?: string; label?: string; title?: string; properties?: Record<string, unknown>; activation?: Record<string, unknown> };
  }>;
  edges: Array<{
    source?: string;
    target?: string;
    sourceHandle?: string;
    targetHandle?: string;
  }>;
};

const modeTtsNodes = environmentModeGraph.nodes.filter(node => node.data?.nodeType === 'tts');
assert.ok(
  modeTtsNodes.length === 1 || modeTtsNodes.length === 2,
  `Environment Mode must contain 1 or 2 standard TTS Output nodes (found ${modeTtsNodes.length})`,
);
for (const node of modeTtsNodes) {
  assert.equal(node.type, 'outputNode', `Environment Mode TTS node ${node.id} must be an outputNode`);
}

const conversationTtsNodes = modeTtsNodes.filter(
  node => node.data?.properties?.defaultMode === 'conversation',
);
assert.equal(
  conversationTtsNodes.length,
  1,
  'Environment Mode must contain exactly one outward Conversation TTS Output node',
);
assert.equal(conversationTtsNodes[0]?.data?.properties?.source, 'environment-mode');
assert.deepEqual(
  environmentModeGraph.edges
    .filter(edge => edge.target === conversationTtsNodes[0]!.id && edge.targetHandle === 'conversation')
    .map(edge => [edge.source, edge.sourceHandle]),
  [['tool-dispatch', 'speechText']],
  'Environment Mode outward Conversation TTS Output must be driven solely by the visible Embodied Tool Dispatch speechText port',
);

const innerTtsNodes = modeTtsNodes.filter(
  node => node.data?.properties?.defaultMode === 'inner',
);
assert.ok(
  innerTtsNodes.length <= 1,
  'Environment Mode may contain at most one optional dev Speak Thoughts Aloud (Dev) TTS Output node',
);
assert.equal(
  conversationTtsNodes.length + innerTtsNodes.length,
  modeTtsNodes.length,
  'Every Environment Mode TTS Output node must declare defaultMode "conversation" or "inner"',
);
if (innerTtsNodes.length === 1) {
  const innerTts = innerTtsNodes[0]!;
  assert.equal(innerTts.data?.properties?.source, 'environment-mode-inner');
  assert.deepEqual(
    environmentModeGraph.edges
      .filter(edge => edge.target === innerTts.id && (edge.targetHandle === 'conversation' || edge.targetHandle === 'text'))
      .map(edge => [edge.source, edge.sourceHandle]),
    [],
    'Environment Mode dev thinking-aloud TTS Output must not accept conversation or generic text ports',
  );
  const innerEdges = environmentModeGraph.edges
    .filter(edge => edge.target === innerTts.id && edge.targetHandle === 'innerDialogue')
    .map(edge => [edge.source, edge.sourceHandle]);
  if (innerEdges.length > 0) {
    assert.deepEqual(
      innerEdges,
      [['inner-dialogue-out', 'passthrough']],
      'When connected, Environment Mode dev thinking-aloud TTS Output must be driven solely by Inner Dialogue Buffer passthrough',
    );
  }
}

const environmentGraph = JSON.parse(
  read('etc/cognitive-graphs/environment-conversation-mode.json'),
) as {
  nodes: Array<{
    id: string;
    type?: string;
    data?: { nodeType?: string; label?: string; title?: string; properties?: Record<string, unknown>; activation?: Record<string, unknown> };
  }>;
  edges: Array<{
    source?: string;
    target?: string;
    sourceHandle?: string;
    targetHandle?: string;
  }>;
};

const ttsNodes = environmentGraph.nodes.filter(node => node.data?.nodeType === 'tts');
assert.equal(ttsNodes.length, 1, 'Environment Conversation Mode retains one conditional standalone TTS Output node');
assert.equal(ttsNodes[0]?.type, 'outputNode');
assert.ok(
  Array.isArray((ttsNodes[0]?.data?.activation as { when?: unknown[] } | undefined)?.when),
  'Environment Conversation Mode TTS must be gated on standalone speak activation so parent Environment Mode never double-speaks',
);

const ttsNodeId = ttsNodes[0]!.id;
assert.equal(environmentGraph.nodes.find(node => node.id === 'conversation-buffer')?.data?.nodeType, 'conversation_buffer');
assert.equal(environmentGraph.nodes.find(node => node.id === 'memory-capture')?.data?.nodeType, 'memory_capture');
for (const [sourceHandle, targetHandle] of [['entries', 'entries'], ['response', 'passthrough']]) {
  assert.ok(environmentGraph.edges.some(edge =>
    edge.source === 'conversation-buffer'
    && edge.sourceHandle === sourceHandle
    && edge.target === 'memory-capture'
    && edge.targetHandle === targetHandle
  ),
  'Environment Conversation Mode must save the admitted buffer entries and forward the same response to speech');
}
assert.deepEqual(
  environmentGraph.edges.filter(edge => edge.target === ttsNodeId && edge.targetHandle === 'conversation')
    .map(edge => [edge.source, edge.sourceHandle]),
  [['memory-capture', 'passthrough']],
  'Standalone conversation delivery must pass through Conversation Buffer and Memory Saver before the standard TTS input',
);

for (const graph of [environmentModeGraph, environmentGraph]) {
  for (const node of graph.nodes) {
    const displayName = `${node.data?.label || ''} ${node.data?.title || ''}`;
    if (/\b(?:speech|tts)\b/i.test(displayName)) {
      assert.equal(
        node.data?.nodeType,
        'tts',
        `speech-labelled Environment Mode node ${node.id} must use the standard TTS executor`,
      );
    }
  }
}

assert.equal(
  fs.existsSync(path.join(ROOT, 'etc/cognitive-graphs/robot-speech-mode.json')),
  false,
  'Single-node robot-speech-mode.json wrapper must be retired in favor of direct Coordinator playback admission',
);

const cognitiveGraphsDir = path.join(ROOT, 'etc/cognitive-graphs');
const canonicalGraphFiles = fs.readdirSync(cognitiveGraphsDir)
  .filter(name => name.endsWith('.json'))
  .sort();
assert.ok(canonicalGraphFiles.length > 0, 'Expected canonical cognitive graphs in etc/cognitive-graphs');

let verifiedInnerTtsCount = 0;
let verifiedConversationTtsCount = 0;
for (const graphFile of canonicalGraphFiles) {
  const graph = JSON.parse(read(path.join('etc/cognitive-graphs', graphFile))) as {
    nodes?: Array<{
      id: string;
      type?: string;
      data?: { nodeType?: string; properties?: Record<string, unknown> };
    }>;
    edges?: Array<{
      source?: string;
      target?: string;
      sourceHandle?: string;
      targetHandle?: string;
    }>;
  };
  const nodes = graph.nodes ?? [];
  const edges = graph.edges ?? [];
  for (const node of nodes) {
    if (node.data?.nodeType !== 'tts') continue;
    const defaultMode = node.data?.properties?.defaultMode;
    const incomingEdges = edges.filter(edge => edge.target === node.id);
    if (defaultMode === 'inner') {
      verifiedInnerTtsCount += 1;
      assert.equal(
        node.data?.properties?.muted,
        true,
        `${graphFile} inner TTS Output node ${node.id} must set properties.muted === true by default`,
      );
      assert.ok(
        incomingEdges.some(edge => edge.targetHandle === 'innerDialogue'),
        `${graphFile} inner TTS Output node ${node.id} must keep its incoming innerDialogue edge connected on the canvas`,
      );
    } else if (defaultMode === 'conversation') {
      verifiedConversationTtsCount += 1;
      assert.notEqual(
        node.data?.properties?.muted,
        true,
        `${graphFile} conversation TTS Output node ${node.id} must not be muted by default`,
      );
    }
  }
}
assert.ok(
  verifiedInnerTtsCount >= 5,
  `Expected at least 5 canonical inner TTS Output nodes across genuine first-person thought graphs (found ${verifiedInnerTtsCount})`,
);
for (const operationalGraphFile of [
  'robot-autonomy-controller-mode.json',
  'desire-planner.json',
  'desire-executor.json',
]) {
  const opGraph = JSON.parse(read(path.join('etc/cognitive-graphs', operationalGraphFile))) as {
    nodes?: Array<{ id: string; data?: { nodeType?: string } }>;
  };
  const opNodes = opGraph.nodes ?? [];
  assert.ok(
    opNodes.some(node => node.data?.nodeType === 'system_buffer'),
    `${operationalGraphFile} must route operational telemetry to system_buffer`,
  );
  assert.equal(
    opNodes.some(node =>
      node.data?.nodeType === 'tts'
      || node.data?.nodeType === 'inner_dialogue_buffer'
      || node.data?.nodeType === 'inner_dialogue_saver'
    ),
    false,
    `${operationalGraphFile} must not write operational dispatches/status to inner_dialogue_buffer, inner_dialogue_saver, or tts`,
  );
}
assert.ok(
  verifiedConversationTtsCount >= 5,
  `Expected at least 5 canonical conversation TTS Output nodes (found ${verifiedConversationTtsCount})`,
);

function walkSourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      files.push(...walkSourceFiles(full));
    } else if (entry.isFile() && /\.(ts|mts)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

for (const rootDir of ['packages', 'brain']) {
  for (const fullPath of walkSourceFiles(path.join(ROOT, rootDir))) {
    const relative = path.relative(ROOT, fullPath).split(path.sep).join('/');
    if (relative === 'packages/core/src/nodes/output/tts.node.ts') continue;
    if (/\.(spec|test)\.(ts|mts)$/.test(relative)) continue;
    const source = fs.readFileSync(fullPath, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(
      source,
      /\bdeliverTTSOutput\b/,
      `${relative} must not import or call deliverTTSOutput directly; route speech exclusively through a visible TTS Output graph node`,
    );
  }
}

console.log('tts-node-ownership.spec.ts passed');
