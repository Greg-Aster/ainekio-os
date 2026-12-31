/**
 * Shared graph runtime helpers.
 *
 * This module keeps graph runners thin without changing graph execution
 * semantics. Missing executors remain report-only here; executeGraph still
 * owns runtime behavior.
 */

import fs from 'node:fs'
import path from 'node:path'
import { resolveGraphExecutionMode, type ResponseEntryReference } from './cognitive-graph-contract.js'
import type { SvelteFlowGraph, SvelteFlowNode } from './cognitive-graph-schema.js'
import {
  executeGraph,
  getGraphOutput,
  readOutputPath,
  type ExecutionEventHandler,
  type GraphExecutionState,
} from './graph-executor.js'
import { getNodeExecutor } from '../nodes/index.js'
import { ROOT } from '../storage/path-builder.js'
import type { DurableGraphOptions } from '../durable-execution/graph-contract.js'
import { runDurableGraph } from '../durable-execution/runtime.js'
import { openExecutionStore } from '../durable-execution/storage.js'
import { runReasoningTurn } from '../reasoning-loop/run-reasoning-turn.js'

export interface GraphRunParams {
  graph: SvelteFlowGraph;
  context: Record<string, any>;
  eventHandler?: ExecutionEventHandler;
  signal?: AbortSignal;
  execution?: DurableGraphOptions;
  executionId?: string;
  resumeEventId?: string;
  /** Set false for stateless 1-pass enrichers that do not require durable checkpoints. */
  durable?: boolean;
}

export { loadGraphFile, type CachedGraphEntry } from './graph-streaming.js'

export interface FailedGraphNode {
  nodeId: string;
  error: string;
}

export interface MissingExecutorInfo {
  nodeId: string;
  nodeType: string;
  label?: string;
}

export interface SkippedGraphNode {
  nodeId: string;
  reason: string;
}

export class AsyncEventQueue {
  private queue: string[] = []
  private resolvers: Array<(value: IteratorResult<string>) => void> = []
  private done = false

  push(event: string): void {
    if (this.done) return

    if (this.resolvers.length > 0) {
      const resolver = this.resolvers.shift()!
      resolver({ value: event, done: false })
    } else {
      this.queue.push(event)
    }
  }

  finish(): void {
    this.done = true
    while (this.resolvers.length > 0) {
      const resolver = this.resolvers.shift()!
      resolver({ value: undefined as any, done: true })
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    while (true) {
      if (this.queue.length > 0) {
        yield this.queue.shift()!
      } else if (this.done) {
        return
      } else {
        const event = await new Promise<IteratorResult<string>>(resolve => {
          this.resolvers.push(resolve)
        })
        if (event.done) return
        yield event.value
      }
    }
  }
}

export function sseData(type: string, data: any): string {
  return `data: ${JSON.stringify({ type, data })}\n\n`
}

export function namedSse(event: string, data: any): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

export async function runGraph(params: GraphRunParams): Promise<GraphExecutionState> {
  if (resolveGraphExecutionMode(params.graph.scheduler) === 'capability-loop') {
    return runReasoningTurn(params)
  }
  if (params.execution) {
    return executeGraph(params.graph, params.context, params.eventHandler, params.signal, params.execution)
  }
  if (params.durable === false) {
    if (params.executionId || params.resumeEventId) {
      throw new Error('Non-durable graph execution cannot specify executionId or resumeEventId')
    }
    return executeGraph(params.graph, params.context, params.eventHandler, params.signal)
  }
  return runDurableGraph(params)
}

export function extractGraphOutput(graphState: GraphExecutionState): Record<string, any> | null {
  return getGraphOutput(graphState)
}

function extractWorkflowCallResponseEntryId(outputs: Record<string, any> | undefined): string | undefined {
  const direct = outputs?.responseEntry
  if (direct && typeof direct === 'object') {
    if (direct.mode === 'conversation' && typeof direct.id === 'string' && direct.id) {
      return direct.id
    }
    return undefined
  }
  const nodeOutputs = outputs?.nodeOutputs
  if (!nodeOutputs || typeof nodeOutputs !== 'object' || Array.isArray(nodeOutputs)) return undefined
  const ids: string[] = []
  for (const childOut of Object.values(nodeOutputs)) {
    if (!childOut || typeof childOut !== 'object' || (childOut as Record<string, unknown>).persisted !== true) continue
    const bufferPath = typeof (childOut as Record<string, unknown>).bufferPath === 'string'
      ? String((childOut as Record<string, unknown>).bufferPath)
      : ''
    if (bufferPath.endsWith('-terminal.json')) continue
    const rawEntries = (childOut as Record<string, unknown>).entries
    const entries = Array.isArray(rawEntries)
      ? rawEntries.filter((entry: { role?: string }) => entry?.role === 'assistant')
      : []
    if (entries.length !== 1 || typeof entries[0]?.meta?.idempotencyKey !== 'string' || !entries[0].meta.idempotencyKey) {
      continue
    }
    ids.push(entries[0].meta.idempotencyKey)
  }
  return ids.length === 1 ? ids[0] : undefined
}

/** Identify a saved response only when its actual output wiring proves the association. */
export function findResponseEntryReference(
  graph: SvelteFlowGraph,
  state: GraphExecutionState,
  output: Record<string, any> | null,
  outputPort: 'output' | 'response',
): ResponseEntryReference | undefined {
  if (resolveGraphExecutionMode(graph.scheduler) === 'capability-loop') {
    const directEntry = output?.responseEntry
    if (
      directEntry
      && typeof directEntry === 'object'
      && (directEntry.mode === 'conversation' || directEntry.mode === 'inner')
      && typeof directEntry.id === 'string'
      && directEntry.id
    ) {
      return { mode: directEntry.mode, id: directEntry.id }
    }
  }
  const selected = [...state.nodes].filter(([, node]) => node.status === 'completed' && node.outputs === output)
  if (selected.length !== 1) return undefined
  const passthrough: Record<string, { outputs: readonly string[]; input: string }> = {
    stream_writer: { outputs: ['output', 'response'], input: 'response' },
    thinking_stripper: { outputs: ['stripped', 'content', 'response'], input: 'response' },
    response_action_router: { outputs: ['response'], input: 'response' },
    response_context_writer: { outputs: ['response'], input: 'response' },
    conversation_buffer: { outputs: ['response'], input: 'response' },
    memory_capture: { outputs: ['passthrough'], input: 'passthrough' },
  }
  const hasNonNullOutput = (outputs: Record<string, any> | undefined, handle: string): boolean => {
    if (!outputs) return false
    const resolved = readOutputPath(outputs, handle)
    return resolved.found && resolved.value != null
  }
  const origin = (nodeId: string, port: string): string | undefined => {
    const visited = new Set<string>()
    while (true) {
      const key = JSON.stringify([nodeId, port])
      const node = state.nodes.get(nodeId)
      if (visited.has(key) || node?.status !== 'completed' || !hasNonNullOutput(node.outputs, port)) return undefined
      visited.add(key)
      const type = node.definition?.type || ''
      const spec = Object.hasOwn(passthrough, type) ? passthrough[type] : undefined
      if (!spec?.outputs.includes(port)) return key
      if (type === 'conversation_buffer' && node.inputs?.entry?.role === 'assistant') return key
      if (!node.inputs || !Object.hasOwn(node.inputs, spec.input)) return undefined
      const incoming = graph.edges.filter(edge => {
        if (edge.target !== nodeId || edge.targetHandle !== spec.input) return false
        const source = state.nodes.get(edge.source)
        return source?.status === 'completed' && Boolean(edge.sourceHandle) && hasNonNullOutput(source.outputs, edge.sourceHandle)
      })
      // A Buffer may receive an explicit typed entry instead of a response input.
      if (type === 'conversation_buffer' && incoming.length === 0) return key
      if (incoming.length !== 1 || !incoming[0].sourceHandle) return undefined
      nodeId = incoming[0].source
      port = incoming[0].sourceHandle
    }
  }
  const selectedNodeId = selected[0][0]
  const selectedOrigin = origin(selectedNodeId, outputPort)
  if (!selectedOrigin) return undefined
  const [selectedOriginNodeId] = JSON.parse(selectedOrigin) as [string, string]
  const candidates: string[] = []
  for (const [nodeId, node] of state.nodes) {
    if (node.definition?.type !== 'conversation_buffer' || node.status !== 'completed' || node.outputs?.persisted !== true) continue
    if (graph.nodes.find(entry => entry.id === nodeId)?.data?.properties?.mode === 'terminal') continue
    if (origin(nodeId, 'response') !== selectedOrigin) continue
    const entries = Array.isArray(node.outputs.entries)
      ? node.outputs.entries.filter((entry: { role?: string }) => entry.role === 'assistant') : []
    if (entries?.length !== 1 || typeof entries[0].meta?.idempotencyKey !== 'string' || !entries[0].meta.idempotencyKey) continue
    candidates.push(entries[0].meta.idempotencyKey)
  }

  const isWorkflowCallFedFromSelected = (workflowNodeId: string): boolean => {
    if (workflowNodeId === selectedNodeId || workflowNodeId === selectedOriginNodeId) return true
    const workflowNode = state.nodes.get(workflowNodeId)
    if (!workflowNode?.inputs) return false

    const queue: Array<{ nodeId: string; targetHandles: readonly string[] }> = [
      { nodeId: workflowNodeId, targetHandles: ['context', 'invocation'] },
    ]
    const visited = new Set<string>()

    while (queue.length > 0) {
      const current = queue.shift()!
      const visitKey = `${current.nodeId}:${current.targetHandles.join(',')}`
      if (visited.has(visitKey)) continue
      visited.add(visitKey)

      const targetNode = state.nodes.get(current.nodeId)
      if (!targetNode?.inputs) continue

      for (const edge of graph.edges) {
        if (edge.target !== current.nodeId) continue
        if (!edge.targetHandle || !current.targetHandles.includes(edge.targetHandle)) continue
        if (!Object.hasOwn(targetNode.inputs, edge.targetHandle)) continue
        const source = state.nodes.get(edge.source)
        if (source?.status !== 'completed' || !edge.sourceHandle || !hasNonNullOutput(source.outputs, edge.sourceHandle)) continue

        if (edge.source === selectedNodeId || edge.source === selectedOriginNodeId) return true
        if (origin(edge.source, edge.sourceHandle) === selectedOrigin) return true

        const sourceType = source.definition?.type || ''
        const sourceSpec = Object.hasOwn(passthrough, sourceType) ? passthrough[sourceType] : undefined
        if (sourceType === 'embodied_tool_wait') {
          queue.push({ nodeId: edge.source, targetHandles: ['dispatchState'] })
        } else if (sourceType === 'embodied_tool_dispatch') {
          queue.push({ nodeId: edge.source, targetHandles: ['response', 'oneShotResponse'] })
        } else if (sourceSpec?.outputs.includes(edge.sourceHandle)) {
          queue.push({ nodeId: edge.source, targetHandles: [sourceSpec.input] })
        }
      }
    }
    return false
  }

  for (const [nodeId, node] of state.nodes) {
    if (node.definition?.type !== 'workflow_call' || node.status !== 'completed') continue
    if (!isWorkflowCallFedFromSelected(nodeId)) continue
    const entryId = extractWorkflowCallResponseEntryId(node.outputs)
    if (!entryId) continue
    candidates.push(entryId)
  }

  return candidates.length === 1 ? { mode: 'conversation', id: candidates[0] } : undefined
}

export function collectNodeOutputs(graphState: GraphExecutionState): Record<string, any> {
  const nodeOutputs: Record<string, any> = {}
  graphState.nodes.forEach((nodeState, nodeId) => {
    if (nodeState.outputs) {
      nodeOutputs[nodeId] = nodeState.outputs
    }
  })
  return nodeOutputs
}

/**
 * Return the completed output for exactly one graph node type.
 *
 * Graph files are editable, so callers must not couple behavior to visual node
 * ids. The node type is the executable contract shared by the graph and its
 * owner. Ambiguous, missing, failed, or output-less matches are contract
 * failures rather than empty-output fallbacks.
 */
export function requireGraphNodeOutput(
  graphState: GraphExecutionState,
  nodeType: string,
): Record<string, any> {
  const matches = [...graphState.nodes.values()]
    .filter(node => node.definition?.type === nodeType)

  if (matches.length !== 1) {
    throw new Error(
      `Graph contract requires exactly one ${nodeType} node; found ${matches.length}`,
    )
  }

  const [match] = matches
  if (match.status !== 'completed') {
    throw new Error(`Graph node ${nodeType} ended with status ${match.status}`)
  }
  if (!match.outputs) {
    throw new Error(`Graph node ${nodeType} produced no outputs`)
  }

  return match.outputs
}

export function listExecutedNodes(graphState: GraphExecutionState): string[] {
  return [...graphState.nodes.entries()]
    .filter(([, nodeState]) => nodeState.status === 'completed' || nodeState.status === 'failed')
    .map(([nodeId]) => nodeId)
}

export function listSkippedNodes(graphState: GraphExecutionState): SkippedGraphNode[] {
  return [...graphState.nodes.entries()]
    .filter(([, nodeState]) => nodeState.status === 'skipped')
    .map(([nodeId, nodeState]) => ({
      nodeId,
      reason: nodeState.skipReason || 'Node was not activated',
    }))
}

export function listFailedNodes(graphState: GraphExecutionState): FailedGraphNode[] {
  const failedNodes: FailedGraphNode[] = []
  graphState.nodes.forEach((nodeState, nodeId) => {
    if (nodeState.status === 'failed') {
      failedNodes.push({
        nodeId,
        error: nodeState.error?.message || 'Unknown error',
      })
    }
  })
  return failedNodes
}

export function getFirstFailedNode(graphState: GraphExecutionState): FailedGraphNode | null {
  return listFailedNodes(graphState)[0] ?? null
}

export function extractQueuedTTSOutput(graphState: GraphExecutionState): {
  text: string;
  itemId?: string;
  mode?: 'conversation' | 'inner';
  source?: string;
} | null {
  let latest: { text: string; itemId?: string; mode?: 'conversation' | 'inner'; source?: string } | null = null

  for (const [, nodeState] of graphState.nodes) {
    if (nodeState.status !== 'completed' || !nodeState.outputs) continue

    const outputs = nodeState.outputs
    if (outputs.queued === true && typeof outputs.text === 'string' && outputs.text.trim()) {
      latest = {
        text: outputs.text.trim(),
        itemId: typeof outputs.itemId === 'string' ? outputs.itemId : undefined,
        mode: outputs.conversationQueued ? 'conversation' : outputs.innerQueued ? 'inner' : undefined,
        source: nodeState.definition?.type,
      }
    }
  }

  return latest
}

export function getGraphNodeType(node: SvelteFlowNode): string {
  return node.data?.nodeType || node.type || node.id
}

export function findMissingExecutors(graph: SvelteFlowGraph): MissingExecutorInfo[] {
  const missing: MissingExecutorInfo[] = []

  for (const node of graph.nodes) {
    const nodeType = getGraphNodeType(node)
    if (!getNodeExecutor(nodeType)) {
      missing.push({
        nodeId: node.id,
        nodeType,
        label: node.data?.label,
      })
    }
  }

  return missing
}

export function cognitiveGraphPath(fileName: string): string {
  if (
    typeof fileName !== 'string'
    || !fileName.trim()
    || fileName.includes('\0')
    || fileName.includes('/')
    || fileName.includes('\\')
    || fileName.includes('..')
    || !/^[a-z0-9._-]+$/i.test(fileName)
  ) {
    throw new Error(`Invalid cognitive graph filename: ${String(fileName)}`)
  }
  const graphsDir = path.resolve(ROOT, 'etc', 'cognitive-graphs')
  const resolved = path.resolve(graphsDir, fileName)
  const rel = path.relative(graphsDir, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Cognitive graph path escapes cognitive-graphs directory: ${fileName}`)
  }
  if (fs.existsSync(graphsDir)) {
    const realGraphsDir = fs.realpathSync(graphsDir)
    let linkStat: fs.Stats | undefined
    try {
      linkStat = fs.lstatSync(resolved)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }
    if (linkStat) {
      let realTarget: string
      try {
        realTarget = fs.realpathSync(resolved)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' && linkStat.isSymbolicLink()) {
          const linkDest = path.resolve(path.dirname(resolved), fs.readlinkSync(resolved))
          const destRel = path.relative(realGraphsDir, linkDest)
          if (!destRel || destRel.startsWith('..') || path.isAbsolute(destRel)) {
            throw new Error(`Cognitive graph symlink escapes cognitive-graphs directory: ${fileName}`)
          }
          return resolved
        }
        throw error
      }
      const realRel = path.relative(realGraphsDir, realTarget)
      if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new Error(`Cognitive graph symlink escapes cognitive-graphs directory: ${fileName}`)
      }
    }
  }
  return resolved
}

const MAX_RETRYABLE_DURABLE_ADMISSION_ATTEMPTS = 100

function durableAdmissionAttemptKey(baseKey: string, attempt: number): string {
  return attempt === 1 ? baseKey : `${baseKey}:attempt:${attempt}`
}

function isTerminalRetryableStatus(status: string | undefined): boolean {
  return status === 'failed' || status === 'cancelled'
}

export function resolveRetryableDurableAdmissionKey(
  username: string,
  baseKey: string,
  maxAttempts = MAX_RETRYABLE_DURABLE_ADMISSION_ATTEMPTS,
): string {
  const store = openExecutionStore(username)
  try {
    const cap = Number.isInteger(maxAttempts) && maxAttempts >= 1
      ? maxAttempts
      : MAX_RETRYABLE_DURABLE_ADMISSION_ATTEMPTS
    for (let attempt = 1; attempt <= cap; attempt++) {
      const candidateKey = durableAdmissionAttemptKey(baseKey, attempt)
      const admittedId = store.admittedExecutionId(username, candidateKey)
      if (!admittedId) return candidateKey
      const status = store.find(admittedId)?.status
      if (!isTerminalRetryableStatus(status)) return candidateKey
    }
    throw new Error(`Durable admission key ${baseKey} exceeded ${cap} terminal attempts`)
  } finally {
    store.close()
  }
}

export function hasDurableExecution(username: string, executionId: string): boolean {
  const store = openExecutionStore(username)
  try {
    return Boolean(store.find(executionId))
  } finally {
    store.close()
  }
}

export function isDurableExecutionCompleted(username: string, executionId: string): boolean {
  const store = openExecutionStore(username)
  try {
    const direct = store.find(executionId)
    if (direct) return direct.status === 'completed'
    for (let attempt = 1; attempt <= MAX_RETRYABLE_DURABLE_ADMISSION_ATTEMPTS; attempt++) {
      const candidateKey = durableAdmissionAttemptKey(executionId, attempt)
      const admittedId = store.admittedExecutionId(username, candidateKey)
      if (!admittedId) return false
      const status = store.find(admittedId)?.status
      if (status === 'completed') return true
      if (!isTerminalRetryableStatus(status)) return false
    }
    return false
  } finally {
    store.close()
  }
}
