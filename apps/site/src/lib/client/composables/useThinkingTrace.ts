/**
 * Thinking Trace Composable
 * Displays progress and reasoning supplied by the active task stream
 */

import { writable, derived, type Readable } from 'svelte/store';

export interface UseThinkingTraceOptions {
  /**
   * Reactive count of active reasoning stages (hides generic thinking indicator while stages are shown)
   */
  reasoningStagesCount?: Readable<number>;
}

/**
 * Thinking Trace Composable
 * Provides reactive state and methods for thinking trace visualization
 */
export function useThinkingTrace(options: UseThinkingTraceOptions = {}) {
  // Svelte stores for reactive state
  const trace = writable<string[]>([]);
  const statusLabel = writable<string>('🤔 Thinking…');
  const active = writable<boolean>(false);
  const internalReasoningStagesCount = writable<number>(0);
  const reasoningStagesCount = options.reasoningStagesCount ?? internalReasoningStagesCount;

  // Derived stores for computed values
  const steps = derived(trace, $trace => $trace.join('\n\n'));
  const showIndicator = derived(
    [active, trace, reasoningStagesCount],
    ([$active, $trace, $stagesCount]) => $active && $stagesCount === 0 && $trace.length > 0
  );

  /**
   * Stop thinking trace (called when LLM processing completes)
   */
  function stop(): void {
    active.set(false);
    trace.set([]);
  }

  /**
   * Set trace directly (for SSE stream handler)
   */
  function setTrace(newTrace: string[]): void {
    trace.set(newTrace);
  }

  /**
   * Set status label directly (for SSE stream handler)
   */
  function setStatusLabel(label: string): void {
    statusLabel.set(label);
  }

  /**
   * Set active state directly (for SSE stream handler)
   */
  function setActive(isActive: boolean): void {
    active.set(isActive);
  }

  /**
   * Update trace by appending new message (for SSE stream handler)
   */
  function appendTrace(message: string, limit = 10): void {
    trace.update($trace => [...$trace, message].slice(-limit));
  }

  /**
   * Update the internal reasoning stages count when no external store was supplied
   */
  function setReasoningStagesCount(count: number): void {
    internalReasoningStagesCount.set(count);
  }

  return {
    // Stores
    trace,
    statusLabel,
    active,
    steps,
    showIndicator,

    // Methods
    stop,
    setTrace,
    setStatusLabel,
    setActive,
    appendTrace,
    setReasoningStagesCount,
  };
}
