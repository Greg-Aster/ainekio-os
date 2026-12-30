/**
 * Shared Layer 0 environment data types.
 *
 * Pure zero-dependency types safe for import by engine layers
 * (`durable-execution/`, `queue/`, `infrastructure/`) as well as domain layers.
 */

export interface EnvironmentVisualFrame {
  id: string;
  timestamp: string;
  mimeType?: string;
  url?: string;
  dataUrl?: string;
  width?: number;
  height?: number;
  altText?: string;
  source?: string;
  camera?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

/**
 * Out-of-context street, vehicle, wildlife, and bathroom-fixture COCO labels
 * from passive RT-DETRv2 that frequently misclassify indoor geometry or low-light
 * surfaces. Shared across perception ingestion, SubconsciousCore token assembly,
 * ForegroundMind scene summaries, and passive Environment Mode deltas.
 */
export const IMPLAUSIBLE_COMPANION_AFFORDANCE_LABELS = new Set<string>([
  'aeroplane',
  'airplane',
  'train',
  'boat',
  'bus',
  'truck',
  'car',
  'motorcycle',
  'motorbike',
  'traffic light',
  'fire hydrant',
  'stop sign',
  'parking meter',
  'surfboard',
  'snowboard',
  'skis',
  'skateboard',
  'baseball bat',
  'baseball glove',
  'tennis racket',
  'frisbee',
  'kite',
  'giraffe',
  'elephant',
  'zebra',
  'bear',
  'cow',
  'horse',
  'sheep',
  'toilet',
]);

export function isImplausibleCompanionAffordanceLabel(label: unknown): boolean {
  if (typeof label !== 'string') return false;
  const normalized = label.trim().toLowerCase();
  return normalized.length > 0 && IMPLAUSIBLE_COMPANION_AFFORDANCE_LABELS.has(normalized);
}

export function sanitizePlausibleSceneSummary(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  return raw
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0 && !isImplausibleCompanionAffordanceLabel(part))
    .join(', ');
}
