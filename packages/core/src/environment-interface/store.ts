import {
  queueEnvironmentBridgeText,
  reconcileEnvironmentDepthDemands,
  reconcileEnvironmentVisualRead,
} from './command-stream-bus.js';
import { summarizeEnvironmentBridgeState } from './session-presence.js';
import { recordEnvironmentActionResult } from './action-dispatch.js';
import {
  registerEnvironmentTextStreamSink,
  registerVisualReadReconciler,
} from '../durable-execution/runtime-hooks.js';
import { registerEnvironmentBridgeHooks } from '../queue/runtime-hooks.js';
import { registerEnvironmentInterfaceWorkHandlers } from './work-handlers.js';

registerEnvironmentTextStreamSink(queueEnvironmentBridgeText);
registerVisualReadReconciler(reconcileEnvironmentVisualRead);
registerEnvironmentBridgeHooks({
  reconcileDepthDemands: reconcileEnvironmentDepthDemands,
  summarizeBridgeState: summarizeEnvironmentBridgeState,
  recordActionResult: recordEnvironmentActionResult,
});
registerEnvironmentInterfaceWorkHandlers();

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
  suspendStationaryEnvironmentDepthDemand,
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
  classifyEnvironmentObservationCognition,
  flushExternalActionReceiptDiagnostics,
  lookupDurableActionDispatch,
  recordExternalActionReceiptsIgnored,
  type DurableActionDispatchLookup,
} from './receipt-correlation.js';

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
