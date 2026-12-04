/**
 * Shared Continuous `ForegroundMindState` Owner (`<profile>/state/foreground-mind.json`)
 *
 * Maintains one connected train of consciousness across `SubconsciousCore`,
 * `Environment Mode`, `Reflector`, `Train of Thought`, `Dreamer`, `Mood`,
 * and `Desire Agent` via in-memory caching, atomic profile persistence, and
 * `eventBus` notifications.
 */

import fs from 'node:fs';
import { loadBufferForUser } from '../conversation-buffer.js';
import { ENCRYPTED_EXTENSION } from '../encryption.js';
import { getActiveFacet } from '../identity.js';
import { eventBus } from '../infrastructure/event-bus/client.js';
import { scanEpisodicMemoryRecords } from '../memory.js';
import { getProfilePaths } from '../paths.js';
import { storageClient } from '../storage-client.js';
import type {
  CueRecalledDesire,
  ForegroundMindState,
  ForegroundSocialEncounter,
  HomeostaticAffectState,
} from './types.js';

const FOREGROUND_MIND_FILENAME = 'foreground-mind.json';
const HOMEOSTATIC_TAU_SECONDS = 300; // 5-minute smooth relaxation horizon toward calm baseline
const MAX_RECENT_ENCOUNTERS = 32;
const MAX_CUE_RECALLED_DESIRES = 12;
const MAX_SUMMARY_CHARS = 480;
export const DEFAULT_SOCIAL_GREETING_COOLDOWN_MS = 180_000;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const DEFAULT_HOMEOSTATIC_AFFECT: Readonly<HomeostaticAffectState> = Object.freeze({
  valence: 0.1,
  arousal: 0.35,
  socialWarmth: 0.5,
  curiosityDrive: 0.5,
  restlessness: 0.2,
  cognitiveLoad: 0.1,
});

interface CachedForegroundMindEntry {
  state: ForegroundMindState;
  diskMtimeMs?: number;
}

const foregroundMindCache = new Map<string, CachedForegroundMindEntry>();

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

function clamp01(val: number): number {
  return clamp(val, 0, 1);
}

function compactSummary(raw: unknown, maxChars = MAX_SUMMARY_CHARS): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<\/?think>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function normalizeIsoTimestamp(raw?: string | number | null): string {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return new Date(raw).toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date().toISOString();
}

function sanitizeAffect(raw: Partial<HomeostaticAffectState> | null | undefined): HomeostaticAffectState {
  return {
    valence: clamp(typeof raw?.valence === 'number' ? raw.valence : DEFAULT_HOMEOSTATIC_AFFECT.valence, -1, 1),
    arousal: clamp01(typeof raw?.arousal === 'number' ? raw.arousal : DEFAULT_HOMEOSTATIC_AFFECT.arousal),
    socialWarmth: clamp01(typeof raw?.socialWarmth === 'number' ? raw.socialWarmth : DEFAULT_HOMEOSTATIC_AFFECT.socialWarmth),
    curiosityDrive: clamp01(typeof raw?.curiosityDrive === 'number' ? raw.curiosityDrive : DEFAULT_HOMEOSTATIC_AFFECT.curiosityDrive),
    restlessness: clamp01(typeof raw?.restlessness === 'number' ? raw.restlessness : DEFAULT_HOMEOSTATIC_AFFECT.restlessness),
    cognitiveLoad: clamp01(typeof raw?.cognitiveLoad === 'number' ? raw.cognitiveLoad : DEFAULT_HOMEOSTATIC_AFFECT.cognitiveLoad),
  };
}

function cloneForegroundMindState(state: ForegroundMindState): ForegroundMindState {
  const encounters: Record<string, ForegroundSocialEncounter> = {};
  for (const [key, val] of Object.entries(state.recentEncounters)) {
    if (UNSAFE_KEYS.has(key)) continue;
    encounters[key] = { ...val };
  }
  return {
    version: 1,
    updatedAt: state.updatedAt,
    activeInnerThread: state.activeInnerThread,
    recentOvernightDream: state.recentOvernightDream
      ? {
          summary: state.recentOvernightDream.summary,
          themes: [...state.recentOvernightDream.themes],
          recordedAt: state.recentOvernightDream.recordedAt,
        }
      : null,
    recentDaydream: state.recentDaydream
      ? {
          summary: state.recentDaydream.summary,
          ...(state.recentDaydream.desireSeed !== undefined
            ? { desireSeed: state.recentDaydream.desireSeed }
            : {}),
          recordedAt: state.recentDaydream.recordedAt,
        }
      : null,
    recentReflection: state.recentReflection
      ? {
          summary: state.recentReflection.summary,
          recordedAt: state.recentReflection.recordedAt,
        }
      : null,
    cueRecalledDesires: state.cueRecalledDesires.map(d => ({ ...d })),
    recentEncounters: encounters,
    parkedObjectiveSummary: state.parkedObjectiveSummary
      ? { ...state.parkedObjectiveSummary }
      : null,
    affect: { ...state.affect },
    activeFacet: state.activeFacet,
  };
}

function safeResolveActiveFacet(username: string): string {
  if (!username || username === 'anonymous') return 'default';
  try {
    const facet = getActiveFacet(username);
    return typeof facet === 'string' && facet.trim() ? facet.trim() : 'default';
  } catch {
    return 'default';
  }
}

export function getForegroundMindPath(username: string): string | null {
  const trimmed = username.trim();
  if (!trimmed || trimmed === 'anonymous') return null;
  try {
    const resolved = storageClient.resolvePath({
      username: trimmed,
      category: 'state',
      relativePath: FOREGROUND_MIND_FILENAME,
    });
    if (resolved.success && resolved.path) return resolved.path;
    const profilePaths = getProfilePaths(trimmed);
    return `${profilePaths.state}/${FOREGROUND_MIND_FILENAME}`;
  } catch {
    return null;
  }
}

function statForegroundMindDiskMtimeMs(username: string): number | undefined {
  const filePath = getForegroundMindPath(username);
  if (!filePath) return undefined;
  try {
    const plainStat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (plainStat?.isFile()) return plainStat.mtimeMs;
    const encStat = fs.statSync(`${filePath}${ENCRYPTED_EXTENSION}`, { throwIfNoEntry: false });
    if (encStat?.isFile()) return encStat.mtimeMs;
  } catch {
    // Ignore stat errors on locked or unmounted storage.
  }
  return undefined;
}

function normalizeLoadedState(raw: unknown, fallbackFacet: string): ForegroundMindState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const rawDream = obj.recentOvernightDream && typeof obj.recentOvernightDream === 'object' && !Array.isArray(obj.recentOvernightDream)
    ? (obj.recentOvernightDream as Record<string, unknown>)
    : null;
  const recentOvernightDream = rawDream && typeof rawDream.summary === 'string' && rawDream.summary.trim()
    ? {
        summary: compactSummary(rawDream.summary),
        themes: Array.isArray(rawDream.themes)
          ? rawDream.themes.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())).slice(0, 12)
          : [],
        recordedAt: normalizeIsoTimestamp(rawDream.recordedAt as string | undefined),
      }
    : null;

  const rawDaydream = obj.recentDaydream && typeof obj.recentDaydream === 'object' && !Array.isArray(obj.recentDaydream)
    ? (obj.recentDaydream as Record<string, unknown>)
    : null;
  const recentDaydream = rawDaydream && typeof rawDaydream.summary === 'string' && rawDaydream.summary.trim()
    ? {
        summary: compactSummary(rawDaydream.summary),
        ...(typeof rawDaydream.desireSeed === 'string' && rawDaydream.desireSeed.trim()
          ? { desireSeed: compactSummary(rawDaydream.desireSeed, 240) }
          : {}),
        recordedAt: normalizeIsoTimestamp(rawDaydream.recordedAt as string | undefined),
      }
    : null;

  const rawReflection = obj.recentReflection && typeof obj.recentReflection === 'object' && !Array.isArray(obj.recentReflection)
    ? (obj.recentReflection as Record<string, unknown>)
    : null;
  const recentReflection = rawReflection && typeof rawReflection.summary === 'string' && rawReflection.summary.trim()
    ? {
        summary: compactSummary(rawReflection.summary),
        recordedAt: normalizeIsoTimestamp(rawReflection.recordedAt as string | undefined),
      }
    : null;

  const cueRecalledDesires: CueRecalledDesire[] = [];
  if (Array.isArray(obj.cueRecalledDesires)) {
    for (const item of obj.cueRecalledDesires) {
      if (!item || typeof item !== 'object') continue;
      const d = item as Record<string, unknown>;
      if (typeof d.desireId !== 'string' || !d.desireId.trim()) continue;
      cueRecalledDesires.push({
        desireId: d.desireId.trim(),
        title: typeof d.title === 'string' ? compactSummary(d.title, 160) : d.desireId.trim(),
        status: typeof d.status === 'string' ? d.status : 'pending',
        resonanceScore: clamp01(typeof d.resonanceScore === 'number' ? d.resonanceScore : 0),
        cueSource: typeof d.cueSource === 'string' ? compactSummary(d.cueSource, 160) : 'scene',
        recalledAt: normalizeIsoTimestamp(d.recalledAt as string | undefined),
      });
      if (cueRecalledDesires.length >= MAX_CUE_RECALLED_DESIRES) break;
    }
  }

  const recentEncounters: Record<string, ForegroundSocialEncounter> = {};
  if (obj.recentEncounters && typeof obj.recentEncounters === 'object' && !Array.isArray(obj.recentEncounters)) {
    for (const [rawKey, rawVal] of Object.entries(obj.recentEncounters as Record<string, unknown>)) {
      if (!rawKey || UNSAFE_KEYS.has(rawKey) || !rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
      const enc = rawVal as Record<string, unknown>;
      const personName = typeof enc.personName === 'string' && enc.personName.trim() ? enc.personName.trim() : rawKey;
      const rel = enc.relationship === 'owner' || enc.relationship === 'known' || enc.relationship === 'unknown'
        ? enc.relationship
        : 'unknown';
      recentEncounters[rawKey] = {
        personName,
        ...(typeof enc.trackId === 'string' && enc.trackId.trim() ? { trackId: enc.trackId.trim() } : {}),
        relationship: rel,
        bearingDeg: typeof enc.bearingDeg === 'number' && Number.isFinite(enc.bearingDeg) ? enc.bearingDeg : 0,
        rangeMeters: typeof enc.rangeMeters === 'number' && Number.isFinite(enc.rangeMeters) ? enc.rangeMeters : null,
        lastSeenAt: normalizeIsoTimestamp(enc.lastSeenAt as string | undefined),
        lastGreetedAt: typeof enc.lastGreetedAt === 'string' && enc.lastGreetedAt.trim()
          ? normalizeIsoTimestamp(enc.lastGreetedAt)
          : null,
      };
    }
  }

  const rawParked = obj.parkedObjectiveSummary && typeof obj.parkedObjectiveSummary === 'object' && !Array.isArray(obj.parkedObjectiveSummary)
    ? (obj.parkedObjectiveSummary as Record<string, unknown>)
    : null;
  const parkedObjectiveSummary = rawParked
    && typeof rawParked.objectiveId === 'string'
    && typeof rawParked.executionId === 'string'
    && typeof rawParked.objective === 'string'
    ? {
        objectiveId: rawParked.objectiveId,
        executionId: rawParked.executionId,
        objective: compactSummary(rawParked.objective, 280),
        parkedAt: normalizeIsoTimestamp(rawParked.parkedAt as string | undefined),
        reason: typeof rawParked.reason === 'string' ? compactSummary(rawParked.reason, 240) : 'interrupted',
      }
    : null;

  return {
    version: 1,
    updatedAt: normalizeIsoTimestamp(obj.updatedAt as string | undefined),
    activeInnerThread: compactSummary(obj.activeInnerThread),
    recentOvernightDream,
    recentDaydream,
    recentReflection,
    cueRecalledDesires,
    recentEncounters,
    parkedObjectiveSummary,
    affect: sanitizeAffect(obj.affect as Partial<HomeostaticAffectState> | undefined),
    activeFacet: typeof obj.activeFacet === 'string' && obj.activeFacet.trim() ? obj.activeFacet.trim() : fallbackFacet,
  };
}

/**
 * Cold-boot recovery: scans `inner` dialogue buffer and newest episodic memory
 * records so last night's overnight `dream`, waking `daydream`, or `reflection`
 * is preserved across process restarts even before `foreground-mind.json` exists.
 */
function buildColdBootForegroundMindState(username: string): ForegroundMindState {
  const nowIso = new Date().toISOString();
  const activeFacet = safeResolveActiveFacet(username);

  let latestDream: { summary: string; themes: string[]; recordedAt: string; tsMs: number } | null = null;
  let latestDaydream: { summary: string; desireSeed?: string; recordedAt: string; tsMs: number } | null = null;
  let latestReflection: { summary: string; recordedAt: string; tsMs: number } | null = null;
  let latestInnerThread: { summary: string; tsMs: number } | null = null;

  if (username && username !== 'anonymous') {
    // 1. Inspect inner dialogue buffer (read-only)
    try {
      const innerBuf = loadBufferForUser(username, 'inner');
      for (let i = innerBuf.messages.length - 1; i >= 0; i -= 1) {
        const msg = innerBuf.messages[i];
        if (!msg || msg.role === 'reasoning') continue;
        const summary = compactSummary(msg.content);
        if (!summary) continue;
        const tsMs = typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)
          ? msg.timestamp
          : Date.now();
        const recordedAt = new Date(tsMs).toISOString();

        if (!latestInnerThread || tsMs > latestInnerThread.tsMs) {
          latestInnerThread = { summary, tsMs };
        }
        const metaType = typeof msg.meta?.type === 'string' ? msg.meta.type : '';
        if ((msg.role === 'dream' || metaType === 'dream') && (!latestDream || tsMs > latestDream.tsMs)) {
          const themes = Array.isArray(msg.meta?.themes)
            ? (msg.meta.themes as unknown[]).filter((t): t is string => typeof t === 'string')
            : [];
          latestDream = { summary, themes, recordedAt, tsMs };
        } else if ((msg.role === 'daydream' || metaType === 'daydream') && (!latestDaydream || tsMs > latestDaydream.tsMs)) {
          const desireSeed = typeof msg.meta?.desireSeed === 'string' ? compactSummary(msg.meta.desireSeed, 240) : undefined;
          latestDaydream = { summary, ...(desireSeed ? { desireSeed } : {}), recordedAt, tsMs };
        } else if ((msg.role === 'reflection' || metaType === 'reflection') && (!latestReflection || tsMs > latestReflection.tsMs)) {
          latestReflection = { summary, recordedAt, tsMs };
        }
      }
    } catch {
      // Locked or unavailable profile falls back cleanly to defaults.
    }

    // 2. Inspect newest episodic memory records for overnight dreams / daydreams / reflections
    try {
      for (const outcome of scanEpisodicMemoryRecords(username, { newestFirst: true, maxFiles: 32 })) {
        if (outcome.status !== 'record') continue;
        const ev = outcome.record.event;
        const evType = typeof ev.type === 'string' ? ev.type.toLowerCase() : '';
        const dialogueSource = typeof ev.metadata?.dialogueSource === 'string'
          ? ev.metadata.dialogueSource.toLowerCase()
          : '';
        if (
          evType !== 'dream'
          && evType !== 'daydream'
          && evType !== 'reflection'
          && dialogueSource !== 'dreamer'
          && dialogueSource !== 'daydreamer'
          && dialogueSource !== 'reflector'
        ) {
          continue;
        }
        const summary = compactSummary(ev.content);
        if (!summary) continue;
        const parsedMs = Date.parse(ev.timestamp);
        const tsMs = Number.isFinite(parsedMs) ? parsedMs : 0;
        const recordedAt = tsMs > 0 ? new Date(tsMs).toISOString() : nowIso;

        if (!latestInnerThread || tsMs > latestInnerThread.tsMs) {
          latestInnerThread = { summary, tsMs };
        }

        if ((evType === 'dream' || dialogueSource === 'dreamer') && (!latestDream || tsMs > latestDream.tsMs)) {
          const rawTags = [
            ...(Array.isArray(ev.tags) ? ev.tags : []),
            ...(Array.isArray(ev.entities) ? ev.entities : []),
          ]
            .filter((t): t is string => typeof t === 'string')
            .map(t => t.trim())
            .filter(t => Boolean(t) && t.toLowerCase() !== 'dream' && t.toLowerCase() !== 'sleep');
          latestDream = {
            summary,
            themes: Array.from(new Set(rawTags)).slice(0, 8),
            recordedAt,
            tsMs,
          };
        } else if ((evType === 'daydream' || dialogueSource === 'daydreamer') && (!latestDaydream || tsMs > latestDaydream.tsMs)) {
          latestDaydream = { summary, recordedAt, tsMs };
        } else if ((evType === 'reflection' || dialogueSource === 'reflector') && (!latestReflection || tsMs > latestReflection.tsMs)) {
          latestReflection = { summary, recordedAt, tsMs };
        }
      }
    } catch {
      // Ignore episodic scan errors on cold boot when profile is locked or uninitialized.
    }
  }

  return {
    version: 1,
    updatedAt: nowIso,
    activeInnerThread: latestInnerThread?.summary ?? '',
    recentOvernightDream: latestDream
      ? { summary: latestDream.summary, themes: latestDream.themes, recordedAt: latestDream.recordedAt }
      : null,
    recentDaydream: latestDaydream
      ? {
          summary: latestDaydream.summary,
          ...(latestDaydream.desireSeed ? { desireSeed: latestDaydream.desireSeed } : {}),
          recordedAt: latestDaydream.recordedAt,
        }
      : null,
    recentReflection: latestReflection
      ? { summary: latestReflection.summary, recordedAt: latestReflection.recordedAt }
      : null,
    cueRecalledDesires: [],
    recentEncounters: {},
    parkedObjectiveSummary: null,
    affect: { ...DEFAULT_HOMEOSTATIC_AFFECT },
    activeFacet,
  };
}

function persistAndEmitForegroundMind(username: string, next: ForegroundMindState): ForegroundMindState {
  const key = username.trim() || 'anonymous';
  let diskMtimeMs: number | undefined;

  if (key !== 'anonymous') {
    try {
      const writeResult = storageClient.writeSync({
        username: key,
        category: 'state',
        relativePath: FOREGROUND_MIND_FILENAME,
        data: JSON.stringify(next, null, 2),
        encoding: 'utf8',
        mode: 0o600,
      });
      if (writeResult.success) {
        diskMtimeMs = statForegroundMindDiskMtimeMs(key);
      }
    } catch {
      // Fall back gracefully to in-memory cache when profile is locked or read-only.
    }
  }

  const storedCopy = cloneForegroundMindState(next);
  foregroundMindCache.set(key, { state: storedCopy, diskMtimeMs });

  try {
    eventBus.emit('core', 'subconscious.foreground_mind_updated', {
      username: key,
      updatedAt: storedCopy.updatedAt,
      activeInnerThread: storedCopy.activeInnerThread,
      activeFacet: storedCopy.activeFacet,
      affect: { ...storedCopy.affect },
      hasOvernightDream: Boolean(storedCopy.recentOvernightDream),
      hasDaydream: Boolean(storedCopy.recentDaydream),
      cueRecalledDesireCount: storedCopy.cueRecalledDesires.length,
      hasParkedObjective: Boolean(storedCopy.parkedObjectiveSummary),
    });
  } catch {
    // Event bus emission is best-effort observability.
  }

  return cloneForegroundMindState(storedCopy);
}

/**
 * Reads the continuous `ForegroundMindState` for `username`:
 * - Serves from RAM when fresh relative to `<profile>/state/foreground-mind.json`.
 * - Reloads from `<profile>/state/foreground-mind.json` when disk has newer changes.
 * - Cold-boots from default `HomeostaticAffectState` + latest overnight dream/daydream
 *   when no state file exists yet, falling back cleanly to RAM if profile is locked.
 */
export function readForegroundMindState(username: string): ForegroundMindState {
  const key = username.trim() || 'anonymous';
  const cached = foregroundMindCache.get(key);
  const currentDiskMtime = key !== 'anonymous' ? statForegroundMindDiskMtimeMs(key) : undefined;

  if (cached) {
    if (
      currentDiskMtime === undefined
      || (cached.diskMtimeMs !== undefined && currentDiskMtime <= cached.diskMtimeMs + 1)
    ) {
      return cloneForegroundMindState(cached.state);
    }
  }

  if (key !== 'anonymous') {
    try {
      const readResult = storageClient.readSync({
        username: key,
        category: 'state',
        relativePath: FOREGROUND_MIND_FILENAME,
        encoding: 'utf8',
      });
      if (readResult.success && typeof readResult.data === 'string' && readResult.data.trim()) {
        const parsed = JSON.parse(readResult.data) as unknown;
        const normalized = normalizeLoadedState(parsed, safeResolveActiveFacet(key));
        if (normalized) {
          foregroundMindCache.set(key, {
            state: normalized,
            diskMtimeMs: readResult.mtimeMs ?? currentDiskMtime,
          });
          return cloneForegroundMindState(normalized);
        }
      }
    } catch {
      if (cached) {
        return cloneForegroundMindState(cached.state);
      }
    }
  }

  if (cached) {
    return cloneForegroundMindState(cached.state);
  }

  const coldBoot = buildColdBootForegroundMindState(key);
  foregroundMindCache.set(key, { state: coldBoot, diskMtimeMs: currentDiskMtime });
  return cloneForegroundMindState(coldBoot);
}

export function recordDreamInForegroundMind(
  username: string,
  params: {
    kind: 'dream' | 'daydream';
    summary: string;
    themes?: string[];
    desireSeed?: string;
    timestamp?: string;
  },
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const recordedAt = normalizeIsoTimestamp(params.timestamp);
  const summary = compactSummary(params.summary);
  if (!summary) return current;

  current.updatedAt = recordedAt;
  current.activeInnerThread = summary;

  if (params.kind === 'dream') {
    const themes = Array.isArray(params.themes)
      ? params.themes.map(t => t.trim()).filter(Boolean).slice(0, 12)
      : [];
    current.recentOvernightDream = {
      summary,
      themes,
      recordedAt,
    };
  } else {
    const desireSeed = typeof params.desireSeed === 'string' && params.desireSeed.trim()
      ? compactSummary(params.desireSeed, 240)
      : undefined;
    current.recentDaydream = {
      summary,
      ...(desireSeed ? { desireSeed } : {}),
      recordedAt,
    };
  }

  return persistAndEmitForegroundMind(username, current);
}

export function recordInnerThoughtInForegroundMind(
  username: string,
  params: {
    kind: 'reflection' | 'thought';
    summary: string;
    timestamp?: string;
  },
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const recordedAt = normalizeIsoTimestamp(params.timestamp);
  const summary = compactSummary(params.summary);
  if (!summary) return current;

  current.updatedAt = recordedAt;
  current.activeInnerThread = summary;
  if (params.kind === 'reflection') {
    current.recentReflection = {
      summary,
      recordedAt,
    };
  }

  return persistAndEmitForegroundMind(username, current);
}

function findMatchingEncounterKey(
  encounters: Record<string, ForegroundSocialEncounter>,
  personName: string,
): string | null {
  if (Object.hasOwn(encounters, personName)) return personName;
  const lower = personName.toLowerCase();
  for (const key of Object.keys(encounters)) {
    if (!UNSAFE_KEYS.has(key) && key.toLowerCase() === lower) {
      return key;
    }
  }
  return null;
}

export function recordSocialEncounterInForegroundMind(
  username: string,
  encounter: {
    personName: string;
    trackId?: string;
    relationship: 'owner' | 'known' | 'unknown';
    bearingDeg: number;
    rangeMeters: number | null;
    greeted?: boolean;
    timestamp?: string;
  },
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const cleanName = encounter.personName.trim();
  if (!cleanName || UNSAFE_KEYS.has(cleanName)) return current;

  const ts = normalizeIsoTimestamp(encounter.timestamp);
  const existingKey = findMatchingEncounterKey(current.recentEncounters, cleanName);
  const previous = existingKey ? current.recentEncounters[existingKey] : undefined;
  if (existingKey && existingKey !== cleanName) {
    delete current.recentEncounters[existingKey];
  }

  current.recentEncounters[cleanName] = {
    personName: cleanName,
    ...(encounter.trackId ? { trackId: encounter.trackId } : previous?.trackId ? { trackId: previous.trackId } : {}),
    relationship: encounter.relationship,
    bearingDeg: Number.isFinite(encounter.bearingDeg) ? encounter.bearingDeg : 0,
    rangeMeters: typeof encounter.rangeMeters === 'number' && Number.isFinite(encounter.rangeMeters)
      ? encounter.rangeMeters
      : null,
    lastSeenAt: ts,
    lastGreetedAt: encounter.greeted === true ? ts : (previous?.lastGreetedAt ?? null),
  };

  // Bound encounter map size by evicting oldest `lastSeenAt`
  const keys = Object.keys(current.recentEncounters);
  if (keys.length > MAX_RECENT_ENCOUNTERS) {
    keys.sort((a, b) => {
      const ta = Date.parse(current.recentEncounters[a]?.lastSeenAt ?? '') || 0;
      const tb = Date.parse(current.recentEncounters[b]?.lastSeenAt ?? '') || 0;
      return ta - tb;
    });
    for (const evictKey of keys.slice(0, keys.length - MAX_RECENT_ENCOUNTERS)) {
      delete current.recentEncounters[evictKey];
    }
  }

  current.updatedAt = ts;
  return persistAndEmitForegroundMind(username, current);
}

export function isPersonGreetedRecently(
  state: ForegroundMindState,
  personName: string | null | undefined,
  nowMs = Date.now(),
  cooldownMs = DEFAULT_SOCIAL_GREETING_COOLDOWN_MS,
): boolean {
  if (!personName || !personName.trim()) return false;
  const cleanName = personName.trim();
  if (UNSAFE_KEYS.has(cleanName)) return false;
  const key = findMatchingEncounterKey(state.recentEncounters, cleanName);
  if (!key) return false;
  const lastGreetedAt = state.recentEncounters[key]?.lastGreetedAt;
  if (!lastGreetedAt) return false;
  const greetedMs = Date.parse(lastGreetedAt);
  if (!Number.isFinite(greetedMs)) return false;
  const elapsed = nowMs - greetedMs;
  return elapsed >= -5_000 && elapsed <= cooldownMs;
}

export function recordCueRecalledDesires(
  username: string,
  desires: CueRecalledDesire[],
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const nowIso = new Date().toISOString();
  const deduped = new Map<string, CueRecalledDesire>();

  for (const item of desires) {
    if (!item || typeof item.desireId !== 'string' || !item.desireId.trim()) continue;
    const id = item.desireId.trim();
    const normalized: CueRecalledDesire = {
      desireId: id,
      title: compactSummary(item.title || id, 160),
      status: item.status || 'pending',
      resonanceScore: clamp01(item.resonanceScore),
      cueSource: compactSummary(item.cueSource || 'scene', 160),
      recalledAt: normalizeIsoTimestamp(item.recalledAt || nowIso),
    };
    const prev = deduped.get(id);
    if (!prev || normalized.resonanceScore >= prev.resonanceScore) {
      deduped.set(id, normalized);
    }
  }

  current.cueRecalledDesires = Array.from(deduped.values())
    .sort((a, b) => b.resonanceScore - a.resonanceScore)
    .slice(0, MAX_CUE_RECALLED_DESIRES);
  current.updatedAt = nowIso;

  return persistAndEmitForegroundMind(username, current);
}

export function recordParkedObjectiveInForegroundMind(
  username: string,
  parked: ForegroundMindState['parkedObjectiveSummary'],
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const nowIso = new Date().toISOString();

  current.parkedObjectiveSummary = parked
    ? {
        objectiveId: parked.objectiveId,
        executionId: parked.executionId,
        objective: compactSummary(parked.objective, 280),
        parkedAt: normalizeIsoTimestamp(parked.parkedAt || nowIso),
        reason: compactSummary(parked.reason || 'interrupted', 240),
      }
    : null;
  current.updatedAt = nowIso;

  return persistAndEmitForegroundMind(username, current);
}

/**
 * Smoothly integrates homeostatic affect over `dtSeconds` with exponential relaxation
 * toward `DEFAULT_HOMEOSTATIC_AFFECT`, applies `delta`, clamps `valence` to `[-1, 1]`
 * and all other channels to `[0, 1]`, and persists the updated `ForegroundMindState`.
 */
export function evolveHomeostaticAffect(
  username: string,
  delta: Partial<HomeostaticAffectState>,
  dtSeconds: number,
  activeFacet?: string,
  options?: { persistToDisk?: boolean },
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const safeDt = Number.isFinite(dtSeconds) ? clamp(dtSeconds, 0, 3600) : 0;
  const alpha = 1 - Math.exp(-safeDt / HOMEOSTATIC_TAU_SECONDS);

  const relax = (curr: number, base: number, d: number | undefined): number => {
    const decayed = curr + (base - curr) * alpha;
    const step = typeof d === 'number' && Number.isFinite(d) ? d : 0;
    return decayed + step;
  };

  current.affect = {
    valence: clamp(
      relax(current.affect.valence, DEFAULT_HOMEOSTATIC_AFFECT.valence, delta.valence),
      -1,
      1,
    ),
    arousal: clamp01(
      relax(current.affect.arousal, DEFAULT_HOMEOSTATIC_AFFECT.arousal, delta.arousal),
    ),
    socialWarmth: clamp01(
      relax(current.affect.socialWarmth, DEFAULT_HOMEOSTATIC_AFFECT.socialWarmth, delta.socialWarmth),
    ),
    curiosityDrive: clamp01(
      relax(current.affect.curiosityDrive, DEFAULT_HOMEOSTATIC_AFFECT.curiosityDrive, delta.curiosityDrive),
    ),
    restlessness: clamp01(
      relax(current.affect.restlessness, DEFAULT_HOMEOSTATIC_AFFECT.restlessness, delta.restlessness),
    ),
    cognitiveLoad: clamp01(
      relax(current.affect.cognitiveLoad, DEFAULT_HOMEOSTATIC_AFFECT.cognitiveLoad, delta.cognitiveLoad),
    ),
  };

  if (typeof activeFacet === 'string' && activeFacet.trim()) {
    current.activeFacet = activeFacet.trim();
  }
  current.updatedAt = new Date().toISOString();

  if (options?.persistToDisk === false) {
    const key = username.trim() || 'anonymous';
    const existing = foregroundMindCache.get(key);
    const storedCopy = cloneForegroundMindState(current);
    foregroundMindCache.set(key, { state: storedCopy, diskMtimeMs: existing?.diskMtimeMs });
    return cloneForegroundMindState(storedCopy);
  }

  return persistAndEmitForegroundMind(username, current);
}

export interface SubconsciousCompanionContextSummary {
  activeInnerThread: string;
  affect: HomeostaticAffectState;
  activeFacet: string;
  recentOvernightDream: ForegroundMindState['recentOvernightDream'];
  recentDaydream: ForegroundMindState['recentDaydream'];
  cueRecalledDesires: CueRecalledDesire[];
  parkedObjective: ForegroundMindState['parkedObjectiveSummary'];
}

/**
 * Builds a compact, attributed, purely factual JSON-serializable summary of the
 * companion's ongoing working mind for `Environment Mode` `messages[1]`,
 * `Reflector`, and `Desire Agent`.
 */
export function buildSubconsciousCompanionContext(username: string): SubconsciousCompanionContextSummary {
  const state = readForegroundMindState(username);
  return {
    activeInnerThread: state.activeInnerThread,
    affect: {
      valence: Number(state.affect.valence.toFixed(3)),
      arousal: Number(state.affect.arousal.toFixed(3)),
      socialWarmth: Number(state.affect.socialWarmth.toFixed(3)),
      curiosityDrive: Number(state.affect.curiosityDrive.toFixed(3)),
      restlessness: Number(state.affect.restlessness.toFixed(3)),
      cognitiveLoad: Number(state.affect.cognitiveLoad.toFixed(3)),
    },
    activeFacet: state.activeFacet,
    recentOvernightDream: state.recentOvernightDream,
    recentDaydream: state.recentDaydream,
    cueRecalledDesires: state.cueRecalledDesires.map(d => ({
      ...d,
      resonanceScore: Number(d.resonanceScore.toFixed(3)),
    })),
    parkedObjective: state.parkedObjectiveSummary,
  };
}

/**
 * Clears the in-memory `ForegroundMindState` cache (for process-restart tests or profile switch).
 */
export function resetForegroundMindCache(username?: string): void {
  if (username !== undefined) {
    foregroundMindCache.delete(username.trim() || 'anonymous');
  } else {
    foregroundMindCache.clear();
  }
}
