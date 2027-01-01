const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DISPLAY_STATUS_ONLY_KEYS = new Set([
  'display_ready',
  'face',
  'face_style',
  'face_hue',
  'face_tint_all',
  'face_style_saved',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function projectSelectorRobotStatus(status: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(status).filter(([key]) => !DISPLAY_STATUS_ONLY_KEYS.has(key)),
  );
}

export function projectSelectorState(value: unknown): unknown {
  if (!isRecord(value)) return value;
  // Gateway transport diagnostics stay in the observation store. Model context
  // describes the selected body, preserving its reported state without a token
  // or field-count cutoff. Other environment state remains intact.
  // Recognition has one read-time projection below the environment envelope.
  // A saved raw perception here would contradict that projection after telemetry.
  const { perception: _perception, spatialCuriosity: _spatialCuriosity, ...state } = value;
  const body = isRecord(value.body) ? value.body : null;
  const gateway = isRecord(value.gateway) ? value.gateway : null;
  const robots = isRecord(gateway?.robots) ? gateway.robots : null;
  const selected = typeof body?.robotId === 'string'
    && !UNSAFE_KEYS.has(body.robotId)
    && robots
    && Object.hasOwn(robots, body.robotId)
    ? robots[body.robotId]
    : null;
  const robot = isRecord(selected) ? selected : null;
  const measurement = isRecord(state.locomotionMeasurement) ? state.locomotionMeasurement : null;
  const position = isRecord(measurement?.position) ? measurement.position : null;
  // A dashboard preview is image content, not a textual position measurement.
  // Project old stored observations as well without mutating their source evidence.
  const { depthPreview: _depthPreview, ...positionEvidence } = position ?? {};
  return {
    ...state,
    ...(measurement && position ? { locomotionMeasurement: { ...measurement, position: positionEvidence } } : {}),
    ...(gateway && robots ? {
      gateway: { selectedRobot: robot ? {
        robotId: body!.robotId,
        ...(robot.epoch !== undefined ? { epoch: robot.epoch } : {}),
        model: robot.model,
        profile: robot.profile,
        mode: robot.mode,
        connectionState: robot.connection_state,
        activeWalk: robot.active_walk,
        posture: robot.posture ?? null,
        lastTerminal: robot.last_terminal,
        ...(isRecord(robot.status) ? { status: projectSelectorRobotStatus(robot.status) } : {}),
        motorOutput: isRecord(robot.status) ? {
          output_ready: robot.status.output_ready ?? null,
          servoPwmOutputEnabled: robot.status.output_armed ?? null,
          output_fault: robot.status.output_fault ?? null,
          timestamp: robot.status.status_received_at ?? null,
        } : null,
      } : null },
    } : {}),
    ...(isRecord(value.activeMovementUpdates) ? {
      activeMovementUpdates: { version: value.activeMovementUpdates.version,
        available: value.activeMovementUpdates.available, controls: value.activeMovementUpdates.controls },
    } : {}),
  };
}
