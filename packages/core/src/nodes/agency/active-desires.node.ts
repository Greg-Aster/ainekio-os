import { listActiveDesires, listNascentDesires } from '../../agency/storage.js'
import { projectDesireAwareness } from '../../agency/lifecycle-policy.js'
import { defineNode } from '../types.js'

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
    desires.sort((a, b) => b.strength - a.strength || b.updatedAt.localeCompare(a.updatedAt))
    const summaries = projectDesireAwareness(desires, limit, { includeNascent })
    return {
      desires: summaries,
      count: desires.length,
      updatedAt: new Date().toISOString(),
    }
  },
})
