import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js'
import { executionDefinition } from '../durable-execution/graph-contract.js'
import { getNodeContractResolver } from '../durable-execution/runtime-hooks.js'
import type { ExecutionStore } from '../durable-execution/store.js'
import { openExecutionStore } from '../durable-execution/storage.js'
import type { StepExecutionSnapshot } from '../durable-execution/types.js'
import type { NodeExecutionState } from '../graph/graph-executor.js'
import { acquireLock, assertProfileMemoryAvailable } from '../system/locks.js'
import { renderPromptTemplate } from '../nodes/prompt-template.js'
import {
  parseEnvironmentIntentRouting,
  parseSlimTriageOutput,
  SLIM_TRIAGE_SYSTEM_HEADER,
  SLIM_TRIAGE_USER_PROMPT_TEMPLATE,
} from '../nodes/llm/orchestrator-llm.node.js'
import { isPlanningDelegation, validateEnvironmentSelectorOutput } from '../environment-interface/task-selection.js'
import { EMBODIED_NATIVE_TOOLS, EMBODIED_TOOL_NAMES } from '../environment-interface/tool-loop.js'
import { EXECUTION_OBSERVATION_ENCODING, executionEventContext, executionPayloadContext } from '../durable-execution/execution-context-helpers.js'
import {
  readFileSync as readProfileFile,
  resolvePath,
  resolveProfileRoot,
  storageClient,
  writeFileSync as writeProfileFile,
} from '../storage/storage-client.js'

export type EnvironmentTrainingSpecialist = 'intent' | 'task' | 'tool-loop'

export const CANONICAL_TOOL_LOOP_NAMES = [
  ...EMBODIED_TOOL_NAMES,
  'recall_memory',
] as const

const CANONICAL_TOOL_LOOP_SET = new Set<string>(CANONICAL_TOOL_LOOP_NAMES)
const TERMINAL_OBJECTIVE_STATUSES = new Set(['completed', 'parked', 'failed', 'await_user'])
const EXPLICIT_SERVO_RELEASE_RE = /\b(relax|release|disarm|power\s*(?:off|down)|turn\s*off)\b[\s\S]{0,40}\b(motors?|servos?)\b|\b(motors?|servos?)\b[\s\S]{0,40}\b(relax|release|disarm|power\s*(?:off|down)|turn\s*off)\b/i
const KIOSK_SELF_INTRO_RE = /\bhello\s*,?\s*i\s*(?:am|'m)\s+ainekio\b/i
const GPS_TEXT_LEAK_RE = /\bgps\b/i
const VISUALLY_SPOTTED_RE = /\bvisually\s+spotted\b/i
const STAGE_DIRECTION_SPEECH_RE = /(?<!\*)\*(?!\s|\*)([^*\n]*[A-Za-z][^*\n]*?)(?<!\s|\*)\*(?!\*)/
const VERIFIED_TOOL_LOOP_FILE = 'environment/verified-tool-loop.jsonl'

export interface ToolLoopToolCallRecord {
  id?: string
  type?: 'function'
  function: {
    name: string
    arguments: string | Record<string, unknown>
  }
}

export interface ToolLoopMessageRecord {
  role: 'system' | 'user' | 'assistant' | 'tool' | string
  content?: unknown
  reasoning_content?: string | null
  thinking?: string | null
  tool_calls?: ToolLoopToolCallRecord[]
  tool_call_id?: string
  name?: string
}

export interface ToolLoopTrajectoryReceipt {
  kind?: string
  toolName?: string
  toolCallId?: string
  status?: string
  actionId?: string
  payload?: Record<string, unknown>
  error?: string
}

export interface ToolLoopTrajectoryInput {
  executionId?: string
  recordedAt?: string
  messages: ToolLoopMessageRecord[]
  tools?: unknown[]
  receipts?: ToolLoopTrajectoryReceipt[]
  enableThinking?: boolean
  origin?: string
  metadata?: Record<string, unknown>
}

export interface ToolLoopTrajectoryOutcome {
  status: string
  error?: string | null
  cancelledByUser?: boolean
  emergencyAbort?: boolean
  terminalReply?: string | null
  terminalObjective?: {
    status?: string
    summary?: string
    speak_final?: string
  } | null
  receipts?: ToolLoopTrajectoryReceipt[]
}

export interface ToolLoopReceiptVerificationResult {
  verified: boolean
  reasons: string[]
  toolCallCount: number
  assistantTurnCount: number
  hasTerminalCommit: boolean
  hasTerminalReply: boolean
}

export interface VerifiedToolLoopEpisode {
  id: string
  executionId: string
  sourceDigest: string
  split: 'development'
  specialist: 'tool-loop'
  verified: true
  recordedAt: string
  enableThinking: boolean
  tools: unknown[]
  messages: ToolLoopMessageRecord[]
  receipts: ToolLoopTrajectoryReceipt[]
  metadata: {
    owner: 'environment-action-selector'
    specialist: 'tool-loop'
    source: 'live-verified-rest-em'
    executionId: string
    sourceDigest: string
    toolCallCount: number
    assistantTurnCount: number
    verifiedAt: string
  }
}

export interface ExtractVerifiedToolLoopOptions {
  store?: ExecutionStore
  trajectories?: Array<{
    trajectory: ToolLoopTrajectoryInput
    outcome: ToolLoopTrajectoryOutcome
  }>
  limit?: number
  persist?: boolean
}

export interface ExtractVerifiedToolLoopResult {
  filePath: string
  totalScanned: number
  verifiedCount: number
  addedCount: number
  rejectedCount: number
  deduplicatedCount: number
  episodes: VerifiedToolLoopEpisode[]
  rejections: Array<{ executionId: string; reasons: string[] }>
}

export interface EnvironmentTrainingCandidate {
  id: string
  sourceDigest: string
  specialist: EnvironmentTrainingSpecialist
  executionId: string
  checkpointNamespace: string
  nodeId: string
  graphHash: string
  recordedAt: string
  system: string
  user: string
  observedOutput: string
}

export interface EnvironmentTrainingReview {
  candidateId: string
  sourceDigest: string
  decision: 'accept' | 'correct' | 'reject' | 'defer'
  correctedOutput?: string
  reason: string
  reviewedAt: string
}

interface CandidateBank { version: 1; candidates: EnvironmentTrainingCandidate[] }
interface ReviewBank { version: 1; reviews: EnvironmentTrainingReview[] }

export interface EnvironmentTrainingProposal {
  candidateId: string
  sourceDigest: string
  verdict: 'correct' | 'incorrect' | 'uncertain'
  reason: string
  correctedOutput?: string
  createdAt: string
}

const BANK_FILE = 'environment-action-selector/rolling-bank.json'
const REVIEWS_FILE = 'environment-action-selector/reviews.json'
const CANDIDATE_DIRECTORY = 'environment-action-selector/candidates'

function isWithinRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep)
}

function bankLockName(username: string): string {
  return `env-training-bank-${createHash('sha256').update(username).digest('hex')}`
}

function assertEnvironmentTrainingStorageAvailable(username: string): string {
  const trimmed = typeof username === 'string' ? username.trim() : ''
  if (!trimmed) throw new Error('Training storage requires a profile')
  assertProfileMemoryAvailable(trimmed)
  const status = storageClient.status(trimmed)
  if (!status.available) {
    throw new Error(status.error || 'Training storage is unavailable')
  }
  const root = resolveProfileRoot(trimmed)
  if (!root.success || !root.profileRoot || root.usingFallback) {
    throw new Error(root.error || 'Training storage is unavailable or in read-only fallback mode')
  }
  return root.profileRoot
}

function assertContainedPathIfExists(targetPath: string, profileRoot: string, expectedType: 'file' | 'dir', label: string): string | null {
  let lstat: fs.Stats
  try {
    lstat = fs.lstatSync(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (lstat.isSymbolicLink() || (expectedType === 'file' ? !lstat.isFile() : !lstat.isDirectory())) {
    throw new Error(`${label} escapes its profile directory`)
  }
  const realRoot = fs.realpathSync(profileRoot)
  const realTarget = fs.realpathSync(targetPath)
  if (!isWithinRoot(realTarget, realRoot) || realTarget === realRoot) {
    throw new Error(`${label} escapes its profile directory`)
  }
  return realTarget
}

function proposalFile(bank: 'decision', candidateId: string): string {
  if (bank !== 'decision') throw new Error('Invalid training decision bank')
  if (!/^[a-f0-9]{32}$/.test(candidateId)) throw new Error('Invalid training decision identity')
  return `environment-action-selector/proposals/${candidateId}.json`
}

export function readEnvironmentTrainingProposal(username: string, bank: 'decision', candidateId: string): EnvironmentTrainingProposal | null {
  return readStored<EnvironmentTrainingProposal | null>(username, proposalFile(bank, candidateId), null)
}

export function saveEnvironmentTrainingProposal(username: string, bank: 'decision',
  proposal: Omit<EnvironmentTrainingProposal, 'createdAt'>): EnvironmentTrainingProposal {
  assertEnvironmentTrainingStorageAvailable(username)
  const file = proposalFile(bank, proposal.candidateId)
  const lock = acquireLock(bankLockName(username), { exitOnSignal: false })
  try {
    const candidate = readEnvironmentTrainingBank(username).candidates.find(value => value.id === proposal.candidateId)
    if (!candidate || candidate.sourceDigest !== proposal.sourceDigest) throw new Error('Training proposal source changed')
    if (!proposal.reason.trim()) throw new Error('Training proposal requires a reason')
    if (proposal.verdict === 'incorrect' && !proposal.correctedOutput?.trim()) throw new Error('Incorrect training proposal needs a corrected output')
    const saved = { ...proposal, createdAt: new Date().toISOString() }
    writeStored(username, file, saved)
    return saved
  } finally {
    lock.release()
  }
}

/** Evidence stays attached to its recorded execution and action identity. */
export function readEnvironmentTrainingEvidence(store: ExecutionStore, executionId: string,
  candidates: EnvironmentTrainingCandidate[] = []) {
  const execution = store.get(executionId)
  const orderedEvents = executionEventContext(store.events(executionId))
  const admitted = store.entryOrNull(executionId)?.context
  const originalInput = admitted ? executionPayloadContext(Object.fromEntries([
    'userMessage', 'userMessageEntry', 'event', 'bodyEventDecision', 'environmentObservation',
    'environmentObservationCurrent', 'robotOperatorContext',
  ].filter(key => Object.hasOwn(admitted, key)).map(key => [key, admitted[key]]))) : null
  const decisions = candidates.filter(candidate => candidate.executionId === executionId)
    .map(candidate => ({ id: candidate.id, sourceDigest: candidate.sourceDigest, executionId,
      recordedAt: candidate.recordedAt, observedOutput: candidate.observedOutput,
      specialist: candidate.specialist, nodeId: candidate.nodeId,
      checkpointNamespace: candidate.checkpointNamespace, graphHash: candidate.graphHash,
    })).sort((left, right) => left.recordedAt.localeCompare(right.recordedAt) || left.id.localeCompare(right.id))
  const events = orderedEvents.filter(event =>
    ['physical_result', 'action_accepted', 'work_result'].includes(event.kind))
    .map(event => {
      const payload = event.payload && typeof event.payload === 'object'
        ? event.payload as Record<string, unknown> : {}
      const workResult = payload.result && typeof payload.result === 'object'
        ? payload.result as Record<string, unknown> : null
      return { eventId: event.eventId, kind: event.kind, actionId: event.actionId,
        createdAt: new Date(event.createdAt).toISOString(),
        ...(event.kind === 'physical_result' ? { feedback: payload.feedback } : {}),
        ...(event.kind === 'work_result' ? { effectId: payload.effectId,
          state: workResult?.state, error: workResult?.error } : {}),
      }
    })
  const dispatches = store.dispatches(executionId).filter(value => value.actionId)
    .map(value => {
      const payload = value.payload && typeof value.payload === 'object'
        ? value.payload as Record<string, unknown> : {}
      const input = payload.input && typeof payload.input === 'object'
        ? payload.input as Record<string, unknown> : {}
      return { effectId: value.effectId, actionId: value.actionId, status: value.status,
        kind: value.kind, actionType: input.type,
        ...(typeof input.description === 'string' ? { description: input.description } : {}),
        ...(typeof input.direction === 'string' ? { direction: input.direction } : {}),
        sessionId: input.sessionId }
    })
  return { scope: 'same execution; action identity is recorded, but this list does not automatically attribute a result to one model decision',
    events, dispatches,
    trajectory: { executionId, status: execution.status, createdAt: new Date(execution.createdAt).toISOString(),
      updatedAt: new Date(execution.updatedAt).toISOString(), originalInput,
      task: executionPayloadContext(store.task(executionId)), observationEncoding: EXECUTION_OBSERVATION_ENCODING,
      events: orderedEvents, decisions },
  }
}

export function hasEnvironmentTrainingExecution(username: string, executionId: string): boolean {
  assertEnvironmentTrainingStorageAvailable(username)
  const store = openExecutionStore(username)
  try {
    const record = store.find(executionId)
    if (!record) return false
    if (record.username !== username) throw new Error('Execution belongs to another profile')
    return true
  } finally { store.close() }
}

export function readEnvironmentTrainingEvidenceForProfile(username: string, executionId: string,
  candidates: EnvironmentTrainingCandidate[] = []) {
  assertEnvironmentTrainingStorageAvailable(username)
  const store = openExecutionStore(username)
  try {
    if (store.get(executionId).username !== username) throw new Error('Execution belongs to another profile')
    return readEnvironmentTrainingEvidence(store, executionId, candidates)
  } finally { store.close() }
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function trainingFile(username: string, relativePath: string) {
  return { username, category: 'memory' as const, subcategory: 'training', relativePath }
}

function readStored<T>(username: string, relativePath: string, empty: T): T {
  const profileRoot = assertEnvironmentTrainingStorageAvailable(username)
  const request = trainingFile(username, relativePath)
  const resolved = resolvePath(request)
  if (!resolved.success || !resolved.path || resolved.usingFallback) {
    throw new Error(resolved.error || 'Training storage is unavailable')
  }
  assertContainedPathIfExists(resolved.path, profileRoot, 'file', `Training file ${relativePath}`)
  assertContainedPathIfExists(`${resolved.path}.enc`, profileRoot, 'file', `Training file ${relativePath}`)
  const result = readProfileFile({ ...request, encoding: 'utf8' })
  if (!result.success) {
    if (result.error?.startsWith('File not found:')) return empty
    throw new Error(result.error || 'Cannot read training data')
  }
  if (typeof result.data !== 'string') throw new Error('Cannot read training data')
  return JSON.parse(result.data) as T
}

function writeStored(username: string, relativePath: string, value: unknown): void {
  const profileRoot = assertEnvironmentTrainingStorageAvailable(username)
  const request = trainingFile(username, relativePath)
  const resolved = resolvePath(request)
  if (!resolved.success || !resolved.path || resolved.usingFallback) {
    throw new Error(resolved.error || 'Training storage is unavailable')
  }
  assertContainedPathIfExists(resolved.path, profileRoot, 'file', `Training file ${relativePath}`)
  assertContainedPathIfExists(`${resolved.path}.enc`, profileRoot, 'file', `Training file ${relativePath}`)
  const result = writeProfileFile({
    ...request,
    data: JSON.stringify(value),
    encoding: 'utf8',
    mode: 0o600,
  })
  if (!result.success) throw new Error(result.error || 'Cannot save training data')
}

export function readEnvironmentTrainingBank(username: string): CandidateBank {
  const profileRoot = assertEnvironmentTrainingStorageAvailable(username)
  const bank = readStored<CandidateBank>(username, BANK_FILE, { version: 1, candidates: [] })
  if (bank.version !== 1 || !Array.isArray(bank.candidates)) throw new Error('Invalid environment training bank')
  const directory = resolvePath(trainingFile(username, CANDIDATE_DIRECTORY))
  if (!directory.success || !directory.path || directory.usingFallback) {
    throw new Error(directory.error || 'Training storage is unavailable')
  }
  const candidates = new Map(bank.candidates.map(candidate => [candidate.id, candidate]))
  const realDirectory = assertContainedPathIfExists(directory.path, profileRoot, 'dir', 'Training candidate directory')
  if (realDirectory) {
    for (const entry of fs.readdirSync(realDirectory, { withFileTypes: true })) {
      if (!/^[a-f0-9]{32}\.json(?:\.enc)?$/.test(entry.name)) continue
      if (entry.isSymbolicLink() || !entry.isFile()) {
        throw new Error(`Training candidate ${entry.name} escapes its profile directory`)
      }
      const entryPath = path.join(realDirectory, entry.name)
      const realEntry = fs.realpathSync(entryPath)
      if (path.dirname(realEntry) !== realDirectory) {
        throw new Error(`Training candidate ${entry.name} escapes its profile directory`)
      }
      const id = entry.name.slice(0, 32)
      const candidate = readStored<EnvironmentTrainingCandidate | null>(username, `${CANDIDATE_DIRECTORY}/${id}.json`, null)
      if (!candidate || candidate.id !== id) throw new Error(`Invalid saved training decision ${id}`)
      candidates.set(id, candidate)
    }
  }
  return { version: 1, candidates: [...candidates.values()].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id)) }
}

export function readEnvironmentTrainingReviews(username: string): ReviewBank {
  const bank = readStored<ReviewBank>(username, REVIEWS_FILE, { version: 1, reviews: [] })
  if (bank.version !== 1 || !Array.isArray(bank.reviews)) throw new Error('Invalid environment training reviews')
  return bank
}

function textMessages(value: unknown): { system: string; user: string } | null {
  if (!Array.isArray(value) || value.length !== 2
    || value[0]?.role !== 'system' || typeof value[0]?.content !== 'string'
    || value[1]?.role !== 'user' || typeof value[1]?.content !== 'string') return null
  return { system: value[0].content, user: value[1].content }
}

function candidateFromNode(
  username: string, executionId: string, namespace: string, graphHash: string,
  node: SvelteFlowGraph['nodes'][number], state: NodeExecutionState,
): EnvironmentTrainingCandidate | null {
  if (state.status !== 'completed' || !state.inputs || !state.outputs || !state.endTime) return null
  let specialist: EnvironmentTrainingSpecialist
  let messages: { system: string; user: string } | null
  let observedOutput: string
  if (node.data.nodeType === 'orchestrator_llm'
    && (node.data.properties?.outputContract === 'environment-request' || node.data.properties?.outputContract === 'slim_triage')) {
    specialist = 'intent'
    observedOutput = state.outputs.raw
    if (typeof observedOutput !== 'string') return null
    messages = textMessages(state.outputs.modelMessages)
    if (!messages) {
      const message = state.inputs.message
      if (typeof message !== 'string') return null
      const properties = node.data.properties
      const systemPrompt = typeof properties.systemPrompt === 'string' && properties.systemPrompt.trim()
        ? properties.systemPrompt
        : (properties.outputContract === 'slim_triage' ? SLIM_TRIAGE_SYSTEM_HEADER : '')
      const userPromptTemplate = typeof properties.userPromptTemplate === 'string' && properties.userPromptTemplate.trim()
        ? properties.userPromptTemplate
        : (properties.outputContract === 'slim_triage' ? SLIM_TRIAGE_USER_PROMPT_TEMPLATE : '')
      if (!systemPrompt || !userPromptTemplate) return null
      const values = { userMessage: message, executionSection: '', feedbackSection: '', recentMessages: '', recentConversationSection: '' }
      messages = {
        system: renderPromptTemplate(systemPrompt, values),
        user: renderPromptTemplate(userPromptTemplate, values),
      }
    }
  } else if (
    node.data.nodeType === 'model_router'
    && (node.data.properties?.role === 'environmentActionSelector' || node.id === 'reasoning-model')
  ) {
    specialist = 'task'
    if (state.outputs.precomputed === true) return null
    messages = textMessages(state.outputs.modelMessages) ?? textMessages(state.inputs.messages)
    observedOutput = state.outputs.response
    if (!messages || typeof observedOutput !== 'string') return null
  } else return null
  const sourceDigest = digest([graphHash, messages, observedOutput])
  const id = digest([username, executionId, namespace, node.id, sourceDigest]).slice(0, 32)
  return {
    id, sourceDigest, specialist, executionId, checkpointNamespace: namespace,
    nodeId: node.id, graphHash, recordedAt: new Date(state.endTime).toISOString(),
    ...messages, observedOutput,
  }
}

/** Read committed checkpoints; the live graph has no training write on its response path. */
export async function collectEnvironmentTrainingCandidates(
  store: ExecutionStore, username: string, graph: SvelteFlowGraph,
): Promise<{ candidates: EnvironmentTrainingCandidate[]; matchingExecutions: number; skippedVersions: number }> {
  if (!getNodeContractResolver()) await import('../nodes/index.js')
  const current = executionDefinition(graph)
  const nodes = new Map(graph.nodes.map(node => [node.id, node]))
  const decisionNodeIds = graph.nodes.filter(node => node.data.nodeType === 'orchestrator_llm'
    && (node.data.properties?.outputContract === 'environment-request' || node.data.properties?.outputContract === 'slim_triage')
    || node.data.nodeType === 'model_router'
      && (node.data.properties?.role === 'environmentActionSelector' || node.id === 'reasoning-model'))
    .map(node => node.id)
  const candidates = new Map<string, EnvironmentTrainingCandidate>()
  let matchingExecutions = 0, skippedVersions = 0
  for (const execution of store.list(username)) {
    const children = (store.db.prepare('SELECT invocation_id, definition FROM execution_graphs WHERE execution_id=?')
      .all(execution.executionId) as Array<{ invocation_id: string; definition: string }>)
      .map(row => ({ invocationId: row.invocation_id, definition: store.codec.decode(row.definition) as typeof current }))
    const namespaces = store.db.prepare('SELECT namespace FROM execution_heads WHERE execution_id=?')
      .all(execution.executionId) as Array<{ namespace: string }>
    if (namespaces.length === 0) {
      const step = store.readStepState<StepExecutionSnapshot>(execution.executionId)
      if (step && execution.definition.graphId === current.graphId) {
        if (execution.definition.graphHash !== current.graphHash) {
          skippedVersions++
        } else {
          matchingExecutions++
          const messages = textMessages(step.state.messages)
          const rawOutput = step.state.modelOutput
          const observedOutput = typeof rawOutput === 'string'
            ? rawOutput
            : (isPlainObject(rawOutput) && typeof rawOutput.response === 'string' ? rawOutput.response : null)
          if (messages && observedOutput !== null) {
            const sourceDigest = digest([current.graphHash, messages, observedOutput])
            const id = digest([username, execution.executionId, '__step_state__', step.stepId, sourceDigest]).slice(0, 32)
            candidates.set(id, {
              id, sourceDigest, specialist: 'task', executionId: execution.executionId,
              checkpointNamespace: '__step_state__', nodeId: step.stepId, graphHash: current.graphHash,
              recordedAt: new Date(step.updatedAt).toISOString(), ...messages, observedOutput,
            })
          }
        }
      }
      continue
    }
    for (const { namespace } of namespaces) {
      const child = children.find(row => namespace === `${row.invocationId}|` || namespace.startsWith(`${row.invocationId}|`))
      const definition = child?.definition ?? (!namespace ? execution.definition : null)
      if (definition?.graphId !== current.graphId) continue
      if (definition.graphHash !== current.graphHash) { skippedVersions++; continue }
      matchingExecutions++
      // Counts identifies the checkpoints where a decision node ran. Decoding
      // every nodeEntries write would repeatedly load unrelated observations.
      const writes = store.db.prepare(`SELECT c.value AS counts, n.value AS entries FROM writes c
        JOIN writes n ON n.thread_id=c.thread_id AND n.checkpoint_ns=c.checkpoint_ns
          AND n.checkpoint_id=c.checkpoint_id AND n.task_id=c.task_id
        WHERE c.thread_id=? AND c.checkpoint_ns=? AND c.channel='counts' AND n.channel='nodeEntries'
        ORDER BY c.rowid`)
        .all(execution.executionId, namespace) as Array<{ counts: Uint8Array; entries: Uint8Array }>
      const previousCounts: Record<string, number> = {}
      for (const write of writes) {
        const countDocument = store.decodeDocument(Buffer.from(write.counts).toString('utf8')) as { type: string; json?: unknown }
        const counts = countDocument.type === 'json' && countDocument.json && typeof countDocument.json === 'object'
          ? countDocument.json as Record<string, number> : {}
        const changed = decisionNodeIds.some(id => (counts[id] ?? 0) > (previousCounts[id] ?? 0))
        for (const id of decisionNodeIds) previousCounts[id] = counts[id] ?? 0
        if (!changed) continue
        const document = store.decodeDocument(Buffer.from(write.entries).toString('utf8')) as { type: string; json?: unknown }
        const entries = document.type === 'json' ? document.json : null
        if (!Array.isArray(entries)) continue
        for (const [nodeId, state] of entries as Array<[string, NodeExecutionState]>) {
          const node = nodes.get(nodeId)
          if (!node) continue
          const candidate = candidateFromNode(username, execution.executionId, namespace, current.graphHash, node, state)
          if (candidate) candidates.set(candidate.id, candidate)
        }
      }
    }
  }
  return { candidates: [...candidates.values()].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id)),
    matchingExecutions, skippedVersions }
}

export async function refreshEnvironmentTrainingBank(store: ExecutionStore, username: string, graph: SvelteFlowGraph) {
  assertEnvironmentTrainingStorageAvailable(username)
  const found = await collectEnvironmentTrainingCandidates(store, username, graph)
  const lock = acquireLock(bankLockName(username), { exitOnSignal: false })
  try {
    const existing = readEnvironmentTrainingBank(username)
    const reviewed = new Set(readEnvironmentTrainingReviews(username).reviews.map(review => review.candidateId))
    const key = (candidate: EnvironmentTrainingCandidate) => JSON.stringify([
      candidate.executionId, candidate.checkpointNamespace, candidate.nodeId, candidate.sourceDigest,
    ])
    const merged = new Map<string, EnvironmentTrainingCandidate>()
    for (const candidate of existing.candidates) {
      const prior = merged.get(key(candidate))
      if (!prior || reviewed.has(candidate.id) && !reviewed.has(prior.id)) merged.set(key(candidate), candidate)
    }
    const previousCount = merged.size
    for (const candidate of found.candidates) {
      if (!merged.has(key(candidate))) merged.set(key(candidate), candidate)
    }
    const candidates = [...merged.values()].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id))
    writeStored(username, BANK_FILE, { version: 1, candidates })
    return { total: candidates.length, added: candidates.length - previousCount,
      matchingExecutions: found.matchingExecutions, skippedVersions: found.skippedVersions }
  } finally {
    lock.release()
  }
}

export function reviewEnvironmentTrainingCandidate(username: string, review: Omit<EnvironmentTrainingReview, 'sourceDigest' | 'reviewedAt'>) {
  assertEnvironmentTrainingStorageAvailable(username)
  const lock = acquireLock(bankLockName(username), { exitOnSignal: false })
  try {
    const candidate = readEnvironmentTrainingBank(username).candidates.find(value => value.id === review.candidateId)
    if (!candidate) throw new Error('Training candidate does not exist')
    if (!review.reason.trim()) throw new Error('Training review requires a reason')
    if (review.decision === 'correct' && !review.correctedOutput?.trim()) throw new Error('Corrected training output is required')
    const reviews = readEnvironmentTrainingReviews(username).reviews.filter(value => value.candidateId !== candidate.id)
    reviews.push({ ...review, sourceDigest: candidate.sourceDigest, reviewedAt: new Date().toISOString() })
    writeStored(username, REVIEWS_FILE, { version: 1, reviews })
  } finally {
    lock.release()
  }
}

/** Freeze only owner-reviewed targets. Existing synthetic evaluation remains independent. */
export function exportReviewedEnvironmentTraining(username: string): { directory: string; counts: Record<EnvironmentTrainingSpecialist, number> } {
  const profileRoot = assertEnvironmentTrainingStorageAvailable(username)
  const candidates = readEnvironmentTrainingBank(username).candidates
  const reviews = new Map(readEnvironmentTrainingReviews(username).reviews.map(review => [review.candidateId, review]))
  const records: Record<EnvironmentTrainingSpecialist, string[]> = { intent: [], task: [], 'tool-loop': [] }
  for (const candidate of candidates) {
    const review = reviews.get(candidate.id)
    if (!review || review.decision === 'reject' || review.decision === 'defer') continue
    if (review.sourceDigest !== candidate.sourceDigest) throw new Error(`Stale training review: ${candidate.id}`)
    const output = review.decision === 'correct' ? review.correctedOutput! : candidate.observedOutput
    if (candidate.specialist === 'intent') {
      const parsed = JSON.parse(output)
      if (parsed && typeof parsed === 'object' && 'route' in parsed) parseSlimTriageOutput(output)
      else parseEnvironmentIntentRouting(output)
    } else if (candidate.specialist === 'task') {
      const parsed = JSON.parse(output)
      if (!isPlanningDelegation(parsed)) {
        const envelope = JSON.parse(candidate.user)
        const result = validateEnvironmentSelectorOutput(output,
          envelope.currentEnvironment?.sessionId, envelope.activeExecutions ?? [], false)
        if (!result.valid) throw new Error(`Invalid reviewed task output ${candidate.id}: ${result.errors.join('; ')}`)
      }
    } else if (candidate.specialist === 'tool-loop') {
      JSON.parse(output)
    }
    records[candidate.specialist].push(JSON.stringify({
      system: candidate.system, user: candidate.user, output,
      metadata: { recordId: candidate.id, sourceCaseId: candidate.executionId,
        specialist: candidate.specialist, sourceSplit: 'development', sourceDigest: candidate.sourceDigest,
        reviewedAt: review.reviewedAt, reviewDecision: review.decision },
    }))
  }
  const resolved = resolvePath({
    username,
    category: 'output',
    subcategory: 'environment-action-selector/reviewed',
  })
  if (!resolved.success || !resolved.path || resolved.usingFallback) {
    throw new Error(resolved.error || 'Training export storage is unavailable')
  }
  const directory = resolved.path
  assertContainedPathIfExists(directory, profileRoot, 'dir', 'Training export directory')
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  fs.chmodSync(directory, 0o700)
  const realDirectory = assertContainedPathIfExists(directory, profileRoot, 'dir', 'Training export directory')!
  for (const specialist of ['intent', 'task', 'tool-loop'] as const) {
    assertContainedPathIfExists(path.join(realDirectory, `${specialist}.jsonl`), profileRoot, 'file', `Reviewed ${specialist} export`)
    assertContainedPathIfExists(path.join(realDirectory, `${specialist}.jsonl.enc`), profileRoot, 'file', `Reviewed ${specialist} export`)
    const writeResult = writeProfileFile({
      username,
      category: 'output',
      subcategory: 'environment-action-selector/reviewed',
      relativePath: `${specialist}.jsonl`,
      data: records[specialist].join('\n') + (records[specialist].length ? '\n' : ''),
      encoding: 'utf8',
      mode: 0o600,
    })
    if (!writeResult.success) {
      throw new Error(writeResult.error || `Cannot export reviewed ${specialist} training data`)
    }
  }
  return {
    directory,
    counts: {
      intent: records.intent.length,
      task: records.task.length,
      'tool-loop': records['tool-loop'].length,
    },
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => (isPlainObject(part) && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function parseToolArguments(raw: unknown): Record<string, unknown> | null {
  if (isPlainObject(raw)) return raw
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseJsonObjectLoose(raw: unknown): Record<string, unknown> | null {
  if (isPlainObject(raw)) return raw
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isValidTargetPoint(value: unknown): boolean {
  return Array.isArray(value)
    && value.length === 2
    && typeof value[0] === 'number' && Number.isFinite(value[0])
    && typeof value[1] === 'number' && Number.isFinite(value[1])
}

function senseReceiptHasTargetCorroboration(payload: Record<string, unknown>): boolean {
  if (Array.isArray(payload.detections) && payload.detections.length > 0) return true
  if (isValidTargetPoint(payload.target_point)) return true
  if (typeof payload.target_point === 'string' && payload.target_point.trim().length > 0) return true
  if (isPlainObject(payload.target_point) && Object.keys(payload.target_point).length > 0) return true
  if (
    Array.isArray(payload.projected_points)
    && payload.projected_points.some(entry =>
      isPlainObject(entry) && (entry.available === true || isValidTargetPoint(entry.point)),
    )
  ) {
    return true
  }
  return false
}

function looksLikeSenseReceiptPayload(payload: Record<string, unknown>): boolean {
  return 'detections' in payload
    || 'target_point' in payload
    || 'projected_points' in payload
    || 'frame_id' in payload
    || 'depth_clearance_m' in payload
    || 'photo_captured' in payload
}

function sanitizeMessageForTraining(msg: ToolLoopMessageRecord): ToolLoopMessageRecord {
  let content = msg.content
  if (Array.isArray(content)) {
    const cleanedParts = content.map(part => {
      if (isPlainObject(part) && part.type === 'image_url' && isPlainObject(part.image_url)) {
        const url = typeof part.image_url.url === 'string' ? part.image_url.url : ''
        if (url.startsWith('data:image/')) {
          return { type: 'text', text: '[camera_frame_omitted_for_text_archive]' }
        }
      }
      return part
    })
    content = cleanedParts
  }
  const normalizedCalls = Array.isArray(msg.tool_calls)
    ? msg.tool_calls.map(tc => {
        const parsedArgs = parseToolArguments(tc?.function?.arguments)
        return {
          ...(tc.id ? { id: tc.id } : {}),
          type: 'function' as const,
          function: {
            name: tc.function.name,
            arguments: parsedArgs ?? tc.function.arguments,
          },
        }
      })
    : undefined

  return {
    role: msg.role,
    content: content ?? '',
    ...(typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim()
      ? { reasoning_content: msg.reasoning_content }
      : {}),
    ...(normalizedCalls && normalizedCalls.length > 0 ? { tool_calls: normalizedCalls } : {}),
    ...(typeof msg.tool_call_id === 'string' && msg.tool_call_id ? { tool_call_id: msg.tool_call_id } : {}),
    ...(typeof msg.name === 'string' && msg.name ? { name: msg.name } : {}),
  }
}

/**
 * Safeguard 1 (ReST^EM Non-LLM Receipt Rejection Filter):
 * Admits a tool-loop trajectory strictly when every tool call uses canonical embodied
 * tools with valid JSON arguments, zero red-flag violations occur, and the execution
 * completed cleanly with corroborated terminal reply or objective commitment.
 */
export function verifyToolLoopTrajectoryReceipts(
  trajectory: ToolLoopTrajectoryInput,
  outcome: ToolLoopTrajectoryOutcome,
): ToolLoopReceiptVerificationResult {
  const reasons: string[] = []
  const addReason = (reason: string) => {
    if (!reasons.includes(reason)) reasons.push(reason)
  }

  if (!outcome || outcome.status !== 'completed') {
    addReason(`execution_not_completed:${String(outcome?.status ?? 'unknown')}`)
  }
  if (outcome?.cancelledByUser === true) {
    addReason('execution_cancelled_by_user')
  }
  if (outcome?.emergencyAbort === true) {
    addReason('execution_emergency_abort')
  }
  if (typeof outcome?.error === 'string' && outcome.error.trim().length > 0) {
    addReason(`unhandled_execution_error:${outcome.error.trim()}`)
  }

  const allReceipts: ToolLoopTrajectoryReceipt[] = [
    ...(Array.isArray(trajectory?.receipts) ? trajectory.receipts : []),
    ...(Array.isArray(outcome?.receipts) ? outcome.receipts : []),
  ]
  const receiptsByCallId = new Map<string, ToolLoopTrajectoryReceipt[]>()
  for (const receipt of allReceipts) {
    if (!receipt || typeof receipt !== 'object') continue
    if (receipt.toolCallId) {
      const existing = receiptsByCallId.get(receipt.toolCallId) ?? []
      existing.push(receipt)
      receiptsByCallId.set(receipt.toolCallId, existing)
    }
    if (
      receipt.kind === 'user_cancelled'
      || receipt.kind === 'emergency_override'
      || receipt.kind === 'emergency_abort'
      || receipt.kind === 'unhandled_error'
      || receipt.kind === 'execution_error'
    ) {
      addReason(`aborted_receipt:${receipt.kind}`)
    }
    if (
      receipt.status === 'cancelled'
      || receipt.status === 'aborted'
      || receipt.status === 'unhandled_error'
    ) {
      addReason(`aborted_receipt_status:${receipt.status}`)
    }
    if (
      receipt.status === 'invalid_arguments'
      || (isPlainObject(receipt.payload)
        && (receipt.payload.status === 'invalid_arguments' || receipt.payload.reason === 'invalid_arguments'))
    ) {
      addReason('red_flag:invalid_arguments_tool_receipt')
    }
    if (
      typeof receipt.error === 'string'
      && receipt.error.trim().length > 0
      && (receipt.kind === 'work_result' || receipt.kind === 'execution_error' || receipt.status === 'failed' || receipt.status === 'error')
    ) {
      addReason(`receipt_error:${receipt.error.trim()}`)
    }
  }

  const messages = Array.isArray(trajectory?.messages) ? trajectory.messages : []
  if (messages.length === 0) {
    addReason('empty_trajectory_messages')
    return {
      verified: false,
      reasons,
      toolCallCount: 0,
      assistantTurnCount: 0,
      hasTerminalCommit: false,
      hasTerminalReply: false,
    }
  }

  // Locate the active turn's user message (the final role:"user" entry; messages[1..activeUserIdx-1] are plain-text prefix history).
  let activeUserIdx = -1
  for (let idx = 0; idx < messages.length; idx += 1) {
    if (messages[idx]?.role === 'user') {
      activeUserIdx = idx
    }
  }
  if (activeUserIdx < 0) {
    addReason('missing_user_turn')
  }

  for (let idx = 1; idx < activeUserIdx; idx += 1) {
    const prefixMsg = messages[idx]
    if (!prefixMsg || typeof prefixMsg !== 'object' || (prefixMsg.role !== 'user' && prefixMsg.role !== 'assistant')) {
      addReason(`invalid_prefix_message_entry:${idx}`)
      continue
    }
    if (Array.isArray(prefixMsg.tool_calls) && prefixMsg.tool_calls.length > 0) {
      addReason(`unexpected_prefix_tool_calls:${idx}`)
    }
  }

  // Gather active-turn user text (plus any post-activeUserIdx live_user_steering tool payload) to check explicit servo release.
  const userTextParts: string[] = []
  if (activeUserIdx >= 0) {
    const activeUserMsg = messages[activeUserIdx]
    const rawText = extractMessageText(activeUserMsg?.content)
    if (rawText) {
      const parsedEnvelope = parseJsonObjectLoose(rawText)
      if (parsedEnvelope && typeof parsedEnvelope.request === 'string') {
        userTextParts.push(parsedEnvelope.request)
      } else {
        userTextParts.push(rawText)
      }
    }
  }
  for (let idx = Math.max(0, activeUserIdx + 1); idx < messages.length; idx += 1) {
    const msg = messages[idx]
    if (msg?.role !== 'tool') continue
    const parsedTool = parseJsonObjectLoose(msg.content)
    if (parsedTool && Array.isArray(parsedTool.live_user_steering)) {
      for (const steer of parsedTool.live_user_steering) {
        if (isPlainObject(steer) && typeof steer.text === 'string' && steer.text.trim()) {
          userTextParts.push(steer.text)
        }
      }
    }
  }
  const userAskedToRelaxServos = EXPLICIT_SERVO_RELEASE_RE.test(userTextParts.join('\n'))

  const toolCallNameById = new Map<string, string>()
  const unresolvedNonTerminalCallIds = new Set<string>()
  const appliedReceiptCallIds = new Set<string>()

  let seenSenseReceipt = false
  let groundedVisualEvidence = false
  let toolCallCount = 0
  let assistantTurnCount = 0
  let hasTerminalCommit = false
  let hasTerminalReply = false

  const applySenseReceiptPayload = (payload: Record<string, unknown>) => {
    seenSenseReceipt = true
    if (senseReceiptHasTargetCorroboration(payload)) {
      groundedVisualEvidence = true
    } else if (Array.isArray(payload.detections) && payload.detections.length === 0) {
      groundedVisualEvidence = false
    }
  }

  for (let index = Math.max(0, activeUserIdx + 1); index < messages.length; index += 1) {
    const msg = messages[index]
    if (!msg || typeof msg !== 'object') {
      addReason(`invalid_message_entry:${index}`)
      continue
    }

    if (msg.role === 'tool') {
      const callId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : ''
      if (callId) {
        unresolvedNonTerminalCallIds.delete(callId)
        appliedReceiptCallIds.add(callId)
      }
      const toolName = msg.name || (callId ? toolCallNameById.get(callId) : undefined) || ''
      const parsed = parseJsonObjectLoose(msg.content)
      if (parsed) {
        if (parsed.status === 'invalid_arguments' || parsed.reason === 'invalid_arguments') {
          addReason('red_flag:invalid_arguments_tool_receipt')
        }
        if (toolName === 'sense_environment' || (!toolName && looksLikeSenseReceiptPayload(parsed))) {
          applySenseReceiptPayload(parsed)
        } else if (toolName === 'move_body') {
          if (parsed.status === 'target_not_visible') {
            groundedVisualEvidence = false
          } else if (Array.isArray(parsed.visible_hits) && parsed.visible_hits.length > 0) {
            groundedVisualEvidence = true
          } else if (
            parsed.status === 'completed'
            && ((typeof parsed.yaw_delta_deg === 'number' && Math.abs(parsed.yaw_delta_deg) > 0)
              || (typeof parsed.distance_m === 'number' && Math.abs(parsed.distance_m) > 0))
          ) {
            groundedVisualEvidence = false
          }
        }
      }
      continue
    }

    if (msg.role !== 'assistant') continue
    assistantTurnCount += 1

    // Apply any out-of-band sense_environment receipts tied to prior tool calls not yet reflected in role:"tool".
    for (const [callId, toolName] of toolCallNameById.entries()) {
      if (appliedReceiptCallIds.has(callId)) continue
      const matched = receiptsByCallId.get(callId)
      if (!matched || matched.length === 0) continue
      appliedReceiptCallIds.add(callId)
      unresolvedNonTerminalCallIds.delete(callId)
      for (const receipt of matched) {
        if (
          (toolName === 'sense_environment' || receipt.toolName === 'sense_environment')
          && isPlainObject(receipt.payload)
        ) {
          applySenseReceiptPayload(receipt.payload)
        }
      }
    }

    const assistantTexts: string[] = []
    const outwardSpokenTexts: string[] = []
    const contentText = extractMessageText(msg.content)
    if (contentText.trim()) assistantTexts.push(contentText)
    if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim()) {
      assistantTexts.push(msg.reasoning_content)
    }
    if (typeof msg.thinking === 'string' && msg.thinking.trim()) {
      assistantTexts.push(msg.thinking)
    }

    if (msg.tool_calls !== undefined && !Array.isArray(msg.tool_calls)) {
      addReason('invalid_tool_calls_format')
    }

    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
    if (toolCalls.length === 0 && contentText.trim()) {
      outwardSpokenTexts.push(contentText)
    }
    for (let callIdx = 0; callIdx < toolCalls.length; callIdx += 1) {
      const tc = toolCalls[callIdx]
      toolCallCount += 1
      const name = typeof tc?.function?.name === 'string' ? tc.function.name.trim() : ''
      if (!name || !CANONICAL_TOOL_LOOP_SET.has(name)) {
        addReason(`invalid_tool_name:${name || 'empty'}`)
        continue
      }

      const args = parseToolArguments(tc.function.arguments)
      if (!args) {
        addReason(`invalid_tool_arguments:${name}`)
        continue
      }

      const callId = typeof tc.id === 'string' && tc.id.trim() ? tc.id.trim() : `call_${index}_${callIdx}`
      toolCallNameById.set(callId, name)
      if (name !== 'complete_or_park_objective') {
        const hasOutOfBandReceipt = Boolean(receiptsByCallId.get(callId)?.length)
        if (!hasOutOfBandReceipt) {
          unresolvedNonTerminalCallIds.add(callId)
        }
      }

      if (name === 'speak_aloud' && typeof args.text === 'string' && args.text.trim()) {
        assistantTexts.push(args.text)
        if (args.mode !== 'inner') {
          outwardSpokenTexts.push(args.text)
        }
      }

      if (name === 'complete_or_park_objective') {
        const commitStatus = typeof args.status === 'string' ? args.status : ''
        const commitSummary = typeof args.summary === 'string' ? args.summary.trim() : ''
        if (!TERMINAL_OBJECTIVE_STATUSES.has(commitStatus) || !commitSummary) {
          addReason('invalid_terminal_objective_arguments')
        } else {
          hasTerminalCommit = true
        }
        if (commitSummary) assistantTexts.push(commitSummary)
        if (typeof args.speak_final === 'string' && args.speak_final.trim()) {
          assistantTexts.push(args.speak_final)
          outwardSpokenTexts.push(args.speak_final)
        }
      }

      if (name === 'move_body') {
        if ((args.release_servos === true || args.detach === true) && !userAskedToRelaxServos) {
          addReason('red_flag:unrequested_release_servos')
        }
        if (args.mode === 'approach' && !(seenSenseReceipt && groundedVisualEvidence)) {
          addReason('red_flag:ungrounded_approach')
        }
      }
    }

    const joinedAssistantText = assistantTexts.join('\n')
    if (KIOSK_SELF_INTRO_RE.test(joinedAssistantText)) {
      addReason('red_flag:kiosk_self_intro')
    }
    if (GPS_TEXT_LEAK_RE.test(joinedAssistantText)) {
      addReason('red_flag:gps_text_leak')
    }
    if (VISUALLY_SPOTTED_RE.test(joinedAssistantText) && !(seenSenseReceipt && groundedVisualEvidence)) {
      addReason('red_flag:ungrounded_visual_sighting')
    }
    if (outwardSpokenTexts.some(text => STAGE_DIRECTION_SPEECH_RE.test(text))) {
      addReason('red_flag:unacted_stage_direction_speech')
    }
  }

  if (assistantTurnCount === 0) {
    addReason('missing_assistant_turn')
  }

  const lastMessage = messages[messages.length - 1]
  if (
    lastMessage?.role === 'assistant'
    && (!Array.isArray(lastMessage.tool_calls) || lastMessage.tool_calls.length === 0)
    && extractMessageText(lastMessage.content).trim().length > 0
  ) {
    hasTerminalReply = true
  }
  if (typeof outcome?.terminalReply === 'string' && outcome.terminalReply.trim().length > 0) {
    hasTerminalReply = true
    if (KIOSK_SELF_INTRO_RE.test(outcome.terminalReply)) addReason('red_flag:kiosk_self_intro')
    if (GPS_TEXT_LEAK_RE.test(outcome.terminalReply)) addReason('red_flag:gps_text_leak')
    if (VISUALLY_SPOTTED_RE.test(outcome.terminalReply) && !(seenSenseReceipt && groundedVisualEvidence)) {
      addReason('red_flag:ungrounded_visual_sighting')
    }
    if (STAGE_DIRECTION_SPEECH_RE.test(outcome.terminalReply)) {
      addReason('red_flag:unacted_stage_direction_speech')
    }
  }
  if (
    typeof outcome?.terminalObjective?.speak_final === 'string'
    && STAGE_DIRECTION_SPEECH_RE.test(outcome.terminalObjective.speak_final)
  ) {
    addReason('red_flag:unacted_stage_direction_speech')
  }
  if (
    outcome?.terminalObjective
    && typeof outcome.terminalObjective.status === 'string'
    && TERMINAL_OBJECTIVE_STATUSES.has(outcome.terminalObjective.status)
    && typeof outcome.terminalObjective.summary === 'string'
    && outcome.terminalObjective.summary.trim().length > 0
  ) {
    hasTerminalCommit = true
  }

  if (!hasTerminalCommit && !hasTerminalReply) {
    addReason('missing_terminal_reply_or_objective_commit')
  }
  if (unresolvedNonTerminalCallIds.size > 0) {
    addReason('unsettled_tool_calls')
  }

  return {
    verified: reasons.length === 0,
    reasons,
    toolCallCount,
    assistantTurnCount,
    hasTerminalCommit,
    hasTerminalReply,
  }
}

function readVerifiedToolLoopEpisodesRaw(username: string): VerifiedToolLoopEpisode[] {
  const profileRoot = assertEnvironmentTrainingStorageAvailable(username)
  const request = trainingFile(username, VERIFIED_TOOL_LOOP_FILE)
  const resolved = resolvePath(request)
  if (!resolved.success || !resolved.path || resolved.usingFallback) {
    throw new Error(resolved.error || 'Training storage is unavailable')
  }
  assertContainedPathIfExists(resolved.path, profileRoot, 'file', `Training file ${VERIFIED_TOOL_LOOP_FILE}`)
  assertContainedPathIfExists(`${resolved.path}.enc`, profileRoot, 'file', `Training file ${VERIFIED_TOOL_LOOP_FILE}`)
  const result = readProfileFile({ ...request, encoding: 'utf8' })
  if (!result.success) {
    if (result.error?.startsWith('File not found:')) return []
    throw new Error(result.error || 'Cannot read verified tool-loop trajectories')
  }
  if (typeof result.data !== 'string' || !result.data.trim()) return []
  const episodes: VerifiedToolLoopEpisode[] = []
  for (const line of result.data.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as VerifiedToolLoopEpisode
      if (parsed && typeof parsed === 'object' && parsed.verified === true && Array.isArray(parsed.messages)) {
        episodes.push(parsed)
      }
    } catch {
      // Skip malformed historical line rather than aborting read.
    }
  }
  return episodes
}

export function readVerifiedToolLoopTrajectories(username: string): VerifiedToolLoopEpisode[] {
  return readVerifiedToolLoopEpisodesRaw(username)
}

function extractTrajectoryFromExecution(
  store: ExecutionStore,
  execution: ReturnType<ExecutionStore['list']>[number],
): { trajectory: ToolLoopTrajectoryInput; outcome: ToolLoopTrajectoryOutcome } | null {
  const namespaces = store.db.prepare('SELECT namespace FROM execution_heads WHERE execution_id=?')
    .all(execution.executionId) as Array<{ namespace: string }>

  let latestToolWaitMessages: ToolLoopMessageRecord[] | null = null
  let latestToolWaitFinalReply: string | null = null
  let latestToolWaitDecision: ToolLoopTrajectoryOutcome['terminalObjective'] = null
  let latestReasoningState: NodeExecutionState | null = null
  let latestTools: unknown[] | null = null
  let enableThinking = false

  const step = store.readStepState<StepExecutionSnapshot>(execution.executionId)
  if (step && Array.isArray(step.state.messages) && step.state.messages.length > 0) {
    latestToolWaitMessages = step.state.messages as ToolLoopMessageRecord[]
    if (Array.isArray(step.state.tools) && step.state.tools.length > 0) {
      latestTools = step.state.tools
    }
    if (typeof step.state.enableThinking === 'boolean') {
      enableThinking = step.state.enableThinking
    }
    const outcome = isPlainObject(step.state.turnOutcome) ? step.state.turnOutcome : null
    if (typeof outcome?.finalReply === 'string' && outcome.finalReply.trim()) {
      latestToolWaitFinalReply = outcome.finalReply
    }
    if (isPlainObject(outcome?.taskDecision)) {
      const td = outcome.taskDecision
      latestToolWaitDecision = {
        status: typeof td.status === 'string' ? td.status : (td.objectiveComplete === true ? 'completed' : undefined),
        summary: typeof td.reason === 'string'
          ? td.reason
          : (typeof td.objective === 'string' ? td.objective : undefined),
      }
    }
  }

  for (const { namespace } of (latestToolWaitMessages ? [] : namespaces)) {
    const writes = store.db.prepare(`SELECT n.value AS entries FROM writes n
      WHERE n.thread_id=? AND n.checkpoint_ns=? AND n.channel='nodeEntries'
      ORDER BY n.rowid`)
      .all(execution.executionId, namespace) as Array<{ entries: Uint8Array }>

    for (const write of writes) {
      const document = store.decodeDocument(Buffer.from(write.entries).toString('utf8')) as { type: string; json?: unknown }
      const entries = document.type === 'json' ? document.json : null
      if (!Array.isArray(entries)) continue
      for (const [nodeId, state] of entries as Array<[string, NodeExecutionState]>) {
        if (!state || state.status !== 'completed') continue
        if (nodeId === 'loop-context-init' && isPlainObject(state.outputs)) {
          if (Array.isArray(state.outputs.tools) && state.outputs.tools.length > 0) {
            latestTools = state.outputs.tools
          }
          if (typeof state.outputs.enableThinking === 'boolean') {
            enableThinking = state.outputs.enableThinking
          }
        }
        if (nodeId === 'reasoning-model') {
          latestReasoningState = state
          if (isPlainObject(state.inputs)) {
            if (Array.isArray(state.inputs.tools) && state.inputs.tools.length > 0) {
              latestTools = state.inputs.tools
            }
            if (typeof state.inputs.enableThinking === 'boolean') {
              enableThinking = state.inputs.enableThinking
            }
          }
        }
        if (nodeId === 'tool-wait' && isPlainObject(state.outputs)) {
          if (Array.isArray(state.outputs.messages) && state.outputs.messages.length > 0) {
            latestToolWaitMessages = state.outputs.messages as ToolLoopMessageRecord[]
          }
          if (typeof state.outputs.finalReply === 'string' && state.outputs.finalReply.trim()) {
            latestToolWaitFinalReply = state.outputs.finalReply
          }
          if (isPlainObject(state.outputs.taskDecision)) {
            const td = state.outputs.taskDecision
            latestToolWaitDecision = {
              status: typeof td.status === 'string' ? td.status : (td.objectiveComplete === true ? 'completed' : undefined),
              summary: typeof td.reason === 'string'
                ? td.reason
                : (typeof td.objective === 'string' ? td.objective : undefined),
            }
          }
        }
      }
    }
  }

  let messages: ToolLoopMessageRecord[] | null = null
  if (latestToolWaitMessages && latestToolWaitMessages.length > 0) {
    messages = [...latestToolWaitMessages]
  } else if (latestReasoningState && isPlainObject(latestReasoningState.inputs) && isPlainObject(latestReasoningState.outputs)) {
    const inputMsgs = Array.isArray(latestReasoningState.inputs.messages)
      ? (latestReasoningState.inputs.messages as ToolLoopMessageRecord[])
      : null
    if (inputMsgs && inputMsgs.length > 0) {
      const responseText = typeof latestReasoningState.outputs.response === 'string'
        ? latestReasoningState.outputs.response
        : ''
      const thinkingText = typeof latestReasoningState.outputs.thinking === 'string'
        ? latestReasoningState.outputs.thinking
        : undefined
      const toolCalls = Array.isArray(latestReasoningState.outputs.toolCalls)
        ? (latestReasoningState.outputs.toolCalls as ToolLoopToolCallRecord[])
        : []
      messages = [
        ...inputMsgs,
        {
          role: 'assistant',
          content: responseText,
          ...(thinkingText ? { reasoning_content: thinkingText } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
      ]
    }
  }

  if (!messages || messages.length === 0) return null

  const events = store.events(execution.executionId)
  const receipts: ToolLoopTrajectoryReceipt[] = events.map(event => {
    const payload = isPlainObject(event.payload) ? event.payload : undefined
    const workResult = payload && isPlainObject(payload.result) ? payload.result : undefined
    const feedback = payload && isPlainObject(payload.feedback) ? payload.feedback : undefined
    return {
      kind: event.kind,
      actionId: event.actionId,
      status: typeof feedback?.type === 'string'
        ? feedback.type
        : (typeof workResult?.state === 'string' ? workResult.state : undefined),
      error: typeof workResult?.error === 'string'
        ? workResult.error
        : (typeof payload?.error === 'string' ? payload.error : undefined),
      payload,
    }
  })

  const task = store.task(execution.executionId)
  const cancelledByUser = Boolean(
    execution.cancelledAt !== null
    || events.some(event => event.kind === 'user_cancelled' || event.kind === 'emergency_override'),
  )
  const errorEvent = events.find(event => event.kind === 'execution_error' || event.kind === 'unhandled_error')
  const errorPayload = errorEvent && isPlainObject(errorEvent.payload) ? errorEvent.payload : null
  const outcomeError = typeof errorPayload?.error === 'string'
    ? errorPayload.error
    : (typeof errorPayload?.message === 'string' ? errorPayload.message : null)

  const terminalObjective: ToolLoopTrajectoryOutcome['terminalObjective'] = latestToolWaitDecision
    ?? (task?.decision
      ? {
          status: task.decision.objectiveComplete ? 'completed' : (task.decision.continuationPolicy === 'parked' ? 'parked' : task.decision.outcome),
          summary: task.decision.reason || task.objective,
        }
      : null)

  return {
    trajectory: {
      executionId: execution.executionId,
      recordedAt: new Date(execution.updatedAt).toISOString(),
      messages,
      tools: latestTools ?? [...EMBODIED_NATIVE_TOOLS],
      receipts,
      enableThinking,
    },
    outcome: {
      status: execution.status,
      error: outcomeError,
      cancelledByUser,
      terminalReply: latestToolWaitFinalReply,
      terminalObjective,
      receipts,
    },
  }
}

/**
 * Extracts completed Environment Mode native tool-loop executions (or supplied
 * structured trajectories), applies Safeguard 1 (ReST^EM receipt verification),
 * deduplicates by executionId and sourceDigest, and persists verified episodes
 * to profile `memory/training/environment/verified-tool-loop.jsonl`.
 */
export function extractVerifiedToolLoopTrajectories(
  username: string,
  options: ExtractVerifiedToolLoopOptions = {},
): ExtractVerifiedToolLoopResult {
  const profileRoot = assertEnvironmentTrainingStorageAvailable(username)
  const resolved = resolvePath(trainingFile(username, VERIFIED_TOOL_LOOP_FILE))
  if (!resolved.success || !resolved.path || resolved.usingFallback) {
    throw new Error(resolved.error || 'Training storage is unavailable')
  }
  const filePath = resolved.path
  assertContainedPathIfExists(filePath, profileRoot, 'file', `Training file ${VERIFIED_TOOL_LOOP_FILE}`)
  assertContainedPathIfExists(`${filePath}.enc`, profileRoot, 'file', `Training file ${VERIFIED_TOOL_LOOP_FILE}`)

  const candidates: Array<{ trajectory: ToolLoopTrajectoryInput; outcome: ToolLoopTrajectoryOutcome }> = []
  if (Array.isArray(options.trajectories)) {
    candidates.push(...options.trajectories)
  } else {
    const ownedStore = !options.store
    const store = options.store ?? openExecutionStore(username)
    try {
      const executions = store.list(username)
      const bounded = typeof options.limit === 'number' && options.limit > 0
        ? executions.slice(-options.limit)
        : executions
      for (const execution of bounded) {
        const extracted = extractTrajectoryFromExecution(store, execution)
        if (extracted) candidates.push(extracted)
      }
    } finally {
      if (ownedStore) store.close()
    }
  }

  const persist = options.persist !== false
  const lock = persist ? acquireLock(bankLockName(username), { exitOnSignal: false }) : null
  try {
    const existingEpisodes = readVerifiedToolLoopEpisodesRaw(username)
    const seenExecutionIds = new Set(existingEpisodes.map(item => item.executionId))
    const seenDigests = new Set(existingEpisodes.map(item => item.sourceDigest))

    const addedEpisodes: VerifiedToolLoopEpisode[] = []
    const rejections: Array<{ executionId: string; reasons: string[] }> = []
    let verifiedCount = 0
    let deduplicatedCount = 0
    const nowIso = new Date().toISOString()

    for (let index = 0; index < candidates.length; index += 1) {
      const { trajectory, outcome } = candidates[index]!
      const executionId = trajectory.executionId?.trim() || `tool-loop-episode-${index + 1}`
      const verification = verifyToolLoopTrajectoryReceipts(trajectory, outcome)
      if (!verification.verified) {
        rejections.push({ executionId, reasons: verification.reasons })
        continue
      }
      verifiedCount += 1

      const normalizedMessages = trajectory.messages.map(sanitizeMessageForTraining)
      const normalizedTools = Array.isArray(trajectory.tools) && trajectory.tools.length > 0
        ? trajectory.tools
        : [...EMBODIED_NATIVE_TOOLS]
      const sourceDigest = digest([normalizedMessages, normalizedTools])

      if (seenExecutionIds.has(executionId) || seenDigests.has(sourceDigest)) {
        deduplicatedCount += 1
        continue
      }

      const id = digest([username, executionId, sourceDigest]).slice(0, 32)
      const episode: VerifiedToolLoopEpisode = {
        id,
        executionId,
        sourceDigest,
        split: 'development',
        specialist: 'tool-loop',
        verified: true,
        recordedAt: trajectory.recordedAt || nowIso,
        enableThinking: Boolean(trajectory.enableThinking),
        tools: normalizedTools,
        messages: normalizedMessages,
        receipts: [
          ...(Array.isArray(trajectory.receipts) ? trajectory.receipts : []),
          ...(Array.isArray(outcome.receipts) ? outcome.receipts : []),
        ],
        metadata: {
          owner: 'environment-action-selector',
          specialist: 'tool-loop',
          source: 'live-verified-rest-em',
          executionId,
          sourceDigest,
          toolCallCount: verification.toolCallCount,
          assistantTurnCount: verification.assistantTurnCount,
          verifiedAt: nowIso,
        },
      }
      seenExecutionIds.add(executionId)
      seenDigests.add(sourceDigest)
      addedEpisodes.push(episode)
    }

    const merged = [...existingEpisodes, ...addedEpisodes]
    if (persist && (addedEpisodes.length > 0 || !fs.existsSync(filePath))) {
      const writeResult = writeProfileFile({
        ...trainingFile(username, VERIFIED_TOOL_LOOP_FILE),
        data: merged.map(item => JSON.stringify(item)).join('\n') + (merged.length ? '\n' : ''),
        encoding: 'utf8',
        mode: 0o600,
      })
      if (!writeResult.success) {
        throw new Error(writeResult.error || 'Cannot persist verified tool-loop trajectories')
      }
    }

    return {
      filePath,
      totalScanned: candidates.length,
      verifiedCount,
      addedCount: addedEpisodes.length,
      rejectedCount: rejections.length,
      deduplicatedCount,
      episodes: merged,
      rejections,
    }
  } finally {
    lock?.release()
  }
}
