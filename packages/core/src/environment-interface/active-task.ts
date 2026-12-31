import type {
  EnvironmentAction,
  EnvironmentFeedback,
  EnvironmentLocomotionGoal,
  EnvironmentObservation,
  EnvironmentVisualFrame,
  EnvironmentNormalizedBox,
  EnvironmentLocomotionMeasurement,
} from './types.js'
import { recognitionImageAssociation, type EnvironmentPerception } from './perception.js'
import { normalizeEnvironmentTargetBox } from './visual-approach.js'
import { callLLM } from '../models/model-router.js'
import type { ImageRelativeTargetSighting, LocomotionStallTracker } from './locomotion-goal.js'

export {
  PRE_DISPATCH_TRANSLATION_CLEARANCE_METRES,
  effectiveForwardClearanceMetres,
  evaluatePreDispatchTranslationObstacle,
  hasFreshDepthSpatial,
  summarizeDepthSpatialClearance,
  summarizeEgocentricRingHazard,
  type DepthSpatialClearance,
  type EgocentricRingHazard,
  type EgocentricRingMotionMode,
  type PreDispatchTranslationObstacleBlock,
} from './spatial-clearance.js'

export {
  IMAGE_RELATIVE_COAST_WINDOW_MS,
  IMAGE_RELATIVE_REACQUIRE_WINDOW_MS,
  IMAGE_RELATIVE_SCAN_HALF_WINDOW_MS,
  evaluateLocomotionGoal,
  normalizeLocomotionGoal,
  trackLocomotionProgress,
  type ImageRelativeTargetSighting,
  type LocomotionStallTracker,
} from './locomotion-goal.js'

export type EnvironmentVisionStep =
  | { kind: 'vision'; operation: 'acquire'; target: string; referenceFrameId?: string }
  | { kind: 'vision'; operation: 'search'; labels: string[] }
  | { kind: 'vision'; operation: 'select'; frameId: string; box: EnvironmentNormalizedBox; description: string }
  | { kind: 'vision'; operation: 'release' }
export type EnvironmentTaskSteering = { label: string; gain: number; trackId?: string }

/** One complete program, owned by the existing MetaHuman execution. */
export type EnvironmentTaskStep =
  | EnvironmentVisionStep
  | { kind: 'action'; action: Partial<EnvironmentAction> }
  | { kind: 'behavior'; target: string; completionCriteria: string;
      motion: Partial<EnvironmentAction> | null; candidateLabels: string[];
      identifyEveryFrames: number; steering: EnvironmentTaskSteering | null }
export interface EnvironmentTaskProgram { steps: EnvironmentTaskStep[] }
export interface ActiveTaskIdentification {
  matchesTarget: boolean
  completionSatisfied: boolean
  outcome: 'positive' | 'negative' | 'ambiguous'
  description: string
  evidence: string
}
export interface ActiveTaskContinuation {
  program: EnvironmentTaskProgram
  decision: import('./task-selection.js').EnvironmentTaskDecision
  state: ActiveTaskState
}
export interface InstructionInterpretation {
  executionId: string
  sessionId: string
  revision: number
  motionId?: string
  stepIndex: number
  body: string
  route?: Record<string, unknown>
  response?: string
  memory?: Record<string, unknown>
}

/** The existing gateway dispatch fence includes manual commands and reconnects. */
export function interpretationBody(observation?: EnvironmentObservation): string {
  const updates = observation?.state?.activeMovementUpdates as Record<string, any> | undefined
  const gateway = observation?.state?.gateway as any
  const robots = gateway?.robots && typeof gateway.robots === 'object' && !Array.isArray(gateway.robots)
    ? gateway.robots as Record<string, any>
    : undefined
  const robotId = typeof updates?.robotId === 'string' ? updates.robotId : undefined
  const robot = robotId && robotId !== '__proto__' && robotId !== 'constructor' && robotId !== 'prototype'
    && robots && Object.hasOwn(robots, robotId)
    ? robots[robotId]
    : undefined
  return JSON.stringify([observation?.sessionId, updates?.gatewayInstance, updates?.robotId,
    updates?.epoch, robot?.body_command_sequence])
}

export interface ActiveTaskState {
  depthDemand?: { consumerId: string; effectId?: string; ready: boolean };
  locomotionTargetAcquired?: boolean;
  locomotion?: { initial: EnvironmentLocomotionMeasurement; latest: EnvironmentLocomotionMeasurement;
    reached: boolean; incomplete?: string; progress?: Record<string, unknown>; stall?: LocomotionStallTracker;
    lastSeenTarget?: ImageRelativeTargetSighting; awaitingStartupReferenceId?: string; startupReanchorCount?: number };

  personLoss?: {
    startedAt: number
    expiresAt: number
    reason: 'absent' | 'ambiguous'
    lastFrame?: string
    lastObservedAt?: number
    lastExpiresAt?: number
    firstObservedAt?: number
    consecutive: number
    candidateFrame?: string
    windowExpired?: boolean
    resumeRejection?: string
  }
  stepIndex: number
  completedActionId?: string
  motionId?: string
  action?: Partial<EnvironmentAction>
  accepted?: boolean
  coarticulationGated?: boolean
  actuationStartedAtMs?: number
  snapshotId?: string
  identificationEffectId?: string
  visionEffectId?: string
  targetFrameEffectId?: string
  targetFrameLookupAttempted?: string
  planningRequired?: boolean
  acquisition?: ActiveTaskAcquisition
  visionResult?: Record<string, unknown>
  queryId?: string
  image?: EnvironmentVisualFrame
  perception?: EnvironmentPerception
  trackingFeedback?: { status: 'current' | 'unavailable'; queryId?: string; observedAt?: string; expiresAt?: string }
  steeringOffset?: number
  lastIdentifiedFrame?: number
  identification?: ActiveTaskIdentification
  updateRevision: number
  desiredControls?: string
  acknowledgedControls?: string
  pendingControls?: { commandId: string; motionId: string; revision: number; controls: string }
  awaitingReplacement?: boolean
  steeringResult?: EnvironmentFeedback
  retrySteering?: boolean
  captureCompleted?: boolean
  captureRequestedAt?: string
  identificationRequest?: { effectId: string; frameId: string; stepIndex: number; gatewayInstance?: unknown; epoch?: unknown; expiresAt?: string }
  perceptionOutcome?: ActiveTaskIdentification['outcome'] | 'failed' | 'stale'
  visualCompletionSatisfied?: boolean
  objectiveComplete?: boolean
  finishRequestedAt?: number
  cancellationRequestedAt?: number
  stopReason?: 'arrived' | 'interrupted'
  deadlineEffectId?: string
  deadlineAt?: number
  done?: boolean
  interpretationFence?: string
  instructionRevision?: number
  interpretation?: InstructionInterpretation & { effectId: string }
  interpretationResult?: InstructionInterpretation
  interpretationError?: string
  userInput?: Record<string, unknown>
  observation?: EnvironmentObservation
  feedback?: EnvironmentFeedback
  failure?: EnvironmentFeedback
  identificationError?: unknown
  pendingEvents?: Array<{ kind: string; payload: unknown; actionId?: string }>
  capturedFrameIds?: string[]
  evidence: string[]
}

/** A source-frame identity, scoped across gateway restarts and reconnects. */
export function personFrameKey(perception: EnvironmentPerception): string {
  return JSON.stringify([perception.gatewayInstance, perception.robotId, perception.epoch, perception.frameCounter])
}

/** Update only the existing execution checkpoint; recognition never grants resume. */
export function observeSinglePerson(state: ActiveTaskState, now: number): void {
  const perception = state.perception
  const fresh = perception && Date.parse(perception.observedAt) <= now && now < Date.parse(perception.expiresAt)
  const people = fresh ? perception.objects.filter(object => object.label.toLowerCase() === 'person') : []
  if (!state.personLoss && fresh && people.length !== 1) {
    state.personLoss = { startedAt: now, expiresAt: now + 3000,
      reason: people.length === 0 ? 'absent' : 'ambiguous', consecutive: 0 }
    state.identificationError = 'Single-person behavior lost an unambiguous candidate; owned cancellation required'
    state.objectiveComplete = false
  }
  const loss = state.personLoss
  if (!loss) return
  if (now >= loss.expiresAt) loss.windowExpired = true
  if (!fresh || loss.windowExpired) {
    loss.consecutive = 0; delete loss.firstObservedAt; delete loss.candidateFrame
    return
  }
  const key = personFrameKey(perception)
  // Re-reading a frame cannot count as more evidence or renew the window.
  if (key === loss.lastFrame) return
  const observedAt = Date.parse(perception.observedAt)
  const previousTuple = loss.lastFrame
    ? JSON.parse(loss.lastFrame) as [unknown, unknown, unknown, number]
    : null
  const sameSource = Boolean(
    previousTuple
    && previousTuple[0] === perception.gatewayInstance
    && previousTuple[1] === perception.robotId
    && previousTuple[2] === perception.epoch,
  )
  const advance = previousTuple ? (perception.frameCounter - previousTuple[3]) >>> 0 : 1
  if (sameSource && (advance === 0 || advance >= 0x80000000 || observedAt <= loss.lastObservedAt!)) return
  const consecutive = loss.lastObservedAt !== undefined && observedAt > loss.lastObservedAt
    && observedAt <= loss.lastExpiresAt!
    && sameSource
  if (people.length !== 1 || !people[0].box || !consecutive) {
    loss.consecutive = 0; delete loss.firstObservedAt; delete loss.candidateFrame
  }
  // An older source frame cannot qualify a candidate, even if delivered late.
  if (people.length === 1 && people[0].box && (loss.lastObservedAt === undefined || observedAt > loss.lastObservedAt)) {
    loss.firstObservedAt ??= observedAt
    loss.consecutive += 1
    if (loss.consecutive >= 3 && observedAt - loss.firstObservedAt >= 1000) loss.candidateFrame = key
  }
  loss.lastFrame = key; loss.lastObservedAt = observedAt; loss.lastExpiresAt = Date.parse(perception.expiresAt)
}

export interface ActiveTaskImageRequest {
  target: string; objective: string; completionCriteria: string
  image: EnvironmentVisualFrame; perception?: EnvironmentPerception
  purpose?: 'evaluate' | 'locate'
  referenceImage?: EnvironmentVisualFrame
}
export interface ActiveTaskAcquisition {
  purpose: 'locate'
  frame: Pick<EnvironmentVisualFrame, 'id' | 'timestamp' | 'metadata'>
  outcome: 'found' | 'not_found' | 'ambiguous'
  candidates: Array<{ box: EnvironmentNormalizedBox; description: string; evidence: string }>
}

// Owner-approved wording: Ainekio docs/audits/VISION_TRACKING_INTEGRATION.md.
const TARGET_ACQUISITION_INSTRUCTION = 'Locate the requested target in the supplied robot image. The target description and any supplied reference image describe what is being sought. Return an outcome of found, not_found, or ambiguous, and candidates with normalized image boxes (x, y, width, height), a description, and visible supporting evidence. Coordinates refer to the supplied robot image. Distinguish identifying an object category from identifying the particular object requested. Use the supplied image association when interpreting detector metadata. Report ambiguity when the image does not establish which candidate is intended. This result describes this image; it does not establish current tracking, physical location, task completion, or robot movement. For every box, x and y are the left and top edges divided by the image width and height; width and height are the box dimensions divided by those same image dimensions. All four values are fractions between 0 and 1, and x + width and y + height must not exceed 1. For example, a box covering the middle half of the image is {"x":0.25,"y":0.25,"width":0.5,"height":0.5}. Do not return pixel coordinates, a 0–1000 coordinate scale, or right/bottom edges in the width/height fields.';

export function identifyActiveTaskImage(input: ActiveTaskImageRequest & { purpose: 'locate' }, signal: AbortSignal): Promise<ActiveTaskAcquisition>
export function identifyActiveTaskImage(input: ActiveTaskImageRequest & { purpose?: 'evaluate' }, signal: AbortSignal): Promise<ActiveTaskIdentification>
export function identifyActiveTaskImage(input: ActiveTaskImageRequest, signal: AbortSignal): Promise<ActiveTaskIdentification | ActiveTaskAcquisition>
/** One finite Coordinator job; it has no command or task-completion authority. */
export async function identifyActiveTaskImage(input: ActiveTaskImageRequest, signal: AbortSignal): Promise<ActiveTaskIdentification | ActiveTaskAcquisition> {
  if (!input.image.dataUrl) throw new Error('Image identification requires the correlated image bytes')
  const response = await callLLM({
    role: 'environmentVision', cognitiveMode: 'environment', signal,
    messages: [
      { role: 'system', content: input.purpose === 'locate' ? TARGET_ACQUISITION_INSTRUCTION : 'Evaluate the supplied target and completion criteria using this image. Detector labels are hints, never evidence of identity. Return matchesTarget, completionSatisfied, outcome (positive, negative, or ambiguous), description, and evidence. Positive requires visible evidence of the target AND satisfaction of the supplied completion criteria. Negative and ambiguous cannot satisfy completion. A capture receipt is not evidence of finding a target. Describe uncertainty explicitly. You do not command the robot.' },
      { role: 'user', content: [
        { type: 'text', text: JSON.stringify({ target: input.target, objective: input.objective,
          completionCriteria: input.completionCriteria, perception: input.perception,
          ...recognitionImageAssociation(input.perception ? {
            robotId: input.perception.robotId, gatewayInstance: input.perception.gatewayInstance,
            epoch: input.perception.epoch, counter: input.perception.frameCounter,
          } : null, [input.image]),
          frame: { id: input.image.id, timestamp: input.image.timestamp, metadata: input.image.metadata },
          ...(input.referenceImage ? { referenceImage: { id: input.referenceImage.id, timestamp: input.referenceImage.timestamp } } : {}) }) },
        { type: 'image_url', image_url: { url: input.image.dataUrl! } },
        ...(input.referenceImage?.dataUrl ? [{ type: 'image_url' as const, image_url: { url: input.referenceImage.dataUrl } }] : []),
      ] },
    ],
    options: { enableThinking: false, format: 'json', jsonSchema: input.purpose === 'locate' ? {
      type: 'object', additionalProperties: false, required: ['outcome', 'candidates'],
      properties: {
        outcome: { type: 'string', enum: ['found', 'not_found', 'ambiguous'] },
        candidates: { type: 'array', items: { type: 'object', additionalProperties: false,
          required: ['box', 'description', 'evidence'], properties: {
            box: { type: 'object', additionalProperties: false, required: ['x', 'y', 'width', 'height'],
              properties: Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, { type: 'number', minimum: 0, maximum: 1 }])) },
            description: { type: 'string' }, evidence: { type: 'string' },
          } } },
      },
    } : { type: 'object', additionalProperties: false,
      required: ['matchesTarget', 'completionSatisfied', 'outcome', 'description', 'evidence'], properties: {
        matchesTarget: { type: 'boolean' }, description: { type: 'string' }, evidence: { type: 'string' },
        completionSatisfied: { type: 'boolean' }, outcome: { type: 'string', enum: ['positive', 'negative', 'ambiguous'] },
      } } },
  })
  if (input.purpose === 'locate') {
    const result = JSON.parse(response.content) as ActiveTaskAcquisition
    if (!result || !['found', 'not_found', 'ambiguous'].includes(result.outcome)
      || !Array.isArray(result.candidates) || result.candidates.some(candidate => !candidate
        || typeof candidate.description !== 'string' || typeof candidate.evidence !== 'string')) {
      throw new Error('Target acquisition returned an invalid result')
    }
    return { purpose: 'locate', outcome: result.outcome,
      frame: { id: input.image.id, timestamp: input.image.timestamp, metadata: input.image.metadata },
      candidates: result.candidates.map(candidate => ({ box: normalizeEnvironmentTargetBox(candidate.box),
        description: candidate.description, evidence: candidate.evidence })) }
  }
  const result = JSON.parse(response.content) as ActiveTaskIdentification
  if (!result || typeof result.matchesTarget !== 'boolean' || typeof result.description !== 'string' || !result.description.trim()
    || typeof result.evidence !== 'string' || !result.evidence.trim() || typeof result.completionSatisfied !== 'boolean'
    || !['positive', 'negative', 'ambiguous'].includes(result.outcome)
    || (result.outcome === 'positive' ? !result.matchesTarget || !result.completionSatisfied : result.completionSatisfied)) {
    throw new Error('Image identification returned an invalid or contradictory result')
  }
  return result
}
