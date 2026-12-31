import { compactEnvironmentPayload, isRecord, resolveProfileUsername } from './context-builder-helpers.js';
import type { NodeExecutionContext } from '../types.js';
import { projectRobotStatusContext } from '../../robot/robot-status.js';
import type { readRobotStatusLive } from '../../robot/robot-status-live.js';
import { serializeContext } from '../../storage/context-serialization.js';
import { compactLocomotionMeasurement, filterExecutionLoopChurn } from '../../durable-execution/execution-context-helpers.js';
import { isPersonaPromptInjectionEnabled } from '../../persona/persona-lora-lifecycle.js';
import { storageClient } from '../../storage/storage-client.js';
import type { EnvironmentObservation, EnvironmentVisualFrame } from '../../environment-interface/index.js';
import { buildEnvironmentSelectorEnvelope } from '../../environment-interface/task-selection.js';

export interface ConversationContextBuilderParams {
  inputs: Record<string, any>;
  context: NodeExecutionContext;
  useTaskSelectedContext: boolean;
  message: string;
  liveStatus: Awaited<ReturnType<typeof readRobotStatusLive>> | undefined;
  rawInstruction: string;
  suppliedObservation: EnvironmentObservation | null;
  selectedFrames: EnvironmentVisualFrame[];
  selectedImages: any[];
  receivedInput: unknown;
  systemPrompt: string;
}

export function buildConversationContextResult(
  params: ConversationContextBuilderParams,
): Record<string, any> {
  const {
    inputs,
    context,
    useTaskSelectedContext,
    message,
    liveStatus,
    rawInstruction,
    suppliedObservation,
    selectedFrames,
    selectedImages,
    receivedInput,
    systemPrompt,
  } = params;
  const selected = useTaskSelectedContext ? (inputs.selectedContext ?? JSON.parse(message)) : JSON.parse(message);
  const { capabilityRules: _rules, ...evidence } = selected;
  if (evidence.robotStatus?.live && liveStatus) evidence.robotStatus = { ...evidence.robotStatus, live: liveStatus };
  if (evidence.robotStatus) evidence.robotStatus = projectRobotStatusContext(evidence.robotStatus, false);
  if (evidence.currentEnvironment && liveStatus) {
    // Rebuild frame association and ages for this model call, including saved
    // task context. A recent detection is not necessarily in an attached still.
    evidence.currentEnvironment.recognition = JSON.parse(buildEnvironmentSelectorEnvelope({
      instruction: rawInstruction, observation: suppliedObservation,
      visualFrames: selectedFrames.length ? selectedFrames : (inputs.frames ?? []),
      recognition: liveStatus.recognition,
    })).currentEnvironment?.recognition;
  }
  const environment = evidence.currentEnvironment;
  const selectedTask = inputs.selectedTask ?? {};
  const taskResult = inputs.taskResult;
  const hasReturnedImages = Array.isArray(inputs.resultImages) && inputs.resultImages.length > 0;
  const returned = taskResult && isRecord(inputs.observation)
    ? JSON.parse(buildEnvironmentSelectorEnvelope({ instruction: evidence.currentInstruction,
        observation: inputs.observation as unknown as EnvironmentObservation,
        visualFrames: hasReturnedImages ? inputs.resultFrames : (selectedFrames.length ? selectedFrames : (inputs.frames ?? [])),
        recognition: liveStatus?.recognition }))
    : undefined;
  // Retain dated input images when this program returned none. Their old
  // frame times remain explicit alongside the new action evidence.
  if (returned && !hasReturnedImages) returned.currentEnvironment.visualFrames = environment?.visualFrames ?? [];
  const includeLocomotionMeasurement = Boolean(taskResult || selectedTask.program);
  const compactEnvironment = (env: unknown) => compactEnvironmentPayload(env, {
    includeExpressions: false,
    includeProgramSteps: false,
    includeLocomotionMeasurement,
    includeActiveMovementUpdates: false,
    includeVisionOperations: false,
  });
  const compactEvidence = (items: unknown) => {
    if (!Array.isArray(items)) return items;
    return items.map(item => {
      if (typeof item !== 'string' || !item.trimStart().startsWith('{')) return item;
      try {
        const parsed = JSON.parse(item);
        if (!isRecord(parsed)) return item;
        const next: Record<string, unknown> = { ...parsed };
        if (next.initial !== undefined) next.initial = compactLocomotionMeasurement(next.initial);
        if (next.latest !== undefined) next.latest = compactLocomotionMeasurement(next.latest);
        if (isRecord(next.progress)) {
          if (next.latest !== undefined && next.progress.measurement !== undefined) {
            const { measurement: _duplicateLatest, ...restProgress } = next.progress;
            if (Object.keys(restProgress).length > 0) next.progress = restProgress;
            else delete next.progress;
          } else if (next.progress.measurement !== undefined) {
            next.progress = {
              ...next.progress,
              measurement: compactLocomotionMeasurement(next.progress.measurement),
            };
          }
        }
        return next;
      } catch {
        return item;
      }
    });
  };
  const hasCurrentEnvironment = Boolean(returned?.currentEnvironment || evidence.currentEnvironment);
  const includeTelemetrySnapshots = inputs.routingAnalysis?.needsExecutionContext === true || !hasCurrentEnvironment;
  const compactExecution = (exec: unknown) => {
    if (!isRecord(exec) || !Array.isArray(exec.events)) return exec;
    const events = (filterExecutionLoopChurn(exec.events as any[]) as any[])
      .filter(event => {
        if (includeTelemetrySnapshots || !isRecord(event)) return true;
        if (event.kind === 'perception_received') return false;
        if (event.kind === 'observation_received') {
          const payload = isRecord(event.payload) ? event.payload : undefined;
          const obs = isRecord(payload?.environmentObservation) ? payload.environmentObservation : undefined;
          const hasAction = Boolean(event.actionId);
          const hasVisual = Boolean(obs && (obs.visual !== undefined || (Array.isArray(obs.visuals) && obs.visuals.length > 0)));
          const hasFeedback = Boolean(obs && obs.feedback !== undefined);
          return hasAction || hasVisual || hasFeedback;
        }
        return true;
      })
      .map(event => {
        if (!isRecord(event) || !isRecord(event.payload)) return event;
        const payload = event.payload;
        if (event.kind === 'observation_received' && payload.environmentObservation !== undefined) {
          return {
            ...event,
            payload: { ...payload, environmentObservation: compactEnvironment(payload.environmentObservation) },
          };
        }
        if (event.kind === 'perception_received' && payload.locomotionMeasurement !== undefined) {
          return {
            ...event,
            payload: { ...payload, locomotionMeasurement: compactLocomotionMeasurement(payload.locomotionMeasurement) },
          };
        }
        if (event.kind === 'work_result' && isRecord(payload.result) && isRecord(payload.result.result)
          && isRecord(payload.result.result.vision) && payload.result.result.vision.locomotionMeasurement !== undefined) {
          const vision = payload.result.result.vision;
          return {
            ...event,
            payload: {
              ...payload,
              result: {
                ...payload.result,
                result: {
                  ...payload.result.result,
                  vision: { ...vision, locomotionMeasurement: compactLocomotionMeasurement(vision.locomotionMeasurement) },
                },
              },
            },
          };
        }
        return event;
      });
    return { ...exec, events };
  };
  if (evidence.currentEnvironment) evidence.currentEnvironment = compactEnvironment(evidence.currentEnvironment);
  if (evidence.execution) evidence.execution = compactExecution(evidence.execution);
  const conversationOwner = resolveProfileUsername(context);
  const conversationProfileHasModelsRegistry = Boolean(
    conversationOwner
    && conversationOwner !== 'anonymous'
    && storageClient.exists({
      username: conversationOwner,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'models.json',
    }),
  );
  const conversationPromptInjectionEnabled = !conversationProfileHasModelsRegistry
    || isPersonaPromptInjectionEnabled(
      conversationOwner,
      typeof context.cognitiveMode === 'string' ? context.cognitiveMode : undefined,
    );
  if (!conversationPromptInjectionEnabled && 'activePersona' in evidence) {
    delete evidence.activePersona;
  }
  const activePersona = isRecord(inputs.persona) ? (() => {
    const { $schema: _s, version: _v, lastUpdated: _u, learningProvenance: _l, notes: _n, decisionHeuristics: _d, ...rest } = inputs.persona;
    return rest;
  })() : inputs.persona;
  const conversationMessage = serializeContext({ ...evidence,
    ...(inputs.event ? { event: inputs.event } : {}),
    ...(Object.hasOwn(inputs, 'persona') && conversationPromptInjectionEnabled ? { activePersona } : {}),
    ...(Object.hasOwn(inputs, 'robotStatus') && !Array.isArray(inputs.routingAnalysis?.conversationContext)
      ? { robotStatus: projectRobotStatusContext(inputs.robotStatus, false) } : {}),
    ...(Array.isArray(inputs.frames) && !Array.isArray(inputs.routingAnalysis?.conversationContext)
      ? { visualFrames: inputs.frames.map(({ dataUrl: _pixels, url: _url, ...frame }: EnvironmentVisualFrame) => frame) } : {}),
    ...(inputs.goalAssessment ? { goalAssessment: inputs.goalAssessment } : {}),
    ...(inputs.toolWork ? { toolWork: inputs.toolWork } : inputs.routingAnalysis?.needsToolUse === true
      ? { toolWork: { state: 'selected', request: rawInstruction } } : {}),
    ...(returned ? { currentEnvironment: compactEnvironment(returned.currentEnvironment),
      evidenceAvailability: returned.evidenceAvailability } : {}),
    ...(taskResult ? { execution: compactExecution(inputs.execution ?? evidence.execution),
      taskResult: { done: taskResult.done, objectiveComplete: taskResult.objectiveComplete,
        stepIndex: taskResult.stepIndex, evidence: compactEvidence(taskResult.evidence),
        failure: taskResult.failure, identificationError: taskResult.identificationError, capturedFrameIds: taskResult.capturedFrameIds,
        planningRequired: taskResult.planningRequired, acquisition: taskResult.acquisition,
        visionResult: taskResult.visionResult, queryId: taskResult.queryId,
        perception: taskResult.perception } } : {}),
    selectedTask });
  const images = hasReturnedImages ? inputs.resultImages : selectedImages;
  return { receivedInput, selectedContext: evidence, message: conversationMessage, messages: [
    { role: 'system', content: systemPrompt.trim() },
    { role: 'user', content: images.length ? [
      { type: 'text', text: `The attached images are what you saw at the corresponding visualFrames times.\n${conversationMessage}` }, ...images,
    ] : conversationMessage },
  ] };
}
