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
