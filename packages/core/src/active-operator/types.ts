import type { AutonomyMode } from '../queue/types.js';

/** Configuration for the active autonomy mode. */
export interface ActiveOperatorConfig {
  autonomyMode: AutonomyMode;
  semiAssessmentMinutes: number;
  modeUpdatedAt?: string;
  /** When true, computes and records Salience Governor recommendations without suppressing Full Auto LLM assessments. */
  salienceShadowMode?: boolean;
}

export const DEFAULT_CONFIG: ActiveOperatorConfig = {
  autonomyMode: 'reactive',
  semiAssessmentMinutes: 5,
};

export type OperatorMode = AutonomyMode;
