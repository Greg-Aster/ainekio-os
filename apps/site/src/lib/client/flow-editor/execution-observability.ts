type TimelineState = 'running' | 'completed' | 'skipped' | 'failed'
export type GraphRunStatus = 'idle' | 'running' | 'completed' | 'waiting' | 'failed' | 'interrupted'

export interface ExecutionTimelineEntry {
  nodeId: string
  state: TimelineState
  timestamp: number
  durationMs?: number
  iterations?: number
  steps?: string[]
  reason?: string
  error?: string
}

export function safeOutputPreview(value: unknown, limit = 500): string {
  try {
    const rendered = JSON.stringify(value, (key, nested) => {
      if (/(?:authorization|cookie|password|secret|token|api[-_]?key|access[-_]?key)/i.test(key)) {
        return '[redacted]'
      }
      if (typeof nested === 'string' && /^data:(?:image|audio)\//.test(nested)) {
        return `[embedded media omitted: ${nested.length} characters]`
      }
      if (typeof nested === 'string' && /^(?:Bearer|Basic)\s+\S+/i.test(nested)) {
        return '[redacted authorization]'
      }
      if (typeof nested === 'string' && nested.length > 1_000) {
        return `${nested.slice(0, 1_000)}…`
      }
      return nested
    })
    const text = rendered ?? String(value)
    return text.length > limit ? `${text.slice(0, limit)}…` : text
  } catch {
    const text = String(value)
    return text.length > limit ? `${text.slice(0, limit)}…` : text
  }
}

export function updateTimeline(
  entries: ExecutionTimelineEntry[],
  eventType: string,
  data: Record<string, any>,
): ExecutionTimelineEntry[] {
  if (!data?.nodeId) return entries
  if (['node_tool_call', 'node_tool_result', 'node_progress', 'node_reasoning'].includes(eventType)) {
    const existingIdx = entries.findIndex(candidate => candidate.nodeId === data.nodeId)
    if (existingIdx === -1) return entries
    const label = eventType === 'node_tool_call'
      ? `tool: ${data.tool || data.name || 'call'}`
      : eventType === 'node_tool_result'
        ? `result: ${data.tool || data.name || 'done'}`
        : eventType === 'node_reasoning'
          ? `thinking (${data.thinkingLength ?? 0} chars)`
          : String(data.message || 'progress')
    return entries.map((candidate, idx) => idx === existingIdx
      ? { ...candidate, steps: [...(candidate.steps ?? []).slice(-5), label] }
      : candidate)
  }
  if (!['node_start', 'node_complete', 'node_skip', 'node_error'].includes(eventType)) {
    return entries
  }
  const state: TimelineState = eventType === 'node_start'
    ? 'running'
    : eventType === 'node_complete'
      ? 'completed'
      : eventType === 'node_skip'
        ? 'skipped'
        : 'failed'
  const existing = entries.findIndex(candidate => candidate.nodeId === data.nodeId)
  const prevIterations = existing !== -1 ? (entries[existing].iterations ?? 1) : 0
  const iterations = typeof data.iteration === 'number'
    ? Math.max(prevIterations, data.iteration)
    : eventType === 'node_start'
      ? prevIterations + 1
      : Math.max(1, prevIterations)
  const entry: ExecutionTimelineEntry = {
    nodeId: data.nodeId,
    state,
    timestamp: data.timestamp || Date.now(),
    durationMs: typeof data.durationMs === 'number' ? data.durationMs : undefined,
    iterations: iterations > 1 ? iterations : undefined,
    steps: existing !== -1 ? entries[existing].steps : undefined,
    reason: typeof data.reason === 'string' ? data.reason : undefined,
    error: typeof data.error === 'string' ? data.error : undefined,
  }
  return existing === -1
    ? [...entries, entry]
    : entries.map((candidate, index) => index === existing ? { ...candidate, ...entry } : candidate)
}
