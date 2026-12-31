/**
 * Step-scoped GraphNodeExecution adapter over ExecutionStore.commitStep().
 *
 * Stages outbox dispatches, frames, tasks, observations, and contiguous
 * processed event IDs for atomic commit inside `ExecutionStore.commitStep()`,
 * with zero LangGraph Pregel or ExecutionCheckpointer dependencies.
 */

import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js';
import type { GraphNodeExecution } from '../durable-execution/graph-contract.js';
import type { ExecutionStore } from '../durable-execution/store.js';
import type {
  DispatchIntent,
  ExecutionEvent,
  ExecutionObjective,
  ExecutionTransition,
} from '../durable-execution/types.js';
import type { EnvironmentVisualFrame } from '../types/environment.js';
import type { ObservationHistoryQuery, VisualObservationRecord } from '../robot/visual-observation.js';

export class StepWaitSignal {
  readonly isStepWait = true;
  constructor(readonly reason: string) {}
}

export function isStepWaitSignal(value: unknown): value is StepWaitSignal {
  return Boolean(value && typeof value === 'object' && (value as StepWaitSignal).isStepWait === true);
}

export interface DurableStepHandle {
  store: ExecutionStore;
  executionId: string;
  username: string;
}

export interface StepExecutionCollector {
  readonly execution: GraphNodeExecution | undefined;
  readonly dispatches: DispatchIntent[];
  readonly frames: EnvironmentVisualFrame[];
  readonly observations: VisualObservationRecord[];
  readonly retainedObservations: VisualObservationRecord[];
  readonly processedEventIds: string[];
  getTask(): ExecutionObjective | undefined;
  getConsumedSeq(): number;
  markConsumedThrough(events: readonly ExecutionEvent[]): void;
  events(): ExecutionEvent[];
  pendingEvents(): ExecutionEvent[];
  hasSideEffects(): boolean;
  mergeFrom(other: StepExecutionCollector): void;
  toTransition(transitionId: string): ExecutionTransition | undefined;
}

export function createStepCollector(
  durable: DurableStepHandle | undefined,
  occurrenceId: string,
  initialProcessedSeq: number,
  signal?: AbortSignal,
): StepExecutionCollector {
  const dispatches: DispatchIntent[] = [];
  const framesById = new Map<string, EnvironmentVisualFrame>();
  const observations: VisualObservationRecord[] = [];
  const retainedObservations: VisualObservationRecord[] = [];
  const processedEventIds: string[] = [];
  let stagedTask: ExecutionObjective | undefined;
  let consumedSeq = initialProcessedSeq;

  const listAllEvents = (): ExecutionEvent[] => (durable ? durable.store.events(durable.executionId, 0) : []);
  const listPendingEvents = (): ExecutionEvent[] => (durable ? durable.store.events(durable.executionId, consumedSeq) : []);

  const markConsumedThrough = (events: readonly ExecutionEvent[]): void => {
    if (!durable || events.length === 0) return;
    let maxSeq = consumedSeq;
    for (const ev of events) {
      if (ev.sequence > maxSeq) maxSeq = ev.sequence;
    }
    if (maxSeq <= consumedSeq) return;
    // Always acknowledge a contiguous prefix from initialProcessedSeq through maxSeq.
    const contiguous = durable.store
      .events(durable.executionId, initialProcessedSeq)
      .filter(ev => ev.sequence <= maxSeq);
    processedEventIds.length = 0;
    for (const ev of contiguous) processedEventIds.push(ev.eventId);
    consumedSeq = maxSeq;
  };

  const scopedOccurrenceId = durable ? `${durable.executionId}:${occurrenceId}` : occurrenceId;
  const execution: GraphNodeExecution | undefined = durable
    ? {
        executionId: durable.executionId,
        occurrenceId: scopedOccurrenceId,
        dispatch(intent: Omit<DispatchIntent, 'effectId'>): DispatchIntent {
          const effectId = `${scopedOccurrenceId}:dispatch:${dispatches.length}`;
          const full: DispatchIntent = { ...intent, effectId };
          dispatches.push(full);
          return full;
        },
        async callGraph(childGraph: SvelteFlowGraph, childContext: Record<string, any>) {
          const { runGraph } = await import('../graph/graph-runtime.js');
          return runGraph({
            graph: childGraph,
            context: childContext,
            signal,
          });
        },
        waitForEvent(reason = 'step_wait'): ExecutionEvent {
          const pending = listPendingEvents();
          if (pending.length === 0) {
            throw new StepWaitSignal(reason);
          }
          const next = pending[0]!;
          markConsumedThrough([next]);
          return next;
        },
        activeExecutions() {
          if (!durable.username) return [];
          return durable.store.active(durable.username).map(record => {
            const entry = durable.store.entryOrNull(record.executionId);
            const instruction = typeof entry?.context?.userMessage === 'string' ? entry.context.userMessage : '';
            const sourceObs = entry?.context?.environmentObservation;
            return {
              executionId: record.executionId,
              status: record.status,
              graphId: record.definition.graphId,
              ...(record.waitingReason ? { waitingReason: record.waitingReason } : {}),
              instruction,
              canSteer: record.steerable !== false,
              ...(sourceObs && typeof sourceObs === 'object'
                ? {
                    sourceObservation: {
                      ...(typeof sourceObs.id === 'string' ? { id: sourceObs.id } : {}),
                      sessionId: String(sourceObs.sessionId ?? ''),
                      timestamp: String(sourceObs.timestamp ?? ''),
                      ...(sourceObs.state?.bodyEvent !== undefined ? { bodyEvent: sourceObs.state.bodyEvent } : {}),
                    },
                  }
                : {}),
              task: durable.store.task(record.executionId),
            };
          });
        },
        task(): ExecutionObjective | null {
          return stagedTask ?? durable.store.task(durable.executionId);
        },
        recordTask(task: ExecutionObjective): void {
          stagedTask = task;
        },
        events: listAllEvents,
        pendingEvents: listPendingEvents,
        frame(id: string): EnvironmentVisualFrame | null {
          return framesById.get(id) ?? durable.store.frame(durable.executionId, id);
        },
        recordFrames(newFrames: EnvironmentVisualFrame[]): void {
          for (const frame of newFrames) {
            if (frame?.id && !framesById.has(frame.id)) {
              framesById.set(frame.id, frame);
            }
          }
        },
        observationHistory(query: ObservationHistoryQuery): VisualObservationRecord[] {
          const result = durable.store.readObservationHistory(durable.executionId, query);
          for (const frame of result.frames) {
            if (frame?.id && !framesById.has(frame.id)) framesById.set(frame.id, frame);
          }
          for (const obs of result.observations) {
            if (!retainedObservations.some(existing => existing.observationId === obs.observationId)) {
              retainedObservations.push(obs);
            }
          }
          return result.observations;
        },
        recordObservation(obs: VisualObservationRecord): void {
          observations.push(obs);
        },
      }
    : undefined;

  return {
    execution,
    dispatches,
    get frames() {
      return [...framesById.values()];
    },
    observations,
    retainedObservations,
    processedEventIds,
    getTask: () => stagedTask,
    getConsumedSeq: () => consumedSeq,
    markConsumedThrough,
    events: listAllEvents,
    pendingEvents: listPendingEvents,
    hasSideEffects: () =>
      dispatches.length > 0
      || framesById.size > 0
      || observations.length > 0
      || retainedObservations.length > 0
      || processedEventIds.length > 0
      || Boolean(stagedTask),
    mergeFrom(other: StepExecutionCollector): void {
      for (const d of other.dispatches) {
        if (!dispatches.some(existing => existing.effectId === d.effectId)) dispatches.push(d);
      }
      for (const f of other.frames) {
        if (f?.id && !framesById.has(f.id)) framesById.set(f.id, f);
      }
      for (const o of other.observations) observations.push(o);
      for (const ro of other.retainedObservations) retainedObservations.push(ro);
      if (other.getTask() && !stagedTask) stagedTask = other.getTask();
      if (other.getConsumedSeq() > consumedSeq && durable) {
        const contiguous = durable.store
          .events(durable.executionId, initialProcessedSeq)
          .filter(ev => ev.sequence <= other.getConsumedSeq());
        processedEventIds.length = 0;
        for (const ev of contiguous) processedEventIds.push(ev.eventId);
        consumedSeq = other.getConsumedSeq();
      }
    },
    toTransition(transitionId: string): ExecutionTransition | undefined {
      const transition: ExecutionTransition = {
        transitionId,
        ...(processedEventIds.length > 0 ? { processedEventIds: [...processedEventIds] } : {}),
        ...(dispatches.length > 0 ? { dispatches: [...dispatches] } : {}),
        ...(stagedTask ? { task: stagedTask } : {}),
        ...(framesById.size > 0 ? { frames: [...framesById.values()] } : {}),
        ...(observations.length > 0 ? { observations: [...observations] } : {}),
        ...(retainedObservations.length > 0 ? { retainedObservations: [...retainedObservations] } : {}),
      };
      return transition;
    },
  };
}
