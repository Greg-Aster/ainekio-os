import { extractCompactTurnSignals } from '../active-operator/salience-novelty.js';
import {
  ENVIRONMENT_TRANSITION_WINDOW_MS,
  isOperationalStatusInnerEntry,
} from './foreground-mind.js';
import { getSemanticEmbeddingSync } from './semantic-cache.js';
import {
  MAX_STREAM_MEMORY_TOKENS,
  STREAM_MEMORY_SCALAR_DIM,
  type ForegroundMindState,
  type StreamMemorySourceKind,
  type StreamMemoryToken,
} from './types.js';
import {
  DAYDREAM_RESIDUE_MS,
  OVERNIGHT_DREAM_RESIDUE_MS,
  STREAM_WORKING_MEMORY_MAX_AGE_MS,
  asObj,
  clamp,
  clamp01,
  compactText,
  isAutoAssistantMsg,
  parseTsMs,
} from './token-bus-cache.js';
import { loadBuffersCached } from './token-bus-loaders.js';

const POSITIVE_VALENCE_RE = /\b(?:happy|glad|love|great|thanks|thank\s+you|awesome|wonderful|warm|calm|excited|nice|good|fun|curious|peaceful)\b/gi;
const NEGATIVE_VALENCE_RE = /\b(?:ugh+|sad|angry|broken|stressed|overwhelmed|tired|annoying|frustrated|frustrating|worried|anxious|bad|wrong|stuck)\b/gi;
const WISH_SEED_RE = /\b(?:i\s+(?:wonder|want\s+to|wish|should|could\s+try|am\s+curious|feel\s+drawn\s+to|hope\s+to)|maybe\s+i\s+(?:can|could|should))\b/i;
const QUESTION_START_RE = /^\s*(?:who|what|where|when|why|how|can|could|would|should|is|are|do|does|did)\b/i;
export const EMBODIED_TEXT_HINT_RE = /\b(?:walk|move|go\s+to|look|find|search|inspect|clean|wash|dishes|sink|keys|desk|room|kitchen|bring|fetch|approach|turn|explore|follow)\b/i;

function estimateTextValence(text: string): number {
  const pos = text.match(POSITIVE_VALENCE_RE)?.length ?? 0;
  const neg = text.match(NEGATIVE_VALENCE_RE)?.length ?? 0;
  if (pos === 0 && neg === 0) return 0;
  return clamp((pos - neg) * 0.35, -1, 1);
}

interface RawStreamItem {
  id: string;
  sourceKind: StreamMemorySourceKind;
  speaker: string;
  text: string;
  timestampMs: number;
  importance?: number;
  hasDesireSeed?: boolean;
  unansweredAutonomousBid?: boolean;
}

export function assembleStreamMemoryTokens(params: {
  username: string;
  personaName: string;
  foregroundMind: ForegroundMindState;
  conversationMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
  innerMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
  openUserRequest: boolean;
  nowMs: number;
  triggerEmbeddingWarm: boolean;
}): StreamMemoryToken[] {
  const candidates: RawStreamItem[] = [];
  const seenTextsByKind = new Set<string>();
  const operationalStatusSummaries = new Set<string>();

  const isWithinWindow = (tsMs: number, maxAgeMs: number): boolean => {
    const ageMs = params.nowMs - tsMs;
    return ageMs >= -60_000 && ageMs <= maxAgeMs;
  };

  const recordCandidate = (item: RawStreamItem) => {
    const cleanText = compactText(item.text, 320);
    if (!cleanText) return;
    const dedupKey = `${item.sourceKind}:${cleanText.toLowerCase()}`;
    if (seenTextsByKind.has(dedupKey)) return;
    seenTextsByKind.add(dedupKey);
    candidates.push({ ...item, text: cleanText });
  };

  // 1. Conversation buffer entries within active working-memory recency (human_turn, assistant_turn, agent_output)
  for (let idx = 0; idx < params.conversationMessages.length; idx += 1) {
    const msg = params.conversationMessages[idx]!;
    if (!msg || typeof msg.content !== 'string' || !msg.content.trim()) continue;
    const tsMs = parseTsMs(msg.timestamp) ?? params.nowMs;
    if (!isWithinWindow(tsMs, STREAM_WORKING_MEMORY_MAX_AGE_MS)) continue;
    const role = (msg.role || '').toLowerCase();
    if (role === 'user') {
      const speaker = typeof msg.meta?.speaker === 'string' && msg.meta.speaker.trim()
        ? msg.meta.speaker.trim()
        : (params.username || 'user');
      recordCandidate({
        id: typeof msg.meta?.idempotencyKey === 'string' ? msg.meta.idempotencyKey : `conv-user-${idx}-${tsMs}`,
        sourceKind: 'human_turn',
        speaker,
        text: msg.content,
        timestampMs: tsMs,
        importance: 0.85,
      });
    } else if (role === 'assistant') {
      const isAuto = isAutoAssistantMsg(msg);
      recordCandidate({
        id: typeof msg.meta?.idempotencyKey === 'string' ? msg.meta.idempotencyKey : `conv-asst-${idx}-${tsMs}`,
        sourceKind: 'assistant_turn',
        speaker: params.personaName,
        text: msg.content,
        timestampMs: tsMs,
        importance: 0.7,
        unansweredAutonomousBid: isAuto,
      });
    } else if (role === 'robot' || role === 'system') {
      recordCandidate({
        id: `conv-sys-${idx}-${tsMs}`,
        sourceKind: 'agent_output',
        speaker: role,
        text: msg.content,
        timestampMs: tsMs,
        importance: 0.55,
      });
    }
  }

  // 2. Cognitive inner dialogue buffer entries (excluding operational controller/Agency status bookkeeping)
  for (let idx = 0; idx < params.innerMessages.length; idx += 1) {
    const msg = params.innerMessages[idx]!;
    if (!msg || typeof msg.content !== 'string' || !msg.content.trim()) continue;
    const role = (msg.role || '').toLowerCase();
    if (!role || role === 'reasoning') continue;
    if (isOperationalStatusInnerEntry(msg.meta)) {
      const cleanOp = compactText(msg.content, 320).toLowerCase();
      if (cleanOp) operationalStatusSummaries.add(cleanOp);
      continue;
    }
    const tsMs = parseTsMs(msg.timestamp) ?? params.nowMs;
    const metaType = typeof msg.meta?.type === 'string' ? msg.meta.type.toLowerCase() : '';
    const dialogueSource = typeof msg.meta?.dialogueSource === 'string' ? msg.meta.dialogueSource.toLowerCase() : '';

    let sourceKind: StreamMemorySourceKind = 'agent_output';
    let maxAgeMs = STREAM_WORKING_MEMORY_MAX_AGE_MS;
    if (role === 'dream' || metaType === 'dream' || dialogueSource === 'dreamer') {
      sourceKind = 'overnight_dream';
      maxAgeMs = OVERNIGHT_DREAM_RESIDUE_MS;
    } else if (role === 'daydream' || metaType === 'daydream' || dialogueSource === 'daydreamer') {
      sourceKind = 'daydream';
      maxAgeMs = DAYDREAM_RESIDUE_MS;
    } else if (role === 'reflection' || metaType === 'reflection' || dialogueSource === 'reflector') {
      sourceKind = 'reflection';
    } else if (role === 'thought' || metaType === 'thought' || dialogueSource === 'train-of-thought') {
      sourceKind = 'thought';
    }
    if (!isWithinWindow(tsMs, maxAgeMs)) continue;

    const isUserThought = role === 'thought' && (msg.meta?.source === 'user' || metaType === 'user_thought');
    recordCandidate({
      id: typeof msg.meta?.idempotencyKey === 'string' ? msg.meta.idempotencyKey : `inner-${sourceKind}-${idx}-${tsMs}`,
      sourceKind,
      speaker: isUserThought ? 'user' : params.personaName,
      text: msg.content,
      timestampMs: tsMs,
      hasDesireSeed: typeof msg.meta?.desireSeed === 'string' && Boolean(msg.meta.desireSeed.trim()),
    });
  }

  // 3. Ensure `ForegroundMindState` dream / daydream / reflection continuity survives buffer rollover within residue windows
  if (params.foregroundMind.recentOvernightDream?.summary) {
    const dreamTs = parseTsMs(params.foregroundMind.recentOvernightDream.recordedAt) ?? params.nowMs;
    if (isWithinWindow(dreamTs, OVERNIGHT_DREAM_RESIDUE_MS)) {
      recordCandidate({
        id: `fg-overnight-dream-${dreamTs}`,
        sourceKind: 'overnight_dream',
        speaker: params.personaName,
        text: params.foregroundMind.recentOvernightDream.summary,
        timestampMs: dreamTs,
        importance: 0.75,
      });
    }
  }
  if (params.foregroundMind.recentDaydream?.summary) {
    const ddTs = parseTsMs(params.foregroundMind.recentDaydream.recordedAt) ?? params.nowMs;
    if (isWithinWindow(ddTs, DAYDREAM_RESIDUE_MS)) {
      recordCandidate({
        id: `fg-daydream-${ddTs}`,
        sourceKind: 'daydream',
        speaker: params.personaName,
        text: params.foregroundMind.recentDaydream.desireSeed
          ? `${params.foregroundMind.recentDaydream.summary} (seed: ${params.foregroundMind.recentDaydream.desireSeed})`
          : params.foregroundMind.recentDaydream.summary,
        timestampMs: ddTs,
        importance: 0.72,
        hasDesireSeed: Boolean(params.foregroundMind.recentDaydream.desireSeed),
      });
    }
  }
  if (params.foregroundMind.recentReflection?.summary) {
    const refTs = parseTsMs(params.foregroundMind.recentReflection.recordedAt) ?? params.nowMs;
    const cleanRef = compactText(params.foregroundMind.recentReflection.summary, 320).toLowerCase();
    if (
      isWithinWindow(refTs, STREAM_WORKING_MEMORY_MAX_AGE_MS)
      && !operationalStatusSummaries.has(cleanRef)
    ) {
      recordCandidate({
        id: `fg-reflection-${refTs}`,
        sourceKind: 'reflection',
        speaker: params.personaName,
        text: params.foregroundMind.recentReflection.summary,
        timestampMs: refTs,
        importance: 0.68,
      });
    }
  }

  // Sort chronological candidates and retain newest slots while preserving dream/daydream anchors
  candidates.sort((a, b) => a.timestampMs - b.timestampMs);

  const fgSummaryParts: string[] = [];
  const envCtx = params.foregroundMind.environmentContext;
  if (envCtx?.transitionedAt) {
    const transMs = parseTsMs(envCtx.transitionedAt);
    if (transMs !== null && Math.abs(params.nowMs - transMs) <= ENVIRONMENT_TRANSITION_WINDOW_MS) {
      const targetBody = envCtx.robotId || envCtx.environmentId || envCtx.sessionId || 'new environment';
      const prevBody = envCtx.previousRobotId || envCtx.previousEnvironmentId || 'previous environment';
      fgSummaryParts.push(
        `entered ${envCtx.isSimulated ? 'simulated' : 'physical'} environment (${targetBody}) from ${prevBody}`,
      );
    }
  }
  if (params.foregroundMind.activeInnerThread) {
    const cleanThread = compactText(params.foregroundMind.activeInnerThread, 320).toLowerCase();
    if (!operationalStatusSummaries.has(cleanThread)) {
      fgSummaryParts.push(params.foregroundMind.activeInnerThread);
    }
  }
  if (params.foregroundMind.parkedObjectiveSummary) {
    fgSummaryParts.push(`parked: ${params.foregroundMind.parkedObjectiveSummary.objective}`);
  }
  if (Array.isArray(params.foregroundMind.recentShortTermOutcomes) && params.foregroundMind.recentShortTermOutcomes.length > 0) {
    const latestOutcome = params.foregroundMind.recentShortTermOutcomes[0]!;
    const completedMs = parseTsMs(latestOutcome.completedAt);
    if (completedMs !== null && Math.abs(params.nowMs - completedMs) <= 600_000) {
      fgSummaryParts.push(`recent goal (${latestOutcome.status}): ${latestOutcome.objective}`);
    }
  }
  const fgText = compactText(
    fgSummaryParts.join(' | ') || `facet:${params.foregroundMind.activeFacet}`,
    320,
  );
  const fgTsMs = parseTsMs(params.foregroundMind.updatedAt) ?? params.nowMs;

  const maxHistorySlots = MAX_STREAM_MEMORY_TOKENS - 1;
  let selectedHistory = candidates.slice(-maxHistorySlots);

  // Guarantee newest overnight_dream and daydream are not evicted by rapid chat turns
  for (const anchorKind of ['overnight_dream', 'daydream'] as const) {
    if (!selectedHistory.some(item => item.sourceKind === anchorKind)) {
      const latestAnchor = [...candidates].reverse().find(item => item.sourceKind === anchorKind);
      if (latestAnchor && selectedHistory.length >= maxHistorySlots && selectedHistory.length > 0) {
        selectedHistory = [latestAnchor, ...selectedHistory.slice(1)];
        selectedHistory.sort((a, b) => a.timestampMs - b.timestampMs);
      }
    }
  }

  const finalItems: RawStreamItem[] = [
    ...selectedHistory,
    {
      id: 'foreground-mind-state',
      sourceKind: 'foreground_mind',
      speaker: params.personaName,
      text: fgText,
      timestampMs: fgTsMs,
      importance: 0.85,
      hasDesireSeed: Boolean(params.foregroundMind.recentDaydream?.desireSeed),
    },
  ];

  // Identify latest human turn index & timestamp for `unanswered_flag`
  let latestHumanItemId: string | null = null;
  let latestHumanItemTs = -Infinity;
  for (let i = finalItems.length - 1; i >= 0; i -= 1) {
    if (finalItems[i]!.sourceKind === 'human_turn') {
      latestHumanItemId = finalItems[i]!.id;
      latestHumanItemTs = finalItems[i]!.timestampMs;
      break;
    }
  }

  return finalItems.slice(0, MAX_STREAM_MEMORY_TOKENS).map(item => {
    const ageSeconds = Math.max(0, (params.nowMs - item.timestampMs) / 1000);
    const scalars = new Float32Array(STREAM_MEMORY_SCALAR_DIM);

    scalars[0] = item.sourceKind === 'human_turn' ? 1 : 0;
    scalars[1] = item.sourceKind === 'assistant_turn' ? 1 : 0;
    scalars[2] = item.sourceKind === 'reflection' ? 1 : 0;
    scalars[3] = item.sourceKind === 'thought' ? 1 : 0;
    scalars[4] = item.sourceKind === 'daydream' ? 1 : 0;
    scalars[5] = item.sourceKind === 'overnight_dream' ? 1 : 0;
    scalars[6] = item.sourceKind === 'agent_output' ? 1 : 0;
    scalars[7] = item.sourceKind === 'foreground_mind' ? 1 : 0;

    scalars[8] = clamp01(Math.log1p(ageSeconds) / Math.log1p(86400));

    const isQuestion = item.text.includes('?') || QUESTION_START_RE.test(item.text);
    scalars[9] = isQuestion ? 1 : 0;

    const turnSignals = item.sourceKind === 'human_turn'
      ? extractCompactTurnSignals(item.text, 'user')
      : null;

    scalars[10] = turnSignals && turnSignals.requestConfidence >= 0.5 ? 1 : 0;

    const isWishOrSeed = Boolean(
      item.hasDesireSeed
      || (turnSignals && turnSignals.speakerWishConfidence >= 0.5)
      || (item.sourceKind !== 'human_turn' && WISH_SEED_RE.test(item.text)),
    );
    scalars[11] = isWishOrSeed ? 1 : 0;

    const textValence = estimateTextValence(item.text);
    scalars[12] = item.sourceKind === 'foreground_mind'
      ? clamp(params.foregroundMind.affect.valence * 0.6 + textValence * 0.4, -1, 1)
      : textValence;

    scalars[13] = clamp01(
      item.importance
      ?? (item.sourceKind === 'overnight_dream' || item.sourceKind === 'daydream' ? 0.72 : 0.65),
    );

    scalars[14] = (params.openUserRequest && item.id === latestHumanItemId)
      || (item.sourceKind === 'assistant_turn' && item.unansweredAutonomousBid === true && item.timestampMs > latestHumanItemTs)
      ? 1
      : 0;

    let vividness = 0;
    if (item.sourceKind === 'overnight_dream') {
      vividness = clamp01(0.95 * Math.exp(-ageSeconds / 57_600));
    } else if (item.sourceKind === 'daydream') {
      vividness = clamp01(0.85 * Math.exp(-ageSeconds / 14_400));
    } else if (
      item.sourceKind === 'foreground_mind'
      && (params.foregroundMind.recentOvernightDream || params.foregroundMind.recentDaydream)
    ) {
      vividness = 0.5;
    }
    scalars[15] = vividness;

    const semanticEmbedding = getSemanticEmbeddingSync(item.text, {
      username: params.username,
      triggerWarm: params.triggerEmbeddingWarm,
    });

    return {
      id: item.id,
      sourceKind: item.sourceKind,
      speaker: item.speaker,
      text: item.text,
      timestamp: new Date(item.timestampMs).toISOString(),
      ageSeconds,
      semanticEmbedding,
      scalars,
    };
  });
}

