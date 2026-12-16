/** Browser-safe terminal contracts. No runtime imports or startup side effects. */
export type TerminalProvider = 'claude-code' | 'codex' | 'gemini' | 'qwen-code'
export type TerminalSessionMode = 'execute' | 'tool'
export type TerminalAccess = 'read-only' | 'repair'
export type TerminalPolicyTier = 'read-only' | 'edit-only' | 'workspace-bounded' | 'full'
export type TerminalTrustLevelName = 'observe' | 'suggest' | 'supervised_auto' | 'bounded_auto' | 'adaptive_auto'

export interface TerminalTrustStatus {
  trustLevel: TerminalTrustLevelName
  yoloMode?: boolean
  effectiveTier: TerminalPolicyTier
  onlineExposed: boolean
  exposureSource?: string | null
  clampedReason?: string
  summary: string
}

export interface TerminalSession {
  id: string
  mode?: TerminalSessionMode
  username?: string
  title: string
  provider?: TerminalProvider
  phase: 'running' | 'completed' | 'failed' | 'stopping'
  cols: number
  rows: number
  error?: string
  diagnostic?: { pending: number; submissionId?: string; threadId?: string }
  trust?: TerminalTrustStatus
}
export interface DiagnosticRequest {
  provider?: TerminalProvider
  prompt: string
  data: unknown
  model?: string
  reasoning: boolean
  username?: string
  source?: Record<string, unknown>
  toolTaskId?: string
  access?: TerminalAccess
  codeReview?: { executionId: string; issueIds: string[] }
}
export interface DiagnosticReceipt {
  sessionId: string
  submissionId: string
  status: 'submitted'
}
export interface TerminalState {
  toolSessionId?: string
  status: 'running' | 'stopping' | 'stopped'
  sessions: TerminalSession[]
}
export type TerminalEvent =
  | { type: 'state'; state: TerminalState }
  | { type: 'screen'; id: string; data: string; text: string; cols: number; rows: number }
  | { type: 'output'; id: string; data: string; text?: string }
  | { type: 'error'; error: string }

export interface TerminalProcessStreamDescriptor {
  id: string
  label: string
  source: 'log' | 'systemd'
  status: 'running' | 'stopped'
  pid?: number
  detail?: string
}

export type TerminalProcessStreamEvent =
  | { type: 'snapshot'; id: string; status: 'running' | 'stopped'; text: string }
  | { type: 'append'; id: string; text: string }
  | { type: 'error'; error: string }

export class TerminalError extends Error {
  constructor(message: string, public readonly status = 500) { super(message) }
}
