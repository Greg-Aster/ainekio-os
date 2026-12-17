import type { EnvironmentVisualFrame } from '../types/environment.js';

/** Receipt timing describes delivery, not the identity of captured evidence. */
export function withoutEnvironmentDeliveryTiming(
  value: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const metadata = { ...value };
  delete metadata.actionTiming;
  delete metadata.actionStageDurations;
  return Object.keys(metadata).length ? metadata : undefined;
}

export function immutableEnvironmentVisualFrame(frame: EnvironmentVisualFrame): EnvironmentVisualFrame {
  return { ...frame, metadata: withoutEnvironmentDeliveryTiming(frame.metadata) };
}
