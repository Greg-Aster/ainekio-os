import type { EnvironmentNormalizedBox } from './types.js';

function record(value: unknown): Record<string, unknown> | null {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalizedNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${label} must be a finite normalized number from 0 to 1`);
  }
  return value;
}

export function normalizeEnvironmentTargetBox(value: unknown): EnvironmentNormalizedBox {
  const box = record(value);
  if (!box) throw new Error('visual target requires a normalized box');
  const x = normalizedNumber(box.x, 'visual target box x');
  const y = normalizedNumber(box.y, 'visual target box y');
  const width = normalizedNumber(box.width, 'visual target box width');
  const height = normalizedNumber(box.height, 'visual target box height');
  if (width <= 0 || height <= 0 || x + width > 1.000001 || y + height > 1.000001) {
    throw new Error('visual target box must have visible area within the frame');
  }
  return { x, y, width, height };
}
