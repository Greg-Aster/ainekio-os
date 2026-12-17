import {
  queueEnvironmentBridgeText,
  reconcileEnvironmentVisualRead,
} from './command-stream-bus.js';
import {
  registerEnvironmentTextStreamSink,
  registerVisualReadReconciler,
} from '../durable-execution/runtime-hooks.js';

registerEnvironmentTextStreamSink(queueEnvironmentBridgeText);
registerVisualReadReconciler(reconcileEnvironmentVisualRead);

export {
  getEnvironmentBridgeStatePath,
  readEnvironmentBridgeState,
  writeEnvironmentBridgeState,
} from './bridge-state-persistence.js';

export {
  recordEnvironmentLocomotionMeasurement,
  recordEnvironmentPerception,
  getEnvironmentPerception,
} from './sensor-wake-bridge.js';

export {
  setEnvironmentBridgeEnabled,
  subscribeEnvironmentActions,
  subscribeEnvironmentBridgeState,
  getEnvironmentActionSubscriberCount,
  queueEnvironmentBridgeText,
  drainEnvironmentBridgeText,
  getActiveEnvironmentDepthConsumer,
  reconcileEnvironmentDepthDemands,
  dispatchEnvironmentVisualReads,
  recordEnvironmentVisualReadResult,
  reconcileEnvironmentVisualRead,
} from './command-stream-bus.js';

export {
  summarizeEnvironmentBridgeState,
  getEnvironmentActionContext,
  sanitizeEnvironmentBridgeObservation,
  recordEnvironmentObservation,
  applyRobotStatusToEnvironmentObservation,
  recordEnvironmentRobotStatus,
  publishEnvironmentObservation,
  touchEnvironmentSession,
  resolveEnvironmentSessionId,
  getLatestEnvironmentObservation,
  getLatestEnvironmentVisual,
} from './session-presence.js';

export {
  prepareEnvironmentCommand,
  enqueueEnvironmentAction,
  enqueueConnectedEnvironmentStops,
  pendingEnvironmentCancellations,
  dispatchEnvironmentActions,
  releaseEnvironmentStreamWork,
  recordEnvironmentActionResult,
} from './action-dispatch.js';

export type { RecordedEnvironmentActionResult } from './action-dispatch.js';
