/**
 * Serializable state-machine snapshot & runtime types for direct capability-loop
 * reasoning turns (`runReasoningTurn`).
 */

import type { ConversationMessage } from '../buffers/conversation-buffer.js';
import type { GraphNodeExecution } from '../durable-execution/graph-contract.js';
import type { StepExecutionSnapshot } from '../durable-execution/types.js';
import type { ProviderMessage } from '../providers/types.js';

export type ReasoningTurnPhase = 'init' | 'model_turn' | 'await_receipts' | 'deliver' | 'completed';

export interface PendingCustomToolCall {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  actionId?: string;
  effectId?: string;
  reason?: string;
}

export interface ReasoningToolExecutionResult {
  result?: unknown;
  awaitReceipt?: {
    actionId?: string;
    effectId?: string;
    reason?: string;
  };
  done?: boolean;
  finalReply?: string;
}

export type ReasoningToolExecutor = (call: {
  id: string;
  name: string;
  args: Record<string, unknown>;
  execution?: GraphNodeExecution;
  signal?: AbortSignal;
  context: Record<string, any>;
}) => Promise<ReasoningToolExecutionResult>;

export interface SerializedCapabilityNodeState {
  nodeId: string;
  nodeType: string;
  status: 'completed' | 'skipped' | 'failed';
  startTime: number;
  endTime: number;
  isOutputNode?: boolean;
  outputs?: Record<string, any>;
  skipReason?: string;
}

export interface ReasoningTurnSnapshot extends StepExecutionSnapshot {
  phase: ReasoningTurnPhase;
  isEmbodied: boolean;
  origin: 'human' | 'autonomy' | 'body_event';
  userMessage: string;
  userMessageEntry?: ConversationMessage;
  sessionId: string;
  modelRole: string;
  enableThinking: boolean;
  reasoningEffort?: string;
  supportsImages: boolean;
  messages: ProviderMessage[];
  stepCount: number;
  lastProcessedSeq: number;
  lastReasoning?: string;
  lastReplyText?: string;
  spokenMidLoop: boolean;
  embodiedLoopState?: Record<string, unknown> | null;
  embodiedDispatchState?: Record<string, unknown> | null;
  embodiedObservation?: Record<string, unknown> | null;
  embodiedBridgeRecord?: Record<string, unknown> | null;
  embodiedTerminalFeedback?: Record<string, unknown> | null;
  embodiedTaskDecision?: Record<string, unknown> | null;
  embodiedVisualObservation?: Record<string, unknown> | null;
  embodiedFrames?: unknown[];
  embodiedResponseMetadata?: Record<string, unknown>;
  pendingCustomCalls?: PendingCustomToolCall[];
  awaitingWaitReason?: string;
  awaitingTtsResult?: Record<string, unknown> | null;
  startedAt: number;
  nodeStates: Record<string, SerializedCapabilityNodeState>;
}
