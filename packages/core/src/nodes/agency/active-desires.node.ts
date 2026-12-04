import { listActiveDesires, listAllDesires, listNascentDesires } from '../../agency/storage.js'
import { findCueMatchedDesires, isOpenDesire, projectDesireAwareness } from '../../agency/lifecycle-policy.js'
import { getEnvironmentPerception } from '../../environment-interface/store.js'
import {
  readForegroundMindState,
  recordCueRecalledDesires,
} from '../../subconscious-governor/foreground-mind.js'
import type { CueRecalledDesire } from '../../subconscious-governor/types.js'
import { defineNode } from '../types.js'

const MIN_CUE_RESONANCE = 0.22

function extractLivePerceptionCues(rawObs: unknown): Array<{ source: string; text: string }> {
  if (!rawObs || typeof rawObs !== 'object' || Array.isArray(rawObs)) return []
  const obs = rawObs as Record<string, any>
  const directObjects = Array.isArray(obs.perception?.objects)
    ? obs.perception.objects
    : Array.isArray(obs.state?.perception?.objects)
      ? obs.state.perception.objects
      : (() => {
          const sessionId = typeof obs.sessionId === 'string' && obs.sessionId.trim() ? obs.sessionId.trim() : ''
          if (!sessionId) return []
          try {
            const stored = getEnvironmentPerception(sessionId)
            return Array.isArray(stored?.objects) ? stored.objects : []
          } catch {
            return []
          }
        })()

  const cues: Array<{ source: string; text: string }> = []
  const seen = new Set<string>()
  for (const item of directObjects) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, any>
    const identityName = typeof obj.identity?.name === 'string' ? obj.identity.name.trim() : ''
    const rawLabel = typeof obj.label === 'string'
      ? obj.label.trim()
      : typeof obj.name === 'string'
        ? obj.name.trim()
        : ''
    const candidate = identityName || (rawLabel.toLowerCase() === 'person' ? '' : rawLabel)
    if (!candidate) continue
    const key = candidate.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    cues.push({ source: 'scene', text: candidate })
  }
  return cues
}

export const activeDesiresNode = defineNode({
  id: 'active_desires',
  name: 'Active Desires',
  category: 'agency',
  inputs: [],
  outputs: [
    { name: 'desires', type: 'array', description: 'Bounded active Desire summaries ordered by strength' },
    { name: 'count', type: 'number', description: 'Number of active desires loaded before the graph limit' },
    { name: 'updatedAt', type: 'string', description: 'Time the Agency snapshot was read' },
  ],
  properties: { limit: 5, includeNascent: false },
  propertySchemas: {
    limit: {
      type: 'slider',
      default: 5,
      label: 'Desire Limit',
      description: 'Maximum active Desire summaries exposed to this graph',
      min: 1,
      max: 10,
      step: 1,
    },
    includeNascent: {
      type: 'boolean',
      default: false,
      label: 'Include Nascent Desires',
      description: 'Include nascent desires awaiting reinforcement and promotion by Desire Agent.',
    },
  },
  description: 'Reads bounded active Desire summaries from the canonical Agency storage owner.',
  async execute(_inputs, context, properties) {
    const username = typeof context.username === 'string' ? context.username.trim() : ''
    if (!username) return { desires: [], count: 0, updatedAt: new Date().toISOString() }
    const includeNascent = properties?.includeNascent === true
    const [active, nascent] = await Promise.all([
      listActiveDesires(username),
      includeNascent ? listNascentDesires(username) : Promise.resolve([]),
    ])
    const seen = new Set<string>()
    const desires = [...active, ...nascent].filter(item => {
      if (!item?.id || seen.has(item.id)) return false
      seen.add(item.id)
      return true
    })
    const configuredLimit = properties?.limit
    const limit = Number.isInteger(configuredLimit)
      ? Math.max(1, Math.min(10, Number(configuredLimit)))
      : 5

    const recalledMap = new Map<string, CueRecalledDesire>()
    if (username !== 'anonymous') {
      try {
        const fg = readForegroundMindState(username)
        for (const item of fg.cueRecalledDesires) {
          if (item.resonanceScore >= MIN_CUE_RESONANCE) {
            recalledMap.set(item.desireId, item)
          }
        }
      } catch {
        // Ignore foreground-mind read errors on locked or minimal profiles.
      }

      const obsCandidate = (_inputs && typeof _inputs === 'object' && 'observation' in _inputs
        ? (_inputs as Record<string, unknown>).observation
        : undefined) ?? context.environmentObservation
      const liveCues = extractLivePerceptionCues(obsCandidate)

      if (liveCues.length > 0 || recalledMap.size > 0) {
        try {
          const allDesires = await listAllDesires(username)
          if (liveCues.length > 0 && allDesires.length > 0) {
            const liveMatched = findCueMatchedDesires({
              username,
              desires: allDesires,
              cueTexts: liveCues,
              minSimilarity: MIN_CUE_RESONANCE,
              limit,
            })
            if (liveMatched.length > 0) {
              for (const match of liveMatched) {
                const prev = recalledMap.get(match.desireId)
                if (!prev || match.resonanceScore >= prev.resonanceScore) {
                  recalledMap.set(match.desireId, match)
                }
              }
              try {
                recordCueRecalledDesires(username, Array.from(recalledMap.values()))
              } catch {
                // Best-effort foreground-mind persistence.
              }
            }
          }

          for (const candidate of allDesires) {
            if (!candidate?.id || seen.has(candidate.id)) continue
            if (recalledMap.has(candidate.id) && isOpenDesire(candidate)) {
              seen.add(candidate.id)
              desires.push(candidate)
            }
          }
        } catch {
          // Fall back cleanly to active/nascent desires if listAllDesires fails.
        }
      }
    }

    desires.sort((a, b) => {
      const effA = Math.max(a.strength ?? 0, recalledMap.get(a.id)?.resonanceScore ?? 0)
      const effB = Math.max(b.strength ?? 0, recalledMap.get(b.id)?.resonanceScore ?? 0)
      return effB - effA || (b.strength - a.strength) || b.updatedAt.localeCompare(a.updatedAt)
    })
    const summaries = projectDesireAwareness(desires, limit, {
      includeNascent,
      ...(recalledMap.size > 0 ? { cueRecalledById: recalledMap } : {}),
    })
    return {
      desires: summaries,
      count: desires.length,
      updatedAt: new Date().toISOString(),
    }
  },
})
