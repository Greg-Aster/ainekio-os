import {
  getLatestEnvironmentObservation,
  prepareEnvironmentCommand,
  resolveEnvironmentSessionId,
  summarizeEnvironmentBridgeState,
} from '../../environment-interface/store.js';
import type {
  EmbodiedTerminalObjective,
  EmbodiedTurnOrigin,
  PendingToolDispatchItem,
} from '../../environment-interface/tool-loop.js';
import {
  stripAssistantStageDirections,
  type CoarticulatedSpeechBeat,
} from '../../environment-interface/coarticulation.js';
import type {
  EnvironmentAction,
  EnvironmentCapabilities,
  EnvironmentObservation,
} from '../../environment-interface/types.js';
import type { ProviderTimings, ProviderToolCall } from '../../providers/types.js';
import type { NodeExecutionContext } from '../types.js';
import { normalizeSpeechText } from '../../tts/text-normalizer.js';
import { getSpeechOutputSettings } from '../../tts/robot-speech.js';
import { loadGraphForMode } from '../../graph/graph-streaming.js';
import type {
  EmbodiedDispatchStateWithObstructions,
  EmbodiedLoopStateWithObstructions,
} from './embodied-loop-helpers.js';

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeObjectKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_OBJECT_KEYS.has(key);
}

export function copySafeFrameMap<T>(source: Record<string, T> | undefined): Record<string, T> {
  const out: Record<string, T> = Object.create(null);
  if (source && typeof source === 'object') {
    for (const key of Object.keys(source)) {
      if (isSafeObjectKey(key) && Object.hasOwn(source, key)) {
        out[key] = source[key]!;
      }
    }
  }
  return out;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeAutonomousSilence(text: string, origin: EmbodiedTurnOrigin): string {
  const trimmed = text.trim();
  if (origin === 'autonomy' && (!trimmed || /^\[?\s*silent\s*\]?$/i.test(trimmed))) return '';
  return trimmed;
}

export function normalizeSpokenComparison(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

const MAX_SPEAKABLE_THOUGHT_CHARS = 320;

export function formatSpeakableThought(raw: string, maxChars = MAX_SPEAKABLE_THOUGHT_CHARS): string {
  const preCleaned = raw
    .replace(/<\/?think>/gi, ' ')
    .replace(/\{[^{}]*"[^"]+"\s*:[^{}]*\}/g, ' ')
    .replace(/^\s*>\s+/gm, '')
    .replace(/~{1,2}([^~]+)~{1,2}/g, '$1');
  const cleaned = normalizeSpeechText(preCleaned)
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;

  const slice = cleaned.slice(0, maxChars);
  let lastSentenceEnd = -1;
  const sentenceRe = /[.!?](?=\s|$)/g;
  let match: RegExpExecArray | null;
  while ((match = sentenceRe.exec(slice)) !== null) {
    lastSentenceEnd = match.index + 1;
  }
  if (lastSentenceEnd >= Math.min(80, Math.floor(maxChars * 0.4))) {
    return slice.slice(0, lastSentenceEnd).trim();
  }
  const lastSpace = slice.lastIndexOf(' ');
  const cutoff = lastSpace >= Math.floor(maxChars * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${cutoff.replace(/[,;:\-]+$/, '').trim()}...`;
}

export interface EmbodiedInnerDialogueEntry {
  role: 'reasoning' | 'thought';
  content: string;
  meta: {
    dialogueSource: 'environment-mode';
    step: number;
    origin: EmbodiedTurnOrigin;
    source: 'agent';
    type?: 'reasoning' | 'inner_thought';
  };
}

export function buildInnerThoughtOutputs(
  assistantThinking: string,
  innerSpeechParts: string[],
  stepCount: number,
  origin: EmbodiedTurnOrigin,
): {
  innerEntries: EmbodiedInnerDialogueEntry[];
  hasInnerThoughts: boolean;
  innerSpeechText: string;
} {
  const innerEntries: EmbodiedInnerDialogueEntry[] = [];
  const trimmedThinking = assistantThinking.trim();
  if (trimmedThinking) {
    innerEntries.push({
      role: 'reasoning',
      content: trimmedThinking,
      meta: { dialogueSource: 'environment-mode', step: stepCount, origin, source: 'agent', type: 'reasoning' },
    });
  }
  for (const text of innerSpeechParts) {
    const trimmed = text.trim();
    if (!trimmed) continue;
    innerEntries.push({
      role: 'thought',
      content: trimmed,
      meta: { dialogueSource: 'environment-mode', step: stepCount, origin, source: 'agent', type: 'inner_thought' },
    });
  }
  const innerSpeechText = innerSpeechParts.join(' ').trim();
  return {
    innerEntries,
    hasInnerThoughts: innerEntries.length > 0,
    innerSpeechText,
  };
}

export function parseToolArgs(raw: string | Record<string, unknown>): { args: Record<string, unknown>; error?: string } {
  if (isRecord(raw)) return { args: raw };
  if (typeof raw !== 'string' || !raw.trim()) return { args: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) return { args: {}, error: 'Tool arguments must be a JSON object' };
    return { args: parsed };
  } catch (error) {
    return { args: {}, error: `Invalid JSON tool arguments: ${(error as Error).message}` };
  }
}

export interface BodyAvailabilityInfo {
  bridgeEnabled: boolean;
  targetSessionId: string;
  observation: EnvironmentObservation | null;
  capabilities: EnvironmentCapabilities | null;
  bodyOffline: boolean;
}

export function resolveBodyAvailability(
  sessionId: string,
  observation: EnvironmentObservation | null,
): BodyAvailabilityInfo {
  const bridge = summarizeEnvironmentBridgeState();
  const trimmedSessionId = sessionId.trim();
  const validRequested = trimmedSessionId && bridge.sessions.some(s => s.sessionId === trimmedSessionId)
    ? trimmedSessionId
    : '';
  const targetSessionId = validRequested
    || observation?.sessionId
    || resolveEnvironmentSessionId(trimmedSessionId)
    || '';
  const session = bridge.sessions.find(s => s.sessionId === targetSessionId && s.status === 'connected');
  const effectiveObservation = observation ?? session?.latestObservation ?? getLatestEnvironmentObservation(targetSessionId) ?? null;
  const capabilities: EnvironmentCapabilities | null = effectiveObservation?.capabilities ?? null;
  const body = isRecord(effectiveObservation?.state?.body) ? effectiveObservation.state.body : null;
  const bodyOffline = session?.adapter === 'ainekio-gateway' && body?.authenticated === false;
  return {
    bridgeEnabled: bridge.enabled,
    targetSessionId,
    observation: effectiveObservation,
    capabilities,
    bodyOffline,
  };
}

export function checkPhysicalDispatchAvailability(
  bodyInfo: BodyAvailabilityInfo,
  hasGraphExecution: boolean,
  requiredAction?: EnvironmentAction['type'],
): { ok: true } | { ok: false; reason: string; error: string } {
  if (!bodyInfo.bridgeEnabled) {
    return { ok: false, reason: 'environment_bridge_disabled', error: 'Environment Bridge is disabled' };
  }
  if (!bodyInfo.targetSessionId) {
    return { ok: false, reason: 'no_connected_environment_adapter', error: 'No connected Environment Bridge session' };
  }
  if (bodyInfo.bodyOffline) {
    return { ok: false, reason: 'robot_body_offline', error: 'Physical robot body is offline' };
  }
  if (!hasGraphExecution) {
    return { ok: false, reason: 'durable_runtime_required', error: 'Durable graph runtime required' };
  }
  if (
    requiredAction
    && bodyInfo.capabilities
    && Array.isArray(bodyInfo.capabilities.actions)
    && !bodyInfo.capabilities.actions.includes(requiredAction)
  ) {
    return {
      ok: false,
      reason: 'capability_unavailable',
      error: `Body does not advertise ${requiredAction} capability`,
    };
  }
  return { ok: true };
}

export function safePrepareEnvironmentCommand(
  actionPayload: Partial<EnvironmentAction>,
  options: Parameters<typeof prepareEnvironmentCommand>[1],
): { ok: true; prepared: ReturnType<typeof prepareEnvironmentCommand> } | { ok: false; error: string } {
  try {
    return { ok: true, prepared: prepareEnvironmentCommand(actionPayload, options) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

export async function isConversationSpeechDeliveryEnabled(
  username: string | undefined,
  isInnerCompose: boolean,
  contextTtsMuted: boolean,
): Promise<boolean> {
  if (isInnerCompose || contextTtsMuted) return false;
  const cleanUser = typeof username === 'string' ? username.trim() : '';
  if (!cleanUser || cleanUser === 'anonymous' || cleanUser === 'guest') return false;
  try { if (getSpeechOutputSettings(cleanUser).speechDisabled) return false; } catch { return false; }
  try {
    const loaded = await loadGraphForMode('environment', cleanUser);
    if (loaded.graph.nodes.find(node => node.id === 'tts-out')?.data?.properties?.muted === true) return false;
  } catch { /* isolated unit tests without graph files stay enabled */ }
  return true;
}

export interface ToolCallDispatchCommon {
  callId: string;
  toolName: string;
  canonicalKey: string;
  args: Record<string, unknown>;
  duplicateMeta?: PendingToolDispatchItem['duplicateMeta'];
}

export function buildPlainAssistantDispatchResult(params: {
  assistantText: string;
  assistantThinking: string;
  origin: EmbodiedTurnOrigin;
  isInnerCompose: boolean;
  prior: EmbodiedLoopStateWithObstructions | null;
  spokenConversationParts: string[];
  stepCount: number;
  baseState: EmbodiedLoopStateWithObstructions;
  timings: ProviderTimings | null;
  context: NodeExecutionContext;
  sessionId: string;
}): Record<string, unknown> {
  const {
    assistantText, assistantThinking, origin, isInnerCompose, prior,
    spokenConversationParts, stepCount, baseState, timings, context, sessionId,
  } = params;
  const normalized = normalizeAutonomousSilence(stripAssistantStageDirections(assistantText, false), origin);
  const routeToInner = isInnerCompose || origin === 'autonomy';
  const suppressSoloSpeechEcho = prior?.priorStepWasSoloConversationSpeech === true && spokenConversationParts.length > 0;
  let emitSpeechText = '';
  const plainInnerSpeechParts: string[] = [];
  if (normalized && routeToInner) {
    plainInnerSpeechParts.push(normalized);
  } else if (normalized && !suppressSoloSpeechEcho) {
    const normKey = normalizeSpokenComparison(normalized);
    const normJoined = normalizeSpokenComparison(spokenConversationParts.join(' '));
    const alreadySpoken = Boolean(normKey) && (
      normKey === normJoined
      || spokenConversationParts.some(part => normalizeSpokenComparison(part) === normKey)
    );
    if (!alreadySpoken) {
      spokenConversationParts.push(normalized);
      emitSpeechText = normalized;
    }
  }
  const inner = buildInnerThoughtOutputs(assistantThinking, plainInnerSpeechParts, stepCount, origin);
  const joinedSpoken = spokenConversationParts.join(' ').trim();
  const terminal: EmbodiedTerminalObjective = {
    status: 'completed',
    summary: joinedSpoken || normalized || 'Completed without spoken reply.',
    ...((!routeToInner && !suppressSoloSpeechEcho && normalized) ? { speak_final: normalized } : {}),
  };
  const plainUttId = emitSpeechText && context.graphExecution
    ? `${context.graphExecution.executionId}:step:${stepCount}:beat:0`
    : undefined;
  const plainSpeechBeats: CoarticulatedSpeechBeat[] = emitSpeechText && plainUttId && context.graphExecution
    ? [{ text: emitSpeechText, utteranceId: plainUttId, executionId: context.graphExecution.executionId, beatIndex: 0 }]
    : [];
  const carriedUtt = plainUttId ?? prior?.lastConversationUtteranceId;
  const dispatchState: EmbodiedDispatchStateWithObstructions = {
    ...baseState,
    spokenConversationParts: [...spokenConversationParts],
    pendingItems: [],
    terminal,
    timings,
    lastToolCalls: [],
    stepSpeechText: emitSpeechText,
    ...(carriedUtt ? { lastConversationUtteranceId: carriedUtt } : {}),
  };
  return {
    dispatchState,
    hasSpeech: Boolean(emitSpeechText || inner.innerSpeechText),
    hasConversationSpeech: Boolean(emitSpeechText),
    hasInnerThoughts: inner.hasInnerThoughts,
    innerEntries: inner.innerEntries,
    speechText: emitSpeechText,
    speechBeats: plainSpeechBeats,
    innerSpeechText: inner.innerSpeechText,
    sessionId,
  };
}

export function dispatchSpeakAloudTool(params: {
  common: ToolCallDispatchCommon;
  isInnerCompose: boolean;
  plannedSpeechUtteranceId?: string;
  speechParts: string[];
  innerSpeechParts: string[];
  spokenConversationParts: string[];
}): PendingToolDispatchItem {
  const { common, isInnerCompose, plannedSpeechUtteranceId, speechParts, innerSpeechParts, spokenConversationParts } = params;
  const { callId, toolName, canonicalKey, args, duplicateMeta } = common;
  const text = typeof args.text === 'string' ? args.text.trim() : '';
  const mode = isInnerCompose || args.mode === 'inner' ? 'inner' : 'conversation';
  let immediateResult: Record<string, unknown>;
  if (mode === 'inner') {
    if (text) {
      innerSpeechParts.push(text);
      immediateResult = { queued: true, mode: 'inner', text };
    } else {
      immediateResult = { queued: false, mode: 'inner', text: '', reason: 'empty_text' };
    }
  } else if (!text) {
    immediateResult = { queued: false, mode: 'conversation', text: '', reason: 'empty_text' };
  } else {
    const normText = normalizeSpokenComparison(text);
    const normJoined = normalizeSpokenComparison(spokenConversationParts.join(' '));
    const alreadySpoken = Boolean(normText) && (
      normText === normJoined
      || spokenConversationParts.some(part => normalizeSpokenComparison(part) === normText)
    );
    if (alreadySpoken) {
      immediateResult = {
        queued: false,
        deduplicated: true,
        mode: 'conversation',
        text,
        reason: 'already_spoken_in_turn',
      };
    } else {
      speechParts.push(text);
      spokenConversationParts.push(text);
      immediateResult = { queued: true, mode: 'conversation', text };
    }
  }
  return {
    toolCallId: callId,
    toolName,
    canonicalKey,
    args,
    duplicateMeta,
    kind: 'speak_aloud',
    immediateResult,
    ...(plannedSpeechUtteranceId ? { utteranceId: plannedSpeechUtteranceId } : {}),
  };
}

export function dispatchCompleteOrParkObjectiveTool(params: {
  common: ToolCallDispatchCommon;
  assistantText: string;
  toolCalls: readonly ProviderToolCall[];
  origin: EmbodiedTurnOrigin;
  isInnerCompose: boolean;
  prior: EmbodiedLoopStateWithObstructions | null;
  bodyInfo: BodyAvailabilityInfo;
  sessionId: string;
  context: NodeExecutionContext;
  speechParts: string[];
  innerSpeechParts: string[];
  spokenConversationParts: string[];
}): { item: PendingToolDispatchItem; terminal: EmbodiedTerminalObjective } {
  const {
    common, assistantText, toolCalls, origin, isInnerCompose, prior,
    bodyInfo, sessionId, context, speechParts, innerSpeechParts, spokenConversationParts,
  } = params;
  const { callId, toolName, canonicalKey, args, duplicateMeta } = common;
  const rawStatus = typeof args.status === 'string' ? args.status : 'completed';
  const status: EmbodiedTerminalObjective['status'] =
    ['completed', 'parked', 'failed', 'await_user'].includes(rawStatus)
      ? rawStatus as EmbodiedTerminalObjective['status']
      : 'completed';
  const summary = typeof args.summary === 'string' && args.summary.trim()
    ? args.summary.trim()
    : 'Objective updated.';
  const explicitSpeakFinal = typeof args.speak_final === 'string' && args.speak_final.trim()
    ? args.speak_final
    : '';
  const fallbackAssistantReply = !explicitSpeakFinal
    && assistantText.trim()
    && !toolCalls.some(candidate => candidate.function.name === 'speak_aloud')
    ? stripAssistantStageDirections(assistantText, false)
    : '';
  const rawSpeakFinal = (explicitSpeakFinal || fallbackAssistantReply)
    ? normalizeAutonomousSilence(explicitSpeakFinal || fallbackAssistantReply, origin)
    : '';
  const isTerminalOnlyAfterSoloSpeech = prior?.priorStepWasSoloConversationSpeech === true
    && spokenConversationParts.length > 0
    && toolCalls.every(candidate => candidate.function.name === 'complete_or_park_objective');
  const speakFinal = isTerminalOnlyAfterSoloSpeech ? '' : rawSpeakFinal;
  if (speakFinal) {
    if (isInnerCompose) {
      innerSpeechParts.push(speakFinal);
    } else {
      const normFinal = normalizeSpokenComparison(speakFinal);
      const normJoined = normalizeSpokenComparison(spokenConversationParts.join(' '));
      const alreadySpoken = normFinal === normJoined
        || spokenConversationParts.some(part => normalizeSpokenComparison(part) === normFinal);
      if (!alreadySpoken) {
        speechParts.push(speakFinal);
        spokenConversationParts.push(speakFinal);
      }
    }
  }
  const terminal: EmbodiedTerminalObjective = {
    status,
    summary,
    ...(typeof args.evidence_frame_id === 'string' && args.evidence_frame_id.trim()
      ? { evidence_frame_id: args.evidence_frame_id.trim() }
      : {}),
    ...(typeof args.next_hint === 'string' && args.next_hint.trim()
      ? { next_hint: args.next_hint.trim() }
      : {}),
    ...(!isInnerCompose && speakFinal ? { speak_final: speakFinal } : {}),
  };
  const terminalExtraEffects: string[] = [];
  if (
    terminal.evidence_frame_id
    && terminal.evidence_frame_id.startsWith('ainekio-camera-')
    && context.graphExecution
    && bodyInfo.bridgeEnabled
    && sessionId
    && !bodyInfo.bodyOffline
    && !context.graphExecution.frame?.(terminal.evidence_frame_id)
  ) {
    const retainEff = context.graphExecution.dispatch({
      kind: 'coordinator_work',
      payload: {
        type: 'generic',
        handler: 'environment.visual-read',
        resource: `environment-visual-read:${sessionId}`,
        source: 'environment',
        username: context.username,
        maxAttempts: 1,
        input: { sessionId, frameId: terminal.evidence_frame_id },
      },
    });
    terminalExtraEffects.push(retainEff.effectId);
  }
  const item: PendingToolDispatchItem = {
    toolCallId: callId,
    toolName,
    canonicalKey,
    args,
    duplicateMeta,
    kind: 'terminal',
    ...(terminalExtraEffects.length ? { extraEffectIds: terminalExtraEffects } : {}),
    immediateResult: {
      status,
      summary,
      ...(terminal.evidence_frame_id ? { evidence_frame_id: terminal.evidence_frame_id } : {}),
      ...(terminal.next_hint ? { next_hint: terminal.next_hint } : {}),
    },
  };
  return { item, terminal };
}
