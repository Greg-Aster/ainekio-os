import {
  conversationMessages,
  filterOperationalInnerHistoryEntries,
  isRecord,
  relevantMemoryItems,
  resolveProfileUsername,
  stripInnerThoughtPrefix,
} from './context-builder-helpers.js';
import {
  buildCompactToolLoopCompanionContext,
  resolveToolLoopHumanChannel,
  resolveToolLoopHumanSpeaker,
  resolveToolLoopPersonaName,
} from './context-tool-loop-companion.js';
import type { NodeExecutionContext } from '../types.js';
import {
  resolveBigBrotherDelegationModel,
  resolveModel,
  resolveModelForCognitiveMode,
  type ModelRole,
} from '../../models/model-resolver.js';
import { resolveMemoryWork } from '../memory/memory-router.node.js';
import { loadPersonaWithFacet } from '../../auth/identity.js';
import { PersonaFormatterNode } from '../cognitive/persona-formatter.node.js';
import { isPersonaPromptInjectionEnabled } from '../../persona/persona-lora-lifecycle.js';
import { storageClient } from '../../storage/storage-client.js';
import {
  isOperationalStatusInnerEntry,
  matchesEmbodiedBodyProvenance,
  resolveEmbodiedBodyMetadata,
  type EmbodiedBodyProvenance,
} from '../../subconscious-governor/foreground-mind.js';
import type { EnvironmentObservation, EnvironmentVisualFrame } from '../../environment-interface/index.js';
import { projectEnvironmentHistory } from '../../environment-interface/task-selection.js';
import {
  buildEmbodiedNativeTools,
  buildToolLoopDialoguePrefixMessages,
  buildToolLoopInitialUserMessage,
  buildToolLoopSystemPrompt,
  compactInnerDialogueProjection,
  readFactualQuietHours,
  type EmbodiedTurnOrigin,
} from '../../environment-interface/tool-loop.js';
import { projectVlmJpegDataUrl } from '../../environment-interface/vlm-image.js';
import type { ProviderMessage, ProviderMessageContent } from '../../providers/types.js';
import { resolveInitialToolLoopEnableThinking } from './embodied-loop-helpers.js';

const INLINE_IMAGE_DATA_URL_RE = /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+=*$/;

function extractInlineObservationImage(
  observation: EnvironmentObservation | null,
): { frame: EnvironmentVisualFrame; dataUrl: string } | null {
  if (!observation) return null;
  const candidates: EnvironmentVisualFrame[] = [];
  if (isRecord(observation.visual)) {
    candidates.push(observation.visual as unknown as EnvironmentVisualFrame);
  }
  if (Array.isArray(observation.visuals) && observation.visuals.length > 0 && isRecord(observation.visuals[0])) {
    candidates.push(observation.visuals[0] as unknown as EnvironmentVisualFrame);
  }
  for (const frame of candidates) {
    const raw = typeof frame.dataUrl === 'string' ? frame.dataUrl.trim() : '';
    if (raw && INLINE_IMAGE_DATA_URL_RE.test(raw)) {
      return { frame, dataUrl: raw };
    }
  }
  return null;
}

function filterHistoryByEmbodiedBodyScope(
  value: unknown,
  currentBody: EmbodiedBodyProvenance | null,
): unknown {
  if (!currentBody) return value;
  if (Array.isArray(value)) {
    return value.filter((entry: unknown) => {
      if (!isRecord(entry) || !isRecord(entry.meta) || !isRecord(entry.meta.body)) return true;
      return matchesEmbodiedBodyProvenance(entry.meta.body, currentBody);
    });
  }
  if (isRecord(value) && Array.isArray(value.messages)) {
    return {
      ...value,
      messages: filterHistoryByEmbodiedBodyScope(value.messages, currentBody),
    };
  }
  return value;
}

export async function executeToolLoopContextInit(
  inputs: Record<string, any>,
  context: NodeExecutionContext,
  properties?: Record<string, any>,
): Promise<Record<string, any>> {
  const rawInstruction = (typeof inputs.instruction === 'string' && inputs.instruction.trim())
    || (typeof inputs.userInstruction === 'string' && inputs.userInstruction.trim())
    || (isRecord(inputs.plannerDecision) && typeof inputs.plannerDecision.instruction === 'string'
      ? inputs.plannerDecision.instruction.trim()
      : '')
    || (typeof context.userMessage === 'string' ? context.userMessage.trim() : '');
  const observation = isRecord(inputs.observation)
    ? inputs.observation as unknown as EnvironmentObservation
    : null;
  const isUnattributedEmptyTurn = inputs.origin === 'none'
    || inputs.origin === ''
    || (inputs.isHuman === false && inputs.origin !== 'autonomy' && inputs.origin !== 'body_event' && !rawInstruction)
    || (inputs.origin !== 'autonomy'
      && inputs.origin !== 'body_event'
      && !rawInstruction
      && !isRecord(inputs.event)
      && !isRecord(observation?.state?.bodyEvent));
  if (isUnattributedEmptyTurn) {
    return {
      tools: [],
      loopMessages: null,
      messages: null,
      supportsImages: false,
      modelRole: 'autonomy',
      enableThinking: false,
      frames: [],
      message: '',
      currentInstruction: '',
      instructionSource: 'autonomy',
      availableActions: observation?.capabilities.actions ?? [],
      context: {
        kind: 'environment_tool_loop',
        origin: 'none',
        skipped: true,
        reason: 'empty_non_human_turn',
      },
    };
  }
  const origin: EmbodiedTurnOrigin = (inputs.isHuman === true || context.composeTarget === 'inner')
    ? 'human'
    : inputs.origin === 'autonomy'
      ? 'autonomy'
      : inputs.origin === 'body_event'
        ? 'body_event'
        : 'human';
  const recalled = inputs.memoryWork
    ? await resolveMemoryWork(inputs.memoryWork, context)
    : undefined;
  const memoryItems = relevantMemoryItems(recalled?.memories ?? inputs.memories);
  const activeBodyMeta = resolveEmbodiedBodyMetadata(
    observation,
    typeof context.sessionId === 'string' ? context.sessionId : null,
  );
  const filteredConversationHistory = filterHistoryByEmbodiedBodyScope(
    filterOperationalInnerHistoryEntries(inputs.conversationHistory),
    activeBodyMeta,
  );
  const suppliedHistory = projectEnvironmentHistory(filteredConversationHistory);
  const recentDialogue = conversationMessages(suppliedHistory.conversation, true, rawInstruction);
  const recentInnerDialogue = suppliedHistory.innerDialogue
    .filter(entry => {
      const rawContent = typeof entry.content === 'string' ? entry.content : '';
      const meta = typeof entry.source === 'string' && entry.source ? { dialogueSource: entry.source } : null;
      return !isOperationalStatusInnerEntry(meta, stripInnerThoughtPrefix(rawContent));
    })
    .map(entry => ({
      ...(typeof entry.type === 'string' && entry.type ? { type: entry.type } : {}),
      content: typeof entry.content === 'string' ? compactInnerDialogueProjection(entry.content) : '',
      ...(typeof entry.source === 'string' && entry.source ? { source: entry.source } : {}),
      ...(typeof entry.timestamp === 'string' && entry.timestamp ? { timestamp: entry.timestamp } : {}),
    }))
    .filter(entry => entry.content.length > 0);
  const personaText = typeof inputs.personaText === 'string' ? inputs.personaText.trim() : '';
  const quietHours = readFactualQuietHours();

  let modelRole: ModelRole = origin === 'autonomy' ? 'autonomy' : 'persona';
  const owner = resolveProfileUsername(context);
  const profileHasModelsRegistry = Boolean(
    owner
    && owner !== 'anonymous'
    && storageClient.exists({
      username: owner,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'models.json',
    }),
  );
  const promptInjectionEnabled = !profileHasModelsRegistry || isPersonaPromptInjectionEnabled(
    owner,
    typeof context.cognitiveMode === 'string' ? context.cognitiveMode : undefined,
  );
  let effectivePersonaText = '';
  if (promptInjectionEnabled) {
    if (personaText) {
      effectivePersonaText = personaText;
    } else if (profileHasModelsRegistry && owner) {
      try {
        const hasCoreFile = storageClient.exists({
          username: owner,
          category: 'config',
          subcategory: 'persona',
          relativePath: 'core.json',
        });
        if (hasCoreFile) {
          const loadedPersona = loadPersonaWithFacet(owner);
          if (loadedPersona !== null) {
            const formattedResult = await PersonaFormatterNode.execute(
              { persona: loadedPersona },
              context,
              {
                includeIdentity: true,
                includeBackground: true,
                includePersonality: true,
                includeValues: true,
                includeGoals: true,
              },
            );
            if (typeof formattedResult.formatted === 'string') {
              effectivePersonaText = formattedResult.formatted.trim();
            }
          }
        }
      } catch (error) {
        if (error instanceof Error && /locked|unavailable|fallback/i.test(error.message)) {
          throw error;
        }
        // Missing or uninitialized persona facet config in partial profiles: leave empty.
      }
    }
  }
  let loopPromptDistilled = (context as Record<string, unknown>).promptDistilledToolLoop === true;
  let supportsImages = false;
  if (owner || context.cognitiveMode) {
    const resolveForRole = (role: ModelRole) => (
      context.cognitiveMode
        ? resolveModelForCognitiveMode(context.cognitiveMode, role, owner)
        : resolveModel(role, undefined, owner)
    );
    try {
      const resolved = resolveForRole(modelRole);
      if (resolved.metadata?.promptDistilled === true || resolved.options?.promptDistilled === true) {
        loopPromptDistilled = true;
      }
      supportsImages = Array.isArray(resolved.capabilities) && resolved.capabilities.includes('image');
    } catch {
      if (modelRole === 'persona') {
        try {
          const fallback = resolveForRole('planner');
          modelRole = 'planner';
          if (fallback.metadata?.promptDistilled === true || fallback.options?.promptDistilled === true) {
            loopPromptDistilled = true;
          }
          supportsImages = Array.isArray(fallback.capabilities) && fallback.capabilities.includes('image');
        } catch {
          // Leave defaults when no profile registry is present (e.g., isolated unit test).
        }
      }
    }
  }

  const allowBigBrother = loopPromptDistilled
    ? true
    : (!owner ? true : Boolean(resolveBigBrotherDelegationModel(owner, context.cognitiveMode ?? 'environment')));
  const tools = buildEmbodiedNativeTools(
    observation?.capabilities ?? null,
    loopPromptDistilled ? undefined : { allowBigBrother },
  );
  const systemContent = buildToolLoopSystemPrompt({
    promptDistilled: loopPromptDistilled,
    personaSummary: (!loopPromptDistilled && personaText && promptInjectionEnabled) ? personaText : undefined,
    customSystemPrompt: typeof properties?.systemPrompt === 'string' ? properties.systemPrompt : undefined,
  });

  const currentTask = context.graphExecution?.task?.();
  const activeObjective = currentTask && !currentTask.decision.objectiveComplete
    ? {
        objectiveId: currentTask.objectiveId,
        objective: currentTask.objective,
        ...(currentTask.decision.nextInstruction ? { nextHint: currentTask.decision.nextInstruction } : {}),
        ...(currentTask.decision.completionEvidence ? { evidenceFrameId: currentTask.decision.completionEvidence } : {}),
      }
    : null;

  const autonomyTasks = Array.isArray(inputs.autonomyTasks) ? inputs.autonomyTasks : [];
  const activeDesires = Array.isArray(inputs.activeDesires) ? inputs.activeDesires : [];
  const activationState = isRecord(inputs.activationState) ? inputs.activationState : null;
  const autonomyContext = origin === 'autonomy'
    ? {
        ...(activationState?.mode ? { mode: activationState.mode } : {}),
        ...(activationState?.inactivity ? { inactivity: activationState.inactivity } : {}),
        ...(autonomyTasks.length
          ? {
              available_agents: autonomyTasks.map((t: any) => ({
                id: t.id,
                name: t.name,
                description: t.description,
              })),
            }
          : {}),
        ...(activeDesires.length
          ? {
              active_desires: activeDesires.map((d: any) => ({
                id: d.id,
                title: d.title,
                status: d.status,
                ...(d.description ? { description: String(d.description) } : {}),
              })),
            }
          : {}),
      }
    : null;

  const turnTimestamp = typeof context.currentTime === 'string' ? context.currentTime : new Date().toISOString();
  const companionContext = buildCompactToolLoopCompanionContext({
    owner,
    personaInput: inputs.persona,
    robotOperatorContext: (context as Record<string, unknown>).robotOperatorContext,
    observation,
    conversationHistory: filteredConversationHistory,
    sessionId: typeof context.sessionId === 'string' ? context.sessionId : null,
    referenceTime: turnTimestamp,
  });

  const personaName = resolveToolLoopPersonaName({
    owner,
    personaInput: inputs.persona,
    companionContext,
  });
  const resolvedSpeaker = origin === 'human'
    ? resolveToolLoopHumanSpeaker({ owner, personaName, companionContext, observation })
    : origin;
  const resolvedChannel = origin === 'human'
    ? resolveToolLoopHumanChannel(observation)
    : undefined;

  const resolvedBodyEvent = isRecord(inputs.event)
    ? inputs.event
    : (origin === 'body_event' && isRecord(observation?.state?.bodyEvent) ? observation.state.bodyEvent : null);
  const enableThinking = resolveInitialToolLoopEnableThinking({
    origin,
    bodyEvent: resolvedBodyEvent,
    activeObjective,
    robotOperatorContext: (context as Record<string, unknown>).robotOperatorContext,
    companionContext,
  });
  const reasoningEffort = enableThinking ? 'low' : undefined;

  const userContent = buildToolLoopInitialUserMessage({
    origin,
    speaker: resolvedSpeaker,
    ...(resolvedChannel ? { channel: resolvedChannel } : {}),
    request: rawInstruction,
    observation,
    batteryVoltage: typeof inputs.batteryVoltage === 'number' ? inputs.batteryVoltage : null,
    bodyState: typeof inputs.bodyState === 'string' ? inputs.bodyState : undefined,
    bodyEvent: resolvedBodyEvent,
    autonomyContext,
    activeObjective,
    recentDialogue,
    recentInnerDialogue,
    recalledMemories: memoryItems,
    personaPrompt: effectivePersonaText || undefined,
    companionContext,
    quietHours,
    timestamp: turnTimestamp,
  });

  const inlineBodyEventVisual = origin === 'body_event' && supportsImages
    ? extractInlineObservationImage(observation)
    : null;
  let initialUserContent: ProviderMessageContent = userContent;
  if (inlineBodyEventVisual) {
    context.graphExecution?.recordFrames?.([inlineBodyEventVisual.frame]);
    const projectedDataUrl = await projectVlmJpegDataUrl(inlineBodyEventVisual.dataUrl);
    initialUserContent = [
      { type: 'image_url', image_url: { url: projectedDataUrl } },
      { type: 'text', text: userContent },
    ];
  }

  const dialoguePrefix = buildToolLoopDialoguePrefixMessages(recentDialogue);
  const loopMessages: ProviderMessage[] = [
    { role: 'system', content: systemContent },
    ...dialoguePrefix,
    { role: 'user', content: initialUserContent },
  ];

  return {
    tools,
    loopMessages,
    messages: loopMessages,
    supportsImages,
    modelRole,
    enableThinking,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    frames: inlineBodyEventVisual ? [inlineBodyEventVisual.frame] : [],
    message: userContent,
    currentInstruction: rawInstruction,
    instructionSource: origin === 'human' ? 'user' : 'autonomy',
    availableActions: observation?.capabilities.actions ?? [],
    context: {
      kind: 'environment_tool_loop',
      origin,
      enableThinking,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      quietHours,
      supportsImages,
      modelRole,
      memoryCount: memoryItems.length,
      recentDialogueCount: dialoguePrefix.length,
      recentInnerDialogueCount: recentInnerDialogue.length,
    },
  };
}
