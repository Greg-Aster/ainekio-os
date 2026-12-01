import { defineNode, NodeInputValidationError } from '../types.js';
import { visualObservationOutput } from './visual-observation-output.js';
import type {
  EnvironmentAction,
  EnvironmentObservation,
} from '../../environment-interface/index.js';
import {
  normalizedEnvironmentMotionClass,
  validateEnvironmentSelectorOutput,
} from '../../environment-interface/task-selection.js';

const PHYSICAL_MOTION_ACTIONS = new Set([
  'move',
  'look',
  'jump',
  'requestMotion',
]);

function actionIsAdvertised(
  action: { type?: string },
  observation: EnvironmentObservation | undefined,
): boolean {
  if (!observation) return true;
  return observation.capabilities.actions.includes(action.type as any);
}

function expressionIsAdvertised(action: Partial<EnvironmentAction>, observation: EnvironmentObservation | undefined): boolean {
  return action.type !== 'faceExpression'
    || observation?.capabilities.expressionLibrary?.some(entry => entry.name === action.expression) === true;
}

function isPhysicalMotionAction(action: Partial<EnvironmentAction>): boolean {
  return PHYSICAL_MOTION_ACTIONS.has(action.type ?? '');
}

function motionAdmissionMessage(reason: string): string {
  if (reason === 'action_capability_unavailable') {
    return 'The Environment LLM selected an action that the connected robot does not advertise.';
  }
  if (reason === 'camera_unavailable') {
    return 'The robot camera is not currently available.';
  }
  return '';
}

export const environmentActionParserNode = defineNode({
  id: 'environment_action_parser',
  name: 'Environment Action Parser',
  category: 'environment',
  inputs: [
    { name: 'activeExecutions', type: 'array', optional: true, description: 'Unfinished executions available for steering or cancellation' },
    { name: 'frames', type: 'array', optional: true, description: 'Exact images supplied by the context builder to this model call' },
    { name: 'response', type: 'any', description: 'Structured complete-task selection' },
    { name: 'observation', type: 'object', optional: true, description: 'Observation containing adapter-advertised capabilities' },
    { name: 'sessionId', type: 'string', optional: true, description: 'Default target session' },
    { name: 'robotObserver', type: 'object', optional: true, description: 'Robot Operator cycle from its dedicated input node' },
    { name: 'currentVisualEvidence', type: 'boolean', optional: true, description: 'Whether Environment Image Input verified that the selected frame belongs to this graph run' },
  ],
  outputs: [
    { name: 'selection', type: 'object', description: 'Task selection and its capability admission result for conversation context' },
    { name: 'executionSelection', type: 'object', optional: true, description: 'Existing execution selected for steering or cancellation' },
    { name: 'continueHere', type: 'boolean', description: 'Whether this invocation handles the request instead of forwarding it' },
    { name: 'program', type: 'object', description: 'Complete task program for the canonical active executor' },
    { name: 'visualObservation', type: 'object', description: 'Optional image interpretation independent of the task decision' },
    { name: 'taskDecision', type: 'object', description: 'Validated task decision authored by the Environment LLM' },
    { name: 'actionAdmission', type: 'object', description: 'Typed capability-admission result for diagnostics' },
    { name: 'valid', type: 'boolean', description: 'Whether the complete program was admitted' },
    { name: 'hasResponse', type: 'boolean', description: 'Whether the Environment LLM chose to produce conversation text' },
    { name: 'error', type: 'string', description: 'Parser error message' },
    { name: 'response', type: 'string', description: 'Conversational response separated from the structured action list' },
  ],
  properties: { includeResponse: true },
  propertySchemas: {
    includeResponse: { type: 'boolean', default: true, label: 'Model Includes Conversation',
      description: 'Disable for a task-only model output when a separate conversation node owns speech.' },
  },
  description: 'Validates task selection and capability admission; optionally separates speech from a combined model output.',
  async execute(inputs, context, properties) {
    const sessionId = typeof inputs.sessionId === 'string' ? inputs.sessionId : undefined;
    const observation = inputs.observation && typeof inputs.observation === 'object'
      ? inputs.observation as EnvironmentObservation
      : undefined;
    const validation = validateEnvironmentSelectorOutput(
      inputs.response,
      sessionId,
      Array.isArray(inputs.activeExecutions) ? inputs.activeExecutions : [],
      properties?.includeResponse !== false,
    );
    if (!validation.value) throw new NodeInputValidationError('response',
      `Environment Action Selector output is invalid: ${validation.errors.join('; ')}`,
    );
    const selection = validation.value;
    const transferred = selection.executionDisposition === 'steer';
    const executionSelection = transferred || selection.executionDisposition === 'cancel'
      ? { executionId: selection.targetExecutionId, kind: transferred ? 'user_steering' : 'user_cancelled' }
      : undefined;
    const continuation = context.activeTaskContinuation as import('../../environment-interface/active-task.js').ActiveTaskContinuation | undefined;
    const ownedContinuation = context.environmentInterpretation?.executionId === context.graphExecution?.executionId
      && context.environmentInterpretation ? continuation : undefined;
    if (transferred) return {
      executionSelection, continueHere: Boolean(ownedContinuation), program: ownedContinuation?.program ?? null, taskDecision: ownedContinuation?.decision ?? null,
      visualObservation: null, actionAdmission: null, valid: Boolean(ownedContinuation), hasResponse: false, response: '', error: '',
    };
    const validated = !validation.value.program && continuation && !validation.value.taskDecision?.objectiveComplete
      ? { ...validation.value, program: continuation.program, taskDecision: validation.value.taskDecision ?? continuation.decision }
      : validation.value;
    const visualObservation = visualObservationOutput(validated.visualObservation, inputs.frames);
    const phases = validated.program?.steps ?? [];
    const parsed = { ...validated,
      actions: phases.flatMap(step => step.kind === 'action' ? [step.action] : step.kind === 'behavior' && step.motion !== null ? [step.motion] : []),
    };
    const motionClass = normalizedEnvironmentMotionClass(parsed.taskDecision?.motionClass);
    const unavailableAction = parsed.actions.find(action => !actionIsAdvertised(action, observation));
    const unavailableExpression = parsed.actions.find(action => !expressionIsAdvertised(action, observation));
    const supportedParsedActions = parsed.actions.filter(action => (
      actionIsAdvertised(action, observation)
      && expressionIsAdvertised(action, observation)
    ));
    let admissionBlockedReason = '';
    if (unavailableAction?.type === 'captureImage') {
      admissionBlockedReason = 'camera_unavailable';
    } else if (unavailableAction) {
      admissionBlockedReason = 'action_capability_unavailable';
    } else if (unavailableExpression) {
      admissionBlockedReason = 'expression_unavailable';
    }
    const admissionBlocked = Boolean(admissionBlockedReason);
    const movementError = admissionBlockedReason === 'expression_unavailable'
      ? 'The selected expression is not in the advertised expression library.' : motionAdmissionMessage(admissionBlockedReason);
    // A response coupled to a rejected action cannot be presented as a
    // truthful result. The transport error remains available through error
    // and actionAdmission; this node does not replace model speech with a
    // hard-coded conversational message.
    const response = admissionBlocked ? '' : parsed.response || '';
    const valid = !admissionBlocked && Boolean(parsed.program);
    const actionAdmission = supportedParsedActions.some(isPhysicalMotionAction) || admissionBlocked
      ? {
          kind: 'environment_action_admission',
          admitted: !admissionBlocked,
          motionClass,
          reason: admissionBlockedReason,
          requiredCapability: null,
        }
      : null;
    const taskDecision = parsed.taskDecision;
    return {
      selection: { program: parsed.program, taskDecision, executionSelection: executionSelection ?? null,
        actionAdmission, error: movementError, visualObservation },
      executionSelection,
      continueHere: true,
      program: valid ? parsed.program : null,
      taskDecision,
      visualObservation,
      actionAdmission,
      valid,
      hasResponse: Boolean(response.trim()),
      error: valid
        ? ''
        : movementError,
      response,
    };
  },
});
