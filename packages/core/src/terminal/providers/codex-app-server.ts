import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import {
  DEFAULT_PROVIDER_IMAGE_POLICY,
  parseProviderImageDataUrl,
  type ProviderMessage,
} from '../../providers/types.js'
import type { EscalationOptions } from '../../models/escalation-backend.js'
import type { BigBrotherCLIInvocation, ParsedBigBrotherEvent } from './cli.js'

interface CodexItem {
  id: string
  type: string
  text?: string
  phase?: string | null
  summary?: string[]
  command?: string
  aggregatedOutput?: string | null
  exitCode?: number | null
}
interface CodexNotification {
  threadId?: string
  turnId?: string
  delta?: string
  itemId?: string
  item?: CodexItem
  turn?: { id: string; status: string; error?: { message: string } | null; items?: CodexItem[] }
  error?: { message: string }
  willRetry?: boolean
}
interface RpcMessage {
  id?: number | string
  method?: string
  params?: CodexNotification
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parts(message: ProviderMessage) {
  if (message.content == null) return []
  return typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content
}

function buildInjectedMessageItem(message: ProviderMessage) {
  const textType = message.role === 'assistant' ? 'output_text' : 'input_text'
  const content: Array<Record<string, unknown>> = []
  const toolMeta = message.role === 'tool'
    ? [message.name, message.tool_call_id ? `id=${message.tool_call_id}` : ''].filter(Boolean).join(' ')
    : ''
  const toolPrefix = message.role === 'tool'
    ? (toolMeta ? `[Tool (${toolMeta})]: ` : '[Tool]: ')
    : ''
  let toolPrefixApplied = false

  for (const part of parts(message)) {
    if (part.type === 'text') {
      const text = toolPrefix && !toolPrefixApplied ? `${toolPrefix}${part.text}` : part.text
      toolPrefixApplied = true
      content.push({ type: textType, text })
    } else if (part.type === 'image_url') {
      const parsed = parseProviderImageDataUrl(part.image_url?.url, DEFAULT_PROVIDER_IMAGE_POLICY)
      if (toolPrefix && !toolPrefixApplied) {
        content.push({ type: textType, text: toolPrefix.trim() })
        toolPrefixApplied = true
      }
      content.push({
        type: 'input_image',
        image_url: `data:${parsed.mimeType};base64,${parsed.base64}`,
        ...(part.image_url?.detail !== undefined ? { detail: part.image_url.detail } : {}),
      })
    }
  }

  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    const callsText = message.tool_calls
      .map(tc => `[Tool Call: ${tc.function.name} (id=${tc.id})]\n${tc.function.arguments}`)
      .join('\n')
    content.push({ type: textType, text: callsText })
  }

  if (message.role === 'tool' && !toolPrefixApplied) {
    content.push({ type: textType, text: toolPrefix.trim() })
  }

  return {
    type: 'message',
    role: message.role,
    content,
  }
}

/** One native model turn inside the existing terminal process and cleanup owner. */
export async function runCodexModelTurn(
  child: ChildProcessWithoutNullStreams,
  request: NonNullable<EscalationOptions['modelRequest']>,
  settings: NonNullable<BigBrotherCLIInvocation['appServer']>,
  cwd: string,
  emit: (event: ParsedBigBrotherEvent) => Promise<void>,
): Promise<string> {
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  let sequence = 0
  let threadId: string | undefined
  let turnId: string | undefined
  let turnStartRpcId: number | undefined
  let turnRequested = false
  let finished = false
  let protocolError: Error | undefined
  const bufferedNotifications: Array<{ method: string; event: CodexNotification }> = []
  const streamedItems = new Set<string>()
  const finalMessages = new Map<string, string>()
  let resolveTurn!: () => void
  let rejectTurn!: (error: Error) => void
  const completion = new Promise<void>((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject })
  // A protocol failure can arrive before the turn has been admitted.
  completion.catch(() => {})
  const fail = (error: Error) => {
    protocolError ||= error
    for (const wait of pending.values()) wait.reject(error)
    pending.clear()
    rejectTurn(error)
  }
  const onInputError = (error: Error) => fail(error)
  child.stdin.on('error', onInputError)
  const send = (value: unknown) => child.stdin.write(`${JSON.stringify(value)}\n`)
  const call = <T>(method: string, params: unknown, onId?: (id: number) => void): Promise<T> => new Promise((resolve, reject) => {
    if (protocolError) { reject(protocolError); return }
    const id = ++sequence
    onId?.(id)
    pending.set(id, { resolve: value => resolve(value as T), reject })
    send({ id, method, params })
  })
  const collect = (item: CodexItem) => {
    if (item.type === 'agentMessage' && item.phase !== 'commentary' && typeof item.text === 'string') {
      finalMessages.set(item.id, item.text)
    }
  }
  const handleTurnNotification = async (method: string, event: CodexNotification): Promise<void> => {
    if (threadId && event.threadId && event.threadId !== threadId) return
    if (method === 'error' && event.error && !event.willRetry) {
      throw new Error(event.error.message || 'Codex app-server error')
    }
    if (!turnRequested) return
    if (event.turnId && event.turnId !== turnId) return
    if (method === 'item/agentMessage/delta' && typeof event.delta === 'string') {
      if (event.itemId) streamedItems.add(event.itemId)
      await emit({ displayLines: [event.delta], isDelta: true, reasoningSteps: [] })
    } else if (method === 'item/completed' && event.item) {
      const item = event.item
      collect(item)
      if (item.type === 'agentMessage' && typeof item.text === 'string' && !streamedItems.has(item.id)) {
        await emit({ displayLines: [item.text], reasoningSteps: [] })
      } else if (item.type === 'reasoning') {
        const summaries = (item.summary || []).filter(s => typeof s === 'string' && s.length > 0)
        await emit({
          displayLines: summaries.map(summary => `💭 ${summary}`),
          reasoningSteps: summaries.map(content => ({ type: 'thought', content, timestamp: new Date().toISOString() })),
        })
      } else if (item.type === 'commandExecution') {
        await emit({
          displayLines: [item.command, item.aggregatedOutput].filter((value): value is string => typeof value === 'string'),
          reasoningSteps: [{
            type: 'tool_use',
            content: item.command || '',
            toolName: 'shell',
            timestamp: new Date().toISOString(),
            success: item.exitCode === 0,
          }],
        })
      }
    } else if (method === 'turn/completed' && event.turn) {
      if (event.turn.id !== turnId) return
      if (event.turn.status !== 'completed') {
        throw new Error(event.turn.error?.message || `Codex turn ${event.turn.status}`)
      }
      for (const item of event.turn.items || []) collect(item)
      finished = true
      resolveTurn()
    }
  }
  const flushBufferedNotifications = async (): Promise<void> => {
    if (!turnId || bufferedNotifications.length === 0) return
    const queued = bufferedNotifications.splice(0)
    for (const entry of queued) {
      await handleTurnNotification(entry.method, entry.event)
    }
  }
  const input = (async () => {
    try {
      for await (const line of reader) {
        if (!line.trim()) continue
        const parsed: unknown = JSON.parse(line)
        if (!isPlainObject(parsed)) {
          throw new Error('Codex app-server emitted a non-object JSON-RPC message')
        }
        const message = parsed as RpcMessage
        if (message.id !== undefined && !message.method) {
          const waiting = typeof message.id === 'number' ? pending.get(message.id) : undefined
          if (!waiting) continue
          pending.delete(message.id as number)
          if (message.error) {
            const errCode = isPlainObject(message.error) ? message.error.code : 'unknown'
            const errMsg = isPlainObject(message.error) && typeof message.error.message === 'string'
              ? message.error.message
              : String(message.error)
            waiting.reject(new Error(`Codex ${errCode}: ${errMsg}`))
          } else {
            if (message.id === turnStartRpcId && !turnId && isPlainObject(message.result) && isPlainObject(message.result.turn) && typeof message.result.turn.id === 'string') {
              turnId = message.result.turn.id
              await flushBufferedNotifications()
            }
            waiting.resolve(message.result)
          }
          continue
        }
        if (message.id !== undefined && message.method) {
          throw new Error(`Codex requested ${message.method}, which requires an interactive agent session`)
        }
        const method = typeof message.method === 'string' ? message.method : ''
        const event = (isPlainObject(message.params) ? message.params : {}) as CodexNotification
        if (threadId && event.threadId && event.threadId !== threadId) continue
        if (method === 'error' && event.error && !event.willRetry) {
          throw new Error(event.error.message || 'Codex app-server error')
        }
        if (!turnRequested) continue
        if (method === 'turn/started' && event.turn && typeof event.turn.id === 'string') {
          turnId = event.turn.id
          await flushBufferedNotifications()
          continue
        }
        if (!turnId) {
          bufferedNotifications.push({ method, event })
          continue
        }
        await handleTurnNotification(method, event)
      }
      if (!finished) fail(new Error('Codex app-server exited before completing the model turn'))
    } catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
  })()
  try {
    // Validate and serialize all history items upfront before starting the thread/turn.
    const history = [...request.messages]
    const instructions: string[] = []
    // Only the leading textual system prefix becomes baseInstructions. Later
    // role-bearing messages and any image parts keep their exact history position.
    while (history[0]?.role === 'system' && parts(history[0]).every(part => part.type === 'text')) {
      instructions.push(parts(history.shift()!).map(part => part.type === 'text' ? part.text : '').join('\n'))
    }
    if (request.responseInstructions) instructions.push(request.responseInstructions)
    const injectedItems = history.map(buildInjectedMessageItem)

    await call('initialize', { clientInfo: { name: 'metahuman', version: '0.1.0' }, capabilities: { experimentalApi: true } })
    send({ method: 'initialized', params: {} })
    const started = await call<{ thread?: { id?: string } }>('thread/start', {
      model: settings.model, cwd: settings.cwd || cwd, ephemeral: settings.ephemeral,
      baseInstructions: instructions.join('\n\n'), developerInstructions: '',
    })
    if (!isPlainObject(started) || !isPlainObject(started.thread) || typeof started.thread.id !== 'string' || !started.thread.id) {
      throw new Error('Codex app-server did not return a valid thread id')
    }
    threadId = started.thread.id
    await emit({ threadId, displayLines: [], reasoningSteps: [] })
    if (injectedItems.length) {
      await call('thread/inject_items', { threadId, items: injectedItems })
    }
    turnRequested = true
    const turn = await call<{ turn?: { id?: string } }>('turn/start', {
      threadId,
      effort: settings.reasoning,
      input: [],
    }, id => { turnStartRpcId = id })
    if (!isPlainObject(turn) || !isPlainObject(turn.turn) || typeof turn.turn.id !== 'string' || !turn.turn.id) {
      throw new Error('Codex app-server did not return a valid turn id')
    }
    if (!turnId) {
      turnId = turn.turn.id
      await flushBufferedNotifications()
    }
    await completion
    if (finalMessages.size === 0) {
      throw new Error('Codex app-server completed without a final agent message')
    }
    const finalText = [...finalMessages.values()].join('\n')
    if (!finalText.trim()) {
      throw new Error('Codex app-server completed with an empty final agent message')
    }
    await emit({ finalText, displayLines: [], reasoningSteps: [] })
    return finalText
  } finally {
    reader.close()
    child.stdin.off('error', onInputError)
    await input
  }
}
