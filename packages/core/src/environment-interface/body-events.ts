import type { EnvironmentObservation } from './types.js'

/**
 * All physical body events (`wake`, `tipped`, `rapid_movement`, `servo_stall`, and custom
 * body events) route into unified `Environment Mode` (`origin: "body_event"`).
 */
export function resolveBodyEventGraph(_observation: EnvironmentObservation): 'environment' {
  return 'environment'
}
