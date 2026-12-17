/**
 * Layer 0 conversation loop activity telemetry.
 *
 * Emits non-blocking `conversation.activity` events over the core event bus so
 * both the queue engine (`graph.resume`) and embodied environment nodes can
 * publish loop progress without engine -> domain layer inversions.
 */

import { eventBus } from './event-bus/client.js';

export type EmbodiedTurnOrigin = 'human' | 'body_event' | 'autonomy';

export interface ConversationLoopActivity {
  executionId: string;
  chatSessionId?: string;
  origin?: EmbodiedTurnOrigin;
  active: boolean;
  step?: number;
  phase?: 'dispatch' | 'model' | 'terminal';
  message?: string;
  status?: string;
}

export function emitConversationLoopActivity(
  username: string | undefined,
  activity: ConversationLoopActivity,
): void {
  const user = typeof username === 'string' ? username.trim() : '';
  if (!user || !activity.executionId) return;
  try {
    eventBus.emit(
      'graph',
      'conversation.activity',
      {
        username: user,
        activity: {
          ...activity,
          timestamp: Date.now(),
        },
      },
      { requestId: activity.executionId },
    );
  } catch {
    // Non-blocking UI telemetry must never interrupt durable execution.
  }
}
