import { reasoningProperty } from '../llm/model-router.schema.js';
import { isModelRole, MODEL_ROLE_OPTIONS } from '../../model-roles.js';
/**
 * Curator LLM Node
 * Generates conversational exchanges from raw memories
 */

import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import { createHash } from 'node:crypto';
import { episodicSourceHash } from '../../memory.js';
import { callLLM } from '../../model-router.js';
import { renderPromptTemplate } from '../prompt-template.js';
import {
  CURATOR_POLICY_VERSION,
  formatCuratorPromptSections,
  isMemoryTypeExcludedByPolicy,
  isUnpromptedAutonomousConversation,
  loadProfileMemoryTypePolicy,
  type CuratedMemory,
  type CuratorItemResult,
  type EpisodicMemory,
} from './contracts.js';

export const CURATOR_RESPONSE_JSON_SCHEMA: Record<string, unknown> = {
  anyOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: [
        'conversationalEssence',
        'userMessage',
        'assistantResponse',
        'context',
        'flags',
        'rejectionReason',
        'suitableForTraining',
      ],
      properties: {
        conversationalEssence: { type: 'string', minLength: 1 },
        userMessage: { type: 'string', minLength: 1 },
        assistantResponse: { type: 'string', minLength: 1 },
        context: { type: 'string' },
        flags: { type: 'array', items: { type: 'string' } },
        rejectionReason: { anyOf: [{ type: 'null' }, { const: '' }] },
        suitableForTraining: { const: true },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: [
        'conversationalEssence',
        'userMessage',
        'assistantResponse',
        'context',
        'flags',
        'rejectionReason',
        'suitableForTraining',
      ],
      properties: {
        conversationalEssence: { type: 'string', minLength: 1 },
        userMessage: { type: 'string' },
        assistantResponse: { type: 'string' },
        context: { type: 'string' },
        flags: { type: 'array', items: { type: 'string' } },
        rejectionReason: { type: 'string', minLength: 1 },
        suitableForTraining: { const: false },
      },
    },
  ],
};

const DISALLOWED_CURATOR_ROLES = new Set(['environmentActionSelector', 'embedder']);
const CURATOR_ROLE_OPTIONS = MODEL_ROLE_OPTIONS.filter(option => !DISALLOWED_CURATOR_ROLES.has(option.value));

const DEFAULT_SYSTEM_PROMPT_TEMPLATE = `You review attributed source memories for Ainekio's Persona SFT training dataset.

PERSONA CONTEXT:
{{personaSummary}}

COGNITIVE MODE: {{cognitiveMode}}
MEMORY TYPE: {{memoryType}}
SOURCE KIND: {{exchangeKind}}

Review the memory for persona fidelity, grounded embodied truthfulness, and natural companion interaction.
The cognitive mode describes where the record originated; it does not change the author of a message.

- When SOURCE KIND is "recorded-exchange", evaluate the exact supplied user message and assistant response against any supplied TURN ATTRIBUTION & TOOL RECEIPTS. Code preserves both source messages verbatim when accepted.
- When SOURCE KIND is "standalone-companion-memory" (such as a dream, reflection, or observation written from Ainekio's perspective), the supplied Memory content IS Ainekio's assistant response (preserved verbatim by code). If suitable for training, synthesize only a natural first-person user question or prompt in "userMessage" that would elicit that response (never write "None", meta-commentary, or a third-person summary). Do not treat imagined dreams or reflections as external physical events.

=== QUALITY CRITERIA ===

REJECT (suitableForTraining=false) if ANY of these apply:

1. CONTAMINATION & ANTI-PERSONA IDENTITY BREAKS:
   - Repetitive phrases repeated 3+ times, garbled text, or self-referential echo loops
   - Generic disembodied AI disclaimers that contradict Ainekio's embodied companion identity or Sleep/Dream architecture (e.g., "As an AI", "I am an artificial intelligence and do not dream or sleep")
   - Leaking underlying LLM/provider deployment names into companion speech (e.g., "connected on Gemini...", "running on Qwen...")
   - Stock robotic kiosk introductions ("Hello, I am Ainekio") when responding to an ongoing familiar conversation

2. UNGROUNDED EMBODIED CLAIMS & INFRASTRUCTURE FAULT ARTIFACTS:
   - Roleplay stage-direction asterisks (*stretches*, *bows*, *rolling forward*) acting out physical motion in text, OR plain-text claims asserting a physical movement, posture change, or fresh camera capture when recorded TURN ATTRIBUTION explicitly shows zero matching tool execution
   - Replies dominated by transient internal service/daemon crashes, loopback ports, raw schema errors, or uncalibrated dead-sensor artefacts (e.g., "connection to 127.0.0.1:8794 failed", "404 error", "battery reads 0 volts", "Each pose joint needs its corresponding angle", or uncompleted mid-action cancellation excuses)
   - Leaked private instructions, raw JSON telemetry dumps, or malformed output

3. AUTOMATED TEST HARNESSES & DIAGNOSTIC PROBES:
   - Automated test-runner or benchmark prompts and verbatim echo probes (e.g., "Robot Function Tester", "say exactly: The test word is...", scripted Codex/harness smoke checks) rather than genuine companion interaction

4. LOW-QUALITY OR INCOMPLETE EXCHANGES:
   - Empty, cut-off, or mid-step partial progress blurbs that do not answer the user's request
   - Responses that ignore the user's message or hallucinate unverified room sightings

Do not reject genuine companion refusals, honest perceptual uncertainty (e.g., glare, occlusion, target not visible after looking), concise natural replies solely for their length, or coherent legacy pre-attribution exchanges solely because historical tool receipts were not logged yet. Do not claim corpus-wide duplication from a single record.

ACCEPT (suitableForTraining=true) ONLY if:
- Coherent, natural companion expression consistent with Ainekio's persona and embodied reality
- Any physical or perceptual claim is consistent with supplied tool/receipt attribution
- Substantive conversational, reflective, therapeutic, or dream content worth reinforcing in Persona LoRA weights

=== OUTPUT FORMAT ===

Respond with JSON:
{
  "conversationalEssence": "1-sentence summary of the exchange or memory",
  "userMessage": "Exact user message (for recorded-exchange) or natural synthesized user prompt (for standalone-companion-memory)",
  "assistantResponse": "Exact assistant response (for recorded-exchange) or exact standalone memory content",
  "context": "Brief attribution note",
  "flags": ["contamination", "anti-persona", "ungrounded-physical-claim", "infrastructure-fault", "test-harness", "insufficient-context", "unverified-claim"],
  "rejectionReason": "Required 1-sentence reason whenever suitableForTraining is false",
  "suitableForTraining": true/false
}`;

const DEFAULT_USER_PROMPT_TEMPLATE = `TURN ATTRIBUTION & TOOL RECEIPTS:
{{attributionSection}}

{{sourceSection}}`;

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Curator response requires a non-empty ${key}`);
  }
  return value.trim();
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new Error(`Curator response ${key} must be a string`);
  return value.trim() || undefined;
}

function stringArray(record: Record<string, unknown>, key: string): string[] {
  const value = record[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`Curator response ${key} must be an array of strings`);
  }
  return value.map(item => item.trim()).filter(Boolean);
}

function cognitiveMode(memory: EpisodicMemory): Pick<CuratedMemory, 'cognitiveMode' | 'cognitiveModeSource'> {
  const value = memory.metadata?.cognitiveMode;
  if (value === 'dual' || value === 'agent' || value === 'emulation' || value === 'environment') {
    return { cognitiveMode: value, cognitiveModeSource: 'metadata' };
  }
  if (value === undefined || value === null || value === '') {
    return { cognitiveMode: 'dual', cognitiveModeSource: 'legacy-default' };
  }
  throw new Error(`Curator source memory ${memory.id} has invalid cognitive mode: ${String(value)}`);
}

export function parseCuratorResponse(
  content: string,
  memory: EpisodicMemory,
  curatedAt = new Date().toISOString(),
): CuratedMemory {
  if (typeof memory.id !== 'string' || !memory.id.trim()) throw new Error('Curator source memory requires an id');
  if (typeof memory.timestamp !== 'string' || Number.isNaN(Date.parse(memory.timestamp))) {
    throw new Error(`Curator source memory ${memory.id} has an invalid timestamp`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content.trim());
  } catch (error) {
    throw new Error(`Curator response is not valid JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Curator response must be a JSON object');
  }

  const result = parsed as Record<string, unknown>;
  if (typeof result.suitableForTraining !== 'boolean') {
    throw new Error('Curator response suitableForTraining must be a boolean');
  }

  const suitableForTraining = result.suitableForTraining;
  const rejectionReason = optionalString(result, 'rejectionReason');
  if (!suitableForTraining && !rejectionReason) {
    throw new Error('Rejected curator responses require rejectionReason');
  }

  const mode = cognitiveMode(memory);
  const sourceUserMessage = memory.content;
  const sourceAssistantResponse = memory.response;
  const hasSourceExchange = Boolean(sourceUserMessage.trim() && sourceAssistantResponse?.trim());
  let acceptedUserMessage: string | undefined;
  let acceptedAssistantResponse: string | undefined;
  if (suitableForTraining) {
    if (hasSourceExchange) {
      acceptedUserMessage = sourceUserMessage;
      acceptedAssistantResponse = sourceAssistantResponse;
    } else {
      const synthesizedPrompt = requiredString(result, 'userMessage');
      if (/^(?:none|n\/a|null)\b/i.test(synthesizedPrompt)) {
        throw new Error('Standalone curator response requires a synthesized userMessage, not a placeholder');
      }
      if (synthesizedPrompt.trim() === sourceUserMessage.trim()) {
        throw new Error('Standalone curator response userMessage must synthesize a prompt rather than copying source content verbatim');
      }
      acceptedUserMessage = synthesizedPrompt;
      acceptedAssistantResponse = sourceUserMessage;
    }
  }
  return {
    id: memory.id,
    originalTimestamp: memory.timestamp,
    conversationalEssence: requiredString(result, 'conversationalEssence'),
    context: optionalString(result, 'context') ?? '',
    userMessage: suitableForTraining ? acceptedUserMessage : optionalString(result, 'userMessage'),
    assistantResponse: suitableForTraining ? acceptedAssistantResponse : optionalString(result, 'assistantResponse'),
    curatedAt,
    flags: stringArray(result, 'flags'),
    suitableForTraining,
    rejectionReason,
    ...mode,
    memoryType: typeof memory.type === 'string' && memory.type.trim() ? memory.type.trim() : 'conversation',
    sourceMemoryIds: memory.sourceMemoryIds?.length ? [...memory.sourceMemoryIds] : [memory.id],
    provenance: {
      policyVersion: CURATOR_POLICY_VERSION,
      sourceHashes: memory.sourceHashes ?? { [memory.id]: episodicSourceHash(memory) },
      kind: hasSourceExchange ? 'recorded-exchange' : 'synthetic-exchange',
      ...(typeof memory.metadata?.sessionId === 'string' && memory.metadata.sessionId.trim()
        ? { sessionId: memory.metadata.sessionId } : {}),
      ...([-1, 0, 1].includes(Number(memory.metadata?.reinforcementSignal))
        && memory.metadata?.reinforcementSignal !== undefined
        ? { reinforcementSignal: Number(memory.metadata.reinforcementSignal) } : {}),
    },
  };
}

function memoryPaths(memory: EpisodicMemory & { path: string }): string[] {
  return memory.sourcePaths?.length ? [...new Set(memory.sourcePaths)] : [memory.path];
}

const execute: NodeExecutor = async (inputs, context, properties) => {
  // Inputs are keyed by targetHandle name from graph edges, not array index
  const memoriesInput = inputs.memories || inputs[0];
  const memories: (EpisodicMemory & { path: string })[] = memoriesInput?.memories || memoriesInput || [];
  const personaSummary = (inputs.personaSummary || inputs[1]) as string;
  if (typeof personaSummary !== 'string' || !personaSummary.trim()) {
    throw new Error('Curator requires non-empty persona context');
  }
  const rawTemperature = context.curatorTemperature ?? properties?.temperature ?? 0.3;
  const temperature = Number(rawTemperature);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 1) {
    throw new Error(`Curator temperature must be between 0 and 1, received: ${rawTemperature}`);
  }
  const role = properties?.role ?? 'curator';
  if (!isModelRole(role) || DISALLOWED_CURATOR_ROLES.has(role)) {
    throw new Error(`Invalid Curator LLM role: ${String(role)}`);
  }
  const systemPromptTemplate = properties?.systemPromptTemplate ?? DEFAULT_SYSTEM_PROMPT_TEMPLATE;
  const userPromptTemplate = properties?.userPromptTemplate ?? DEFAULT_USER_PROMPT_TEMPLATE;
  const rawUsername = context.username || context.userId;
  const username = typeof rawUsername === 'string' ? rawUsername.trim() : '';
  if (!username || username === 'anonymous' || username === 'guest') {
    throw new Error('Curator LLM requires an authenticated user');
  }
  const signal = (context.abortSignal ?? context.signal) as AbortSignal | undefined;
  signal?.throwIfAborted();

  if (!memories || memories.length === 0) {
    return {
      success: true,
      curatedMemories: [],
      count: 0,
      sourceCount: 0,
      acceptedCount: 0,
      rejectedCount: 0,
      failedCount: 0,
    };
  }

  const curatedResults: CuratorItemResult[] = [];
  const sourceCount = memories.reduce((count, memory) => count + memoryPaths(memory).length, 0);
  const memoryTypePolicy = loadProfileMemoryTypePolicy(username);

  for (const memory of memories) {
    signal?.throwIfAborted();
    if (!memory || typeof memory.content !== 'string' || !memory.content.trim()) {
      const originalMemoryPaths = memory ? memoryPaths(memory) : [];
      curatedResults.push({
        success: false,
        originalMemoryPath: originalMemoryPaths[0] || '',
        originalMemoryPaths,
        memoryId: memory?.id || 'unknown',
        error: 'Curator received a memory without content',
      });
      continue;
    }

    // Retain a durable rejection so feedback remains visible and does not recur
    // as pending work. Negative examples are not positive SFT demonstrations.
    if (memory.metadata?.reinforcementSignal === -1 || memory.tags?.includes('feedback')) {
      const originalMemoryPaths = memoryPaths(memory);
      try {
        const curated = parseCuratorResponse(JSON.stringify({
          suitableForTraining: false, conversationalEssence: 'Feedback excluded from positive demonstrations',
          rejectionReason: 'Feedback records and negatively rated outputs are excluded from positive SFT examples.',
          flags: ['feedback'],
        }), memory);
        curatedResults.push({ success: true, disposition: 'rejected', curated,
          originalMemoryPath: originalMemoryPaths[0] || memory.path, originalMemoryPaths, memoryId: memory.id });
      } catch (error) {
        curatedResults.push({
          success: false,
          originalMemoryPath: originalMemoryPaths[0] || memory.path,
          originalMemoryPaths,
          memoryId: memory.id,
          error: (error as Error).message,
        });
      }
      continue;
    }

    let sourceCognitiveMode: CuratedMemory['cognitiveMode'];
    try {
      sourceCognitiveMode = cognitiveMode(memory).cognitiveMode;
    } catch (error) {
      const originalMemoryPaths = memoryPaths(memory);
      curatedResults.push({
        success: false,
        originalMemoryPath: originalMemoryPaths[0] || memory.path,
        originalMemoryPaths,
        memoryId: memory.id,
        error: (error as Error).message,
      });
      continue;
    }
    const memoryType = memory.type || 'conversation';

    if (isUnpromptedAutonomousConversation(memory)) {
      const originalMemoryPaths = memoryPaths(memory);
      try {
        const curated = parseCuratorResponse(JSON.stringify({
          suitableForTraining: false,
          conversationalEssence: 'Unprompted autonomous or body-event utterance excluded from [user, assistant] Persona SFT',
          rejectionReason: 'Unprompted autonomous or body-event speech has no human user turn and belongs to embodied trajectory curation rather than synthetic [user, assistant] Persona SFT.',
          flags: ['unprompted-autonomous-utterance'],
        }), memory);
        curatedResults.push({
          success: true,
          disposition: 'rejected',
          curated,
          originalMemoryPath: originalMemoryPaths[0] || memory.path,
          originalMemoryPaths,
          memoryId: memory.id,
        });
      } catch (error) {
        curatedResults.push({
          success: false,
          originalMemoryPath: originalMemoryPaths[0] || memory.path,
          originalMemoryPaths,
          memoryId: memory.id,
          error: (error as Error).message,
        });
      }
      continue;
    }

    if (isMemoryTypeExcludedByPolicy(memoryTypePolicy, memoryType)) {
      const originalMemoryPaths = memoryPaths(memory);
      try {
        const curated = parseCuratorResponse(JSON.stringify({
          suitableForTraining: false,
          conversationalEssence: 'Excluded from positive SFT dataset by profile memory-type policy',
          rejectionReason: `Memory type "${memoryType}" has 0% positive SFT allocation in training.json.`,
          flags: ['excluded-memory-type'],
        }), memory);
        curatedResults.push({
          success: true,
          disposition: 'rejected',
          curated,
          originalMemoryPath: originalMemoryPaths[0] || memory.path,
          originalMemoryPaths,
          memoryId: memory.id,
        });
      } catch (error) {
        curatedResults.push({
          success: false,
          originalMemoryPath: originalMemoryPaths[0] || memory.path,
          originalMemoryPaths,
          memoryId: memory.id,
          error: (error as Error).message,
        });
      }
      continue;
    }

    const { exchangeKind, attributionSection, sourceSection } = formatCuratorPromptSections(memory);
    const systemPrompt = renderPromptTemplate(systemPromptTemplate, {
      personaSummary,
      cognitiveMode: sourceCognitiveMode,
      memoryType,
      exchangeKind,
    });
    const userPrompt = renderPromptTemplate(userPromptTemplate, {
      content: memory.content,
      response: memory.response || '',
      responseSection: memory.response
        ? `Assistant response:\n${memory.response}\n\nPreserve the supplied user and assistant messages exactly.`
        : '',
      attributionSection,
      sourceSection,
      memory,
    });

    const messages: any[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];

    try {
      signal?.throwIfAborted();
      const response = await callLLM({
        role,
        messages,
        userId: username,
        cognitiveMode: context.cognitiveMode,
        signal,
        options: {
          enableThinking: properties?.enableThinking === true,
          temperature,
          format: 'json',
          jsonSchema: CURATOR_RESPONSE_JSON_SCHEMA,
        },
        keepAlive: 0, // Unload model immediately - background agent shouldn't hog VRAM
      });
      signal?.throwIfAborted();

      const curated = parseCuratorResponse(response.content, memory);
      curated.provenance!.promptHash = createHash('sha256').update(systemPrompt + '\n' + userPrompt).digest('hex');
      if (response.model) curated.provenance!.model = response.model;
      const originalMemoryPaths = memoryPaths(memory);

      // Log rejections for debugging
      if (!curated.suitableForTraining) {
        console.log(`[curator_llm] ❌ Rejected memory ${memory.id}: ${curated.rejectionReason || 'No reason provided'}`);
      }

      curatedResults.push({
        success: true,
        disposition: curated.suitableForTraining ? 'accepted' : 'rejected',
        curated,
        originalMemoryPath: originalMemoryPaths[0] || memory.path,
        originalMemoryPaths,
        memoryId: memory.id,
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') {
        throw error;
      }
      const originalMemoryPaths = memoryPaths(memory);
      curatedResults.push({
        success: false,
        originalMemoryPath: originalMemoryPaths[0] || memory.path,
        originalMemoryPaths,
        memoryId: memory.id,
        error: (error as Error).message,
      });
    }
  }

  const acceptedCount = curatedResults.filter(result => result.disposition === 'accepted').length;
  const rejectedCount = curatedResults.filter(result => result.disposition === 'rejected').length;
  const failedCount = curatedResults.filter(result => !result.success).length;

  return {
    success: failedCount === 0,
    curatedMemories: curatedResults,
    count: curatedResults.length,
    sourceCount,
    acceptedCount,
    rejectedCount,
    failedCount,
  };
};

export const CuratorLLMNode: NodeDefinition = defineNode({
  id: 'curator_llm',
  name: 'Curator LLM',
  category: 'curator',
  inputs: [
    { name: 'memories', type: 'object', description: 'Uncurated memories' },
    { name: 'personaSummary', type: 'string', description: 'Persona context' },
  ],
  outputs: [
    { name: 'curatedMemories', type: 'array' },
    { name: 'count', type: 'number' },
    { name: 'sourceCount', type: 'number' },
    { name: 'acceptedCount', type: 'number' },
    { name: 'rejectedCount', type: 'number' },
    { name: 'failedCount', type: 'number' },
  ],
  properties: {
    enableThinking: false,
    temperature: 0.3,
    role: 'curator',
    systemPromptTemplate: DEFAULT_SYSTEM_PROMPT_TEMPLATE,
    userPromptTemplate: DEFAULT_USER_PROMPT_TEMPLATE,
  },
  propertySchemas: {
    enableThinking: reasoningProperty,
    temperature: {
      type: 'number',
      default: 0.3,
      label: 'Temperature',
      min: 0,
      max: 1,
      step: 0.1,
    },
    role: {
      type: 'select',
      default: 'curator',
      label: 'LLM Role',
      options: [...CURATOR_ROLE_OPTIONS],
    },
    systemPromptTemplate: {
      type: 'text_multiline',
      default: DEFAULT_SYSTEM_PROMPT_TEMPLATE,
      label: 'System Prompt Template',
      description: 'Template variables: {{personaSummary}}, {{cognitiveMode}}, {{memoryType}}, {{exchangeKind}}.',
      rows: 28,
    },
    userPromptTemplate: {
      type: 'text_multiline',
      default: DEFAULT_USER_PROMPT_TEMPLATE,
      label: 'User Prompt Template',
      description: 'Template variables: {{attributionSection}}, {{sourceSection}}, {{content}}, {{response}}, {{responseSection}}, {{memory}}.',
      rows: 6,
    },
  },
  description: 'Generates conversational exchanges from raw memories',
  execute,
});
