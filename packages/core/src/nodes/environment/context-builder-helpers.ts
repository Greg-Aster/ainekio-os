import { compactLocomotionMeasurement } from '../../durable-execution/execution-context-helpers.js';
import { isOperationalStatusInnerEntry } from '../../subconscious-governor/foreground-mind.js';
import { getUser } from '../../auth/users.js';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function resolveProfileUsername(context: { username?: string; userId?: string }): string | undefined {
  const direct = typeof context.username === 'string' ? context.username.trim() : '';
  if (direct) return direct;
  const userId = typeof context.userId === 'string' ? context.userId.trim() : '';
  if (!userId) return undefined;
  try {
    return getUser(userId)?.username || undefined;
  } catch {
    return undefined;
  }
}

export function stripInnerThoughtPrefix(content: string): string {
  return content.replace(/^\[Inner thought(?:\s*-\s*[^\]]+)?\]:\s*/i, '');
}

export function filterOperationalInnerHistoryEntries(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((entry: unknown) => {
      if (!isRecord(entry)) return true;
      const meta = isRecord(entry.meta) ? entry.meta : null;
      if (meta?.isInnerDialogue !== true) return true;
      const rawContent = typeof entry.content === 'string' ? entry.content : '';
      return !isOperationalStatusInnerEntry(meta, stripInnerThoughtPrefix(rawContent));
    });
  }
  if (isRecord(value) && Array.isArray(value.messages)) {
    return {
      ...value,
      messages: filterOperationalInnerHistoryEntries(value.messages),
    };
  }
  return value;
}

export function conversationMessages(
  value: unknown,
  includeRecent: boolean,
  currentInstruction: string,
): Array<{ role: string; content: string; timestamp?: string | number; meta?: Record<string, unknown> }> {
  if (!includeRecent) return [];
  const candidates = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.messages)
      ? value.messages
      : [];

  const messages = candidates
    .filter(isRecord)
    .map(message => ({
      role: typeof message.role === 'string' ? message.role : 'user',
      content: typeof message.content === 'string' ? message.content.trim() : '',
      ...(message.timestamp !== undefined ? { timestamp: message.timestamp as string | number } : {}),
      ...(isRecord(message.meta) ? { meta: message.meta } : {}),
    }))
    .filter(message => ['user', 'assistant'].includes(message.role) && message.content);

  // persona-chat persists the current user message before graph execution.
  // Do not send that same instruction twice when recent context is selected.
  const last = messages.at(-1);
  if (last?.role === 'user' && last.content === currentInstruction) messages.pop();
  return messages;
}

export function relevantMemoryItems(value: unknown): Array<string | Record<string, unknown>> {
  const candidates = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.memories)
      ? value.memories
      : [];

  return candidates
    .flatMap(memory => typeof memory === 'string' && memory.trim()
      ? [memory as string | Record<string, unknown>]
      : isRecord(memory) && typeof memory.content === 'string' && memory.content.trim()
        ? [memory]
        : []);
}

function compactRecognitionTelemetry(value: unknown, includeVisionOperations: boolean): Record<string, unknown> | unknown {
  if (!isRecord(value)) return value;
  const {
    receivedFrames: _rf, processedFrames: _pf, freshResults: _fr,
    freshResultsPerSecond: _frps, droppedFrames: _df, staleFrames: _sf,
    queueDepth: _qd, queueWaitMs: _qw, inferenceMs: _im,
    processedFps: _pfps, freshFps: _ffps, maxFrameAgeMs: _mfa,
    rateBasis: _rb, rateScope: _rs, processingReportedAt: _pra,
    processingAgeMs: _pa, model: _model, backend: _backend,
    visionOperations,
    ...rest
  } = value;
  const sourceFrame = isRecord(rest.sourceFrame)
    ? (() => {
        const { gatewayInstance: _gi, ...frame } = rest.sourceFrame;
        return frame;
      })()
    : rest.sourceFrame;
  return {
    ...rest,
    ...(sourceFrame !== undefined ? { sourceFrame } : {}),
    ...(includeVisionOperations && visionOperations !== undefined ? { visionOperations } : {}),
  };
}

export function compactEnvironmentPayload(
  env: unknown,
  options: {
    includeExpressions: boolean;
    includeProgramSteps: boolean;
    includeLocomotionMeasurement: boolean;
    includeActiveMovementUpdates: boolean;
    includeVisionOperations: boolean;
  },
): unknown {
  if (!isRecord(env)) return env;
  const capabilities = isRecord(env.capabilities) ? (() => {
    const { expressionLibrary, ...rest } = env.capabilities;
    const projectedExpressions = options.includeExpressions && Array.isArray(expressionLibrary)
      ? expressionLibrary.map(entry => isRecord(entry) && typeof entry.name === 'string'
        ? { name: entry.name, ...(typeof entry.label === 'string' ? { label: entry.label } : {}) }
        : entry)
      : undefined;
    const locomotion = isRecord(rest.locomotion) ? (() => {
      if (options.includeProgramSteps) return rest.locomotion;
      const { programSteps: _programSteps, ...restLocomotion } = rest.locomotion;
      return restLocomotion;
    })() : rest.locomotion;
    return {
      ...rest,
      ...(projectedExpressions !== undefined ? { expressionLibrary: projectedExpressions } : {}),
      ...(locomotion !== undefined ? { locomotion } : {}),
    };
  })() : env.capabilities;
  const state = isRecord(env.state) ? (() => {
    const {
      locomotionMeasurement,
      freestyleMovement: _freestyleMovement,
      spatialCuriosity: _spatialCuriosity,
      lastAudioResult: _lastAudioResult,
      lastAudioUtterance: _lastAudioUtterance,
      activeMovementUpdates,
      ...restState
    } = env.state;
    let nextState: Record<string, unknown> = {
      ...restState,
      ...(options.includeActiveMovementUpdates && activeMovementUpdates !== undefined ? { activeMovementUpdates } : {}),
      ...(options.includeLocomotionMeasurement && locomotionMeasurement !== undefined
        ? { locomotionMeasurement: compactLocomotionMeasurement(locomotionMeasurement) }
        : {}),
    };
    if (isRecord(nextState.recognition)) {
      nextState = {
        ...nextState,
        recognition: compactRecognitionTelemetry(nextState.recognition, options.includeVisionOperations),
      };
    }
    if (isRecord(nextState.gateway) && isRecord(nextState.gateway.selectedRobot)) {
      const { status: _rawStatus, ...selectedRobot } = nextState.gateway.selectedRobot;
      nextState = { ...nextState, gateway: { ...nextState.gateway, selectedRobot } };
    }
    return nextState;
  })() : env.state;
  const recognition = isRecord(env.recognition)
    ? compactRecognitionTelemetry(env.recognition, options.includeVisionOperations)
    : env.recognition;
  return {
    ...env,
    capabilities,
    state,
    ...(recognition !== undefined ? { recognition } : {}),
  };
}
