import { detectPersonalizationHygieneRejection } from '../curator/contracts.js';
import { parseThinkingBlocks } from '../output/thinking-stripper.node.js';

const INLINE_TELEMETRY_RE =
  /\s*\((?:[^)]*\b(?:id|status|conf|EVC|drive|sessionId|escalationAction)=[^)]*)\)/gi;
const SUBCONSCIOUS_PREFIX_RE =
  /^SubconsciousCore\s+[a-z0-9_]+(?:\s*\([^)]*\))?\s*:?\s*/i;
const LEGACY_IMPERATIVE_PREFIX_RE =
  /^(?:Decide whether\b|Explore one genuine\b|Drift through\b|Choose a meaningful\b|Examine the\b|Reflect on\b|Ask yourself\b)/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(SUBCONSCIOUS_PREFIX_RE, '')
    .replace(INLINE_TELEMETRY_RE, '')
    .replace(/\b(?:EVC|conf|escalationAction|sessionId)\s*=\s*[^\s,;)]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;!?])/g, '$1')
    .trim();
}

/**
 * Format sampled or retrieved memories as concise, human-readable attributed
 * experience lines without raw `JSON.stringify` blobs or `evt-idempotent-*` IDs.
 */
export function innerCuriosityMemoryContext(value: unknown, label: string): string {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((item, index) => {
    if (!isPlainRecord(item)) {
      throw new Error(`${label} item ${index + 1} must be an object`);
    }
    const rawContent = typeof item.content === 'string' ? item.content : item.text;
    if (typeof rawContent !== 'string' || !rawContent.trim()) {
      throw new Error(`${label} item ${index + 1} must not be empty`);
    }
    const meta = isPlainRecord(item.metadata) ? item.metadata : null;
    const timestamp = typeof item.timestamp === 'string' && item.timestamp.trim()
      ? item.timestamp.trim()
      : '';
    const type = typeof item.memoryType === 'string' && item.memoryType.trim()
      ? item.memoryType.trim()
      : typeof item.type === 'string' && item.type.trim()
        ? item.type.trim()
        : '';
    const role = typeof item.role === 'string' && item.role.trim()
      ? item.role.trim()
      : typeof meta?.role === 'string' && meta.role.trim()
        ? meta.role.trim()
        : '';
    const source = typeof item.source === 'string' && item.source.trim()
      ? item.source.trim()
      : typeof meta?.dialogueSource === 'string' && meta.dialogueSource.trim()
        ? meta.dialogueSource.trim()
        : typeof meta?.source === 'string' && meta.source.trim()
          ? meta.source.trim()
          : '';
    const mode = typeof item.cognitiveMode === 'string' && item.cognitiveMode.trim()
      ? item.cognitiveMode.trim()
      : typeof meta?.cognitiveMode === 'string' && meta.cognitiveMode.trim()
        ? meta.cognitiveMode.trim()
        : '';
    const attrs: string[] = [];
    if (timestamp) attrs.push(timestamp);
    if (type) attrs.push(type);
    if (role) attrs.push(`speaker: ${role}`);
    if (source) attrs.push(`source: ${source}`);
    if (mode) attrs.push(`mode: ${mode}`);
    const header = attrs.length > 0 ? `[${attrs.join(' | ')}]` : '[recorded memory]';
    const normalizedContent = rawContent.replace(/\s+/g, ' ').trim();
    return `- ${header} ${normalizedContent}`;
  }).join('\n');
}

function summarizeAffect(affect: unknown): string {
  if (!isPlainRecord(affect)) return '';
  const parts: string[] = [];
  const num = (key: string): number | null =>
    typeof affect[key] === 'number' && Number.isFinite(affect[key] as number) ? (affect[key] as number) : null;
  const curiosity = num('curiosityDrive');
  const restlessness = num('restlessness');
  const warmth = num('socialWarmth');
  const valence = num('valence');
  const arousal = num('arousal');
  if (curiosity !== null) parts.push(`curiosity ${curiosity.toFixed(2)}`);
  if (restlessness !== null) parts.push(`restlessness ${restlessness.toFixed(2)}`);
  if (warmth !== null) parts.push(`social warmth ${warmth.toFixed(2)}`);
  if (valence !== null) parts.push(`valence ${valence >= 0 ? '+' : ''}${valence.toFixed(2)}`);
  if (arousal !== null) parts.push(`arousal ${arousal.toFixed(2)}`);
  return parts.join(', ');
}

function summarizeSituationObject(situation: Record<string, unknown>): string[] {
  const lines: string[] = [];
  const env = isPlainRecord(situation.environmentContext) ? situation.environmentContext : null;
  const sceneParts: string[] = [];
  const envSummary = cleanText(env?.environmentSummary ?? env?.summary);
  if (envSummary) sceneParts.push(envSummary);
  if (Array.isArray(situation.visiblePeople) && situation.visiblePeople.length > 0) {
    const people = situation.visiblePeople
      .filter(isPlainRecord)
      .slice(0, 4)
      .map(person => {
        const name = cleanText(person.name) || 'person';
        const rel = cleanText(person.relationship);
        const range = typeof person.rangeMeters === 'number' && Number.isFinite(person.rangeMeters)
          ? `${person.rangeMeters.toFixed(1)}m`
          : '';
        const meta = [rel, range].filter(Boolean).join(', ');
        return meta ? `${name} (${meta})` : name;
      });
    if (people.length > 0) sceneParts.push(`visible: ${people.join('; ')}`);
  }
  if (Array.isArray(situation.salientEntities) && situation.salientEntities.length > 0) {
    const entities = situation.salientEntities
      .filter(isPlainRecord)
      .slice(0, 4)
      .map(entity => {
        const label = cleanText(entity.label) || 'object';
        const range = typeof entity.rangeMeters === 'number' && Number.isFinite(entity.rangeMeters)
          ? `${entity.rangeMeters.toFixed(1)}m`
          : '';
        return range ? `${label} (${range})` : label;
      });
    if (entities.length > 0) sceneParts.push(`nearby: ${entities.join(', ')}`);
  }
  if (sceneParts.length > 0) lines.push(`- Scene: ${sceneParts.join(' | ')}`);

  const affectText = summarizeAffect(situation.affect);
  if (affectText) lines.push(`- Affect: ${affectText}`);

  const activeThread = cleanText(situation.activeInnerThread);
  if (activeThread) lines.push(`- Active inner thread: ${activeThread}`);

  const parked = isPlainRecord(situation.parkedObjective) ? cleanText(situation.parkedObjective.summary) : '';
  if (parked) lines.push(`- Parked goal: ${parked}`);

  const dream = cleanText(situation.recentDreamSummary) || cleanText(situation.recentDaydreamSummary);
  if (dream) lines.push(`- Recent dream residue: ${dream}`);

  return lines;
}

/**
 * Project raw `taskBrief` / `subconsciousSituation` into concise factual situational
 * context, stripping double-encoded JSON, `EVC`, `conf`, `escalationAction`,
 * `sessionId`, and legacy imperative `"instruction"` fields.
 */
export function projectCuriosityTaskBrief(rawBrief: unknown, fallbackSituation?: unknown): string {
  let parsed: Record<string, unknown> | null = null;
  if (isPlainRecord(rawBrief)) {
    parsed = rawBrief;
  } else if (typeof rawBrief === 'string' && rawBrief.trim()) {
    const trimmed = rawBrief.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const candidate = JSON.parse(trimmed);
        if (isPlainRecord(candidate)) parsed = candidate;
      } catch {
        parsed = null;
      }
    }
    if (!parsed) {
      const cleaned = cleanText(trimmed);
      return cleaned && !LEGACY_IMPERATIVE_PREFIX_RE.test(cleaned) ? `- Context: ${cleaned}` : '';
    }
  }

  const situation = isPlainRecord(parsed?.subconsciousSituation)
    ? parsed!.subconsciousSituation
    : isPlainRecord(fallbackSituation)
      ? fallbackSituation
      : null;

  if (!parsed && !situation) return '';

  const lines: string[] = [];
  const rawInstruction = cleanText(parsed?.instruction);
  if (rawInstruction && /^Internal attention shift\b/i.test(rawInstruction)) {
    lines.push(`- Focus: ${rawInstruction}`);
  }
  const rawFocus = cleanText(parsed?.focus);
  if (rawFocus) lines.push(`- Focus: ${rawFocus}`);

  const rawReason = cleanText(parsed?.reason ?? situation?.reason);
  if (rawReason && !LEGACY_IMPERATIVE_PREFIX_RE.test(rawReason) && !lines.some(line => line.includes(rawReason))) {
    lines.push(`- Attention note: ${rawReason}`);
  }

  if (situation) {
    lines.push(...summarizeSituationObject(situation));
  }

  if (Array.isArray(parsed?.cueRecalledDesires) && parsed!.cueRecalledDesires.length > 0) {
    const titles = parsed!.cueRecalledDesires
      .filter(isPlainRecord)
      .map(cue => cleanText(cue.title))
      .filter(Boolean)
      .slice(0, 3);
    if (titles.length > 0) lines.push(`- Recalled themes: ${titles.join('; ')}`);
  }

  let observedNote = '';
  if (typeof parsed?.observed === 'string' && parsed.observed.trim()) {
    const rawObserved = parsed.observed.trim();
    if (rawObserved.startsWith('{') && rawObserved.endsWith('}')) {
      try {
        const obsObj = JSON.parse(rawObserved);
        if (isPlainRecord(obsObj) && typeof obsObj.sourceObservationAt === 'string' && obsObj.sourceObservationAt.trim()) {
          observedNote = obsObj.sourceObservationAt.trim();
        }
      } catch {
        observedNote = '';
      }
    } else {
      observedNote = cleanText(rawObserved);
    }
  }
  const timestampNote = observedNote
    || cleanText(parsed?.decidedAt)
    || (situation ? cleanText(situation.evaluatedAt) : '');
  if (timestampNote) {
    lines.push(`- Observed: ${timestampNote}`);
  }

  return lines.join('\n');
}

export interface SanitizedCompanionThoughtOutput {
  emptyRaw: boolean;
  valid: boolean;
  text: string;
  thinking: string | null;
  flag?: string;
  reason?: string;
}

/**
 * Strip `<think>...</think>` blocks and validate cleaned companion thought prose
 * against empty cutoffs, `<div`/`<br>` HTML markup, operational telemetry, and
 * base-model prompt-injection refusal boilerplate.
 */
export function sanitizeCompanionThoughtOutput(
  rawContent: string | undefined | null,
  providerThinking?: string | undefined | null,
): SanitizedCompanionThoughtOutput {
  const raw = typeof rawContent === 'string' ? rawContent : '';
  const extThinking = typeof providerThinking === 'string' && providerThinking.trim()
    ? providerThinking.trim()
    : null;
  if (!raw.trim()) {
    return {
      emptyRaw: true,
      valid: false,
      text: '',
      thinking: extThinking,
      flag: 'empty-output',
      reason: 'Model returned empty content.',
    };
  }
  const parsed = parseThinkingBlocks(raw);
  const combinedThinking = [extThinking, parsed.thinking]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join('\n\n') || null;
  const stripped = parsed.stripped.trim();
  if (!stripped || /^\[Response incomplete\b/i.test(stripped)) {
    return {
      emptyRaw: false,
      valid: false,
      text: '',
      thinking: combinedThinking,
      flag: 'incomplete-thinking',
      reason: 'Model deliberation produced no final first-person prose.',
    };
  }
  const hygiene = detectPersonalizationHygieneRejection({ assistantResponse: stripped });
  if (hygiene) {
    return {
      emptyRaw: false,
      valid: false,
      text: '',
      thinking: combinedThinking,
      flag: hygiene.flag,
      reason: hygiene.reason,
    };
  }
  return {
    emptyRaw: false,
    valid: true,
    text: stripped,
    thinking: combinedThinking,
  };
}
