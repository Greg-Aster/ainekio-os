import type { UnifiedRequest, UnifiedResponse, UnifiedUser } from '../api/types.js';
import { withUserContext } from '../context.js';
import { getUserByUsername } from '../users.js';
import type { WorkHandlerContext } from './execution-engine.js';
import type { QueuedTask } from './types.js';

type ChatKind = 'persona' | 'response-pipeline';

function sse(type: string, data: Record<string, any>): string {
  return `data: ${JSON.stringify({ type, data })}\n\n`;
}

function extractSseLineError(line: string): string | undefined {
  const trimmed = line.replace(/\r$/, '');
  if (!trimmed.startsWith('data:')) return undefined;
  try {
    const event = JSON.parse(trimmed.slice(5).trim());
    if (event?.type === 'error') {
      return String(event?.data?.message || event?.error || 'Chat work failed');
    }
  } catch {
    // Ignore non-JSON data payloads.
  }
  return undefined;
}

function requestFor(
  task: QueuedTask,
  body: Record<string, any>,
  signal: AbortSignal,
): UnifiedRequest {
  const liveUser = getUserByUsername(task.username);
  if (!liveUser) {
    throw new Error(`Chat work user does not exist: ${task.username}`);
  }
  const storedUser = task.metadata?.requestUser as Partial<UnifiedUser> | undefined;
  if (storedUser?.username && storedUser.username !== liveUser.username) {
    throw new Error(`Chat work requestUser mismatch: ${storedUser.username} !== ${liveUser.username}`);
  }
  const user: UnifiedUser = {
    userId: liveUser.id,
    id: liveUser.id,
    username: liveUser.username,
    role: liveUser.role,
    isAuthenticated: true,
  };
  return {
    path: task.handler === 'chat.response-pipeline' ? '/api/response-pipeline' : '/api/persona_chat',
    method: 'POST',
    body,
    user,
    signal,
    sessionId: task.metadata?.requestSessionId,
    metadata: task.metadata?.requestMetadata,
  };
}

async function drainResponse(
  response: UnifiedResponse,
  context: WorkHandlerContext,
): Promise<Record<string, any>> {
  let emittedError: string | undefined;
  if (response.stream) {
    let lineBuffer = '';
    for await (const chunk of response.stream) {
      if (context.signal.aborted) throw new DOMException('Chat work cancelled', 'AbortError');
      lineBuffer += chunk;
      let newlineIndex = lineBuffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = lineBuffer.slice(0, newlineIndex);
        lineBuffer = lineBuffer.slice(newlineIndex + 1);
        emittedError ||= extractSseLineError(line);
        newlineIndex = lineBuffer.indexOf('\n');
      }
      context.emit(chunk);
    }
    if (lineBuffer.length > 0) {
      emittedError ||= extractSseLineError(lineBuffer);
    }
  } else if (response.status >= 400 || response.error || response.data?.error) {
    throw new Error(response.error || String(response.data?.error || `Chat work failed (${response.status})`));
  } else if (response.data) {
    context.emit(sse('answer', response.data));
  }
  if (emittedError) throw new Error(emittedError);
  return { status: response.status };
}

export async function executeChatWork(
  kind: ChatKind,
  task: QueuedTask,
  context: WorkHandlerContext,
): Promise<Record<string, any>> {
  const request = requestFor(
    task,
    kind === 'response-pipeline'
      ? { ...(task.input.responsePipeline || {}), streaming: true }
      : task.input.personaChat || {},
    context.signal,
  );

  return await withUserContext(
    {
      userId: request.user.userId,
      username: request.user.username,
      role: request.user.role,
    },
    async () => {
      const response = kind === 'response-pipeline'
        ? await import('../api/handlers/response-pipeline.js').then(({ handleResponsePipelineApi }) =>
            handleResponsePipelineApi(request))
        : await import('../api/handlers/persona-chat.js').then(({ handlePersonaChat }) =>
            handlePersonaChat(request));

      return drainResponse(response, context);
    },
  );
}
