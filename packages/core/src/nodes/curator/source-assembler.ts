import { createHash } from 'node:crypto'
import { episodicSourceHash } from '../../memory/memory.js'

import type { EpisodicMemory } from './contracts.js'

export interface CuratorSourceAssembly {
  memories: Array<EpisodicMemory & { path: string }>
  deferredPaths: string[]
  errors: string[]
}

function cleanRolePrefix(value: string, role: 'user' | 'assistant'): string {
  const prefix = role === 'user'
    ? /^(?:Me|User):\s*/i
    : /^(?:Assistant|AI|MetaHuman):\s*/i
  return value.replace(prefix, '').trim()
}

function sourcePaths(memory: EpisodicMemory & { path: string }): string[] {
  return memory.sourcePaths?.length ? memory.sourcePaths : [memory.path]
}

function sourceIds(memory: EpisodicMemory): string[] {
  return memory.sourceMemoryIds?.length ? memory.sourceMemoryIds : [memory.id]
}

function conversationKey(memory: EpisodicMemory, explicitReplies: Set<string>): string | undefined {
  const replyTo = typeof memory.metadata?.inReplyTo === 'string' ? memory.metadata.inReplyTo.trim() : ''
  if (memory.metadata?.role === 'assistant' && replyTo) {
    return `reply:${replyTo}`
  }
  const idempotencyKey = typeof memory.metadata?.idempotencyKey === 'string' ? memory.metadata.idempotencyKey.trim() : ''
  if (idempotencyKey) {
    if (memory.metadata?.role === 'user' && explicitReplies.has(idempotencyKey)) return `reply:${idempotencyKey}`
    return `turn:${idempotencyKey.replace(/:(?:user|assistant)$/i, '')}`
  }
  const sessionId = typeof memory.metadata?.sessionId === 'string' ? memory.metadata.sessionId.trim() : ''
  return sessionId ? `session:${sessionId}` : undefined
}

function normalizeLegacyConversation(
  memory: EpisodicMemory & { path: string },
): EpisodicMemory & { path: string } {
  if (memory.type !== 'conversation' || memory.metadata?.role || memory.response?.trim()) return memory

  const separator = /(?:\r?\n){1,2}(?:Assistant|AI|MetaHuman):\s*/i
  const match = separator.exec(memory.content)
  if (!match || match.index <= 0) return memory

  const user = cleanRolePrefix(memory.content.slice(0, match.index), 'user')
  const assistant = memory.content.slice(match.index + match[0].length).trim()
  if (!user || !assistant) return memory
  return { ...memory, content: user, response: assistant }
}

function pairMode(
  user: EpisodicMemory,
  assistant: EpisodicMemory,
): string | undefined {
  const userMode = user.metadata?.cognitiveMode
  const assistantMode = assistant.metadata?.cognitiveMode
  if (userMode && assistantMode && userMode !== assistantMode) {
    throw new Error(`Conversation pair ${user.id}/${assistant.id} has conflicting cognitive modes`)
  }
  return typeof userMode === 'string'
    ? userMode
    : typeof assistantMode === 'string'
      ? assistantMode
      : undefined
}

function isStandaloneAutonomousAssistant(memory: EpisodicMemory): boolean {
  const replyTo = typeof memory.metadata?.inReplyTo === 'string' ? memory.metadata.inReplyTo.trim() : ''
  if (memory.type !== 'conversation' || memory.metadata?.role !== 'assistant' || replyTo) return false
  const origin = memory.metadata?.origin
  const source = memory.metadata?.source
  return origin === 'body_event' || origin === 'autonomy' || source === 'autonomy'
}

function assembleStandaloneExecutionGroup(
  group: Array<EpisodicMemory & { path: string }>,
): EpisodicMemory & { path: string } {
  const nonProgress = group.filter(item => item.metadata?.progressUpdate !== true)
  const terminal = nonProgress.at(-1) ?? group.at(-1)!
  const subsumed = group.filter(item => item !== terminal)
  const mergedPaths = [...new Set([...sourcePaths(terminal), ...subsumed.flatMap(sourcePaths)])]
  const mergedIds = [...new Set([...sourceIds(terminal), ...subsumed.flatMap(sourceIds)])]
  const allHashes: Record<string, string> = Object.assign(
    {},
    ...subsumed.map(item => item.sourceHashes),
    terminal.sourceHashes,
  )
  const sourceHashes = Object.fromEntries(mergedIds.map(id => [id, allHashes[id]!]))
  return {
    ...terminal,
    content: terminal.metadata?.idempotencyKey ? terminal.content : cleanRolePrefix(terminal.content, 'assistant'),
    response: undefined,
    sourcePaths: mergedPaths,
    sourceMemoryIds: mergedIds,
    sourceHashes,
    tags: [...new Set([terminal, ...subsumed].flatMap(item => item.tags ?? []))],
  }
}

function pairConversation(
  user: EpisodicMemory & { path: string },
  assistant: EpisodicMemory & { path: string },
  subsumedAssistants: Array<EpisodicMemory & { path: string }> = [],
): EpisodicMemory & { path: string } {
  const userIds = sourceIds(user)
  const assistantIds = sourceIds(assistant)
  const subsumedIds = subsumedAssistants.flatMap(sourceIds)
  const mergedIds = [...new Set([...userIds, ...assistantIds, ...subsumedIds])]
  const pairId = `conversation-pair-${createHash('sha256')
    .update(`${userIds.join('\u0000')}\u0001${assistantIds.join('\u0000')}`)
    .digest('hex')
    .slice(0, 24)}`
  const cognitiveMode = pairMode(user, assistant)
  for (const subsumed of subsumedAssistants) {
    pairMode(user, subsumed)
  }
  const sessionId = user.metadata?.sessionId ?? assistant.metadata?.sessionId
  const allHashes: Record<string, string> = Object.assign(
    {},
    ...subsumedAssistants.map(item => item.sourceHashes),
    user.sourceHashes,
    assistant.sourceHashes,
  )
  const sourceHashes = Object.fromEntries(mergedIds.map(id => [id, allHashes[id]!]))
  const origin = assistant.metadata?.origin ?? user.metadata?.origin
  const body = assistant.metadata?.body ?? user.metadata?.body

  return {
    id: pairId,
    timestamp: user.timestamp,
    content: user.metadata?.idempotencyKey ? user.content : cleanRolePrefix(user.content, 'user'),
    response: assistant.metadata?.idempotencyKey ? assistant.content : cleanRolePrefix(assistant.content, 'assistant'),
    type: 'conversation',
    path: user.path,
    sourcePaths: [...new Set([...sourcePaths(user), ...sourcePaths(assistant), ...subsumedAssistants.flatMap(sourcePaths)])],
    sourceMemoryIds: mergedIds,
    sourceHashes,
    tags: [...new Set([...(user.tags ?? []), ...(assistant.tags ?? []), ...subsumedAssistants.flatMap(item => item.tags ?? [])])],
    metadata: {
      ...(user.metadata ?? {}),
      ...(cognitiveMode ? { cognitiveMode } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(assistant.metadata?.objectiveStatus !== undefined ? { objectiveStatus: assistant.metadata.objectiveStatus } : {}),
      ...(assistant.metadata?.embodiedTurn !== undefined ? { embodiedTurn: assistant.metadata.embodiedTurn } : {}),
      ...(assistant.metadata?.terminalReply !== undefined ? { terminalReply: assistant.metadata.terminalReply } : {}),
      ...(assistant.metadata?.progressUpdate !== undefined ? { progressUpdate: assistant.metadata.progressUpdate } : {}),
      pairedRoles: ['user', 'assistant'],
      ...(assistant.metadata?.reinforcementSignal !== undefined
        ? { reinforcementSignal: assistant.metadata.reinforcementSignal } : {}),
    },
  }
}

/**
 * Convert the canonical per-message conversation store into review units.
 * Role-tagged conversation records are held until the matching assistant reply
 * exists; legacy combined conversations and non-conversation memories remain
 * one source unit each.
 */
export function assembleCuratorSources(
  sources: Array<EpisodicMemory & { path: string }>,
): CuratorSourceAssembly {
  const memories: Array<EpisodicMemory & { path: string }> = []
  const deferredPaths: string[] = []
  const errors: string[] = []
  const tryPairConversation = (
    user: EpisodicMemory & { path: string },
    assistant: EpisodicMemory & { path: string },
    subsumedAssistants: Array<EpisodicMemory & { path: string }> = [],
  ) => {
    try {
      memories.push(pairConversation(user, assistant, subsumedAssistants))
    } catch (error) {
      errors.push((error as Error).message)
      deferredPaths.push(...sourcePaths(user), ...sourcePaths(assistant), ...subsumedAssistants.flatMap(sourcePaths))
    }
  }
  const explicitReplies = new Set(sources.flatMap(source =>
    source.type === 'conversation' && source.metadata?.role === 'assistant'
      && typeof source.metadata.inReplyTo === 'string' && source.metadata.inReplyTo.trim()
      ? [source.metadata.inReplyTo.trim()] : []))
  const conversations = new Map<string, Array<EpisodicMemory & { path: string }>>()
  const autonomousGroups = new Map<string, Array<EpisodicMemory & { path: string }>>()
  const ordered = [...sources].sort((left, right) => {
    const time = Date.parse(left.timestamp) - Date.parse(right.timestamp)
    return time || left.path.localeCompare(right.path)
  })

  for (const original of ordered) {
    const source = { ...original, sourceHashes: original.sourceHashes ?? { [original.id]: episodicSourceHash(original) } }
    const role = source.metadata?.role
    if (source.type !== 'conversation' || (role !== 'user' && role !== 'assistant')) {
      memories.push(normalizeLegacyConversation(source))
      continue
    }
    if (isStandaloneAutonomousAssistant(source)) {
      const execId = typeof source.metadata?.executionId === 'string' && source.metadata.executionId.trim()
        ? `exec:${source.metadata.executionId.trim()}`
        : `single:${source.id}`
      const group = autonomousGroups.get(execId) ?? []
      group.push(source)
      autonomousGroups.set(execId, group)
      continue
    }

    const key = conversationKey(source, explicitReplies)
    if (!key) {
      deferredPaths.push(...sourcePaths(source))
      continue
    }
    const group = conversations.get(key) ?? []
    group.push(source)
    conversations.set(key, group)
  }

  for (const group of autonomousGroups.values()) {
    memories.push(assembleStandaloneExecutionGroup(group))
  }

  for (const [key, group] of conversations) {
    if (key.startsWith('reply:')) {
      const users = group.filter(source => source.metadata?.role === 'user')
      const assistants = group.filter(source => source.metadata?.role === 'assistant')
      if (users.length !== 1) {
        deferredPaths.push(...group.flatMap(sourcePaths))
        continue
      }
      const user = users[0]!
      const validAssistants: Array<EpisodicMemory & { path: string }> = []
      for (const assistant of assistants) {
        if (Date.parse(user.timestamp) <= Date.parse(assistant.timestamp)) {
          validAssistants.push(assistant)
        } else {
          deferredPaths.push(...sourcePaths(assistant))
        }
      }
      const nonProgress = validAssistants.filter(assistant => assistant.metadata?.progressUpdate !== true)
      const progress = validAssistants.filter(assistant => assistant.metadata?.progressUpdate === true)
      if (nonProgress.length > 0) {
        for (let idx = 0; idx < nonProgress.length; idx++) {
          const subsumed = idx === nonProgress.length - 1 ? progress : []
          tryPairConversation(user, nonProgress[idx]!, subsumed)
        }
      } else if (progress.length > 0) {
        tryPairConversation(user, progress.at(-1)!, progress.slice(0, -1))
      } else {
        deferredPaths.push(...sourcePaths(user))
      }
      continue
    }
    if (key.startsWith('turn:')) {
      const users = group.filter(source => source.metadata?.role === 'user')
      const assistants = group.filter(source => source.metadata?.role === 'assistant')
      if (users.length === 1 && assistants.length === 1
          && Date.parse(users[0]!.timestamp) <= Date.parse(assistants[0]!.timestamp)) {
        tryPairConversation(users[0]!, assistants[0]!)
      } else deferredPaths.push(...group.flatMap(sourcePaths))
      continue
    }
    let pending: (EpisodicMemory & { path: string }) | undefined
    for (const source of group) {
      if (source.metadata?.role === 'user') {
        if (pending) deferredPaths.push(...sourcePaths(pending))
        pending = source
      } else if (pending && Date.parse(pending.timestamp) < Date.parse(source.timestamp)) {
        tryPairConversation(pending, source)
        pending = undefined
      } else deferredPaths.push(...sourcePaths(source))
    }
    if (pending) deferredPaths.push(...sourcePaths(pending))
  }
  memories.sort((left, right) => {
    const time = Date.parse(left.timestamp) - Date.parse(right.timestamp)
    return time || left.path.localeCompare(right.path)
  })
  return { memories, deferredPaths: [...new Set(deferredPaths)], errors }
}
