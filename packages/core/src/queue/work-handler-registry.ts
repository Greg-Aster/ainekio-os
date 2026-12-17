/**
 * Pure leaf registry for default work handlers registered outside the queue
 * engine layer (dependency inversion).
 *
 * IMPORTANT: Keep this module free of runtime imports so domain modules can
 * register handlers during module initialization without ESM circular-init/TDZ
 * issues.
 */

import type { WorkHandler } from './execution-engine.js';

const defaultWorkHandlers = new Map<string, WorkHandler>();
const subscribers = new Set<() => void>();

export function registerDefaultWorkHandler(handlerId: string, handler: WorkHandler): void {
  if (!handlerId.trim()) throw new Error('Work handler id is required');
  defaultWorkHandlers.set(handlerId, handler);
  for (const listener of subscribers) {
    listener();
  }
}

export function unregisterDefaultWorkHandler(handlerId: string): void {
  defaultWorkHandlers.delete(handlerId);
}

export function getDefaultWorkHandler(handlerId: string): WorkHandler | undefined {
  return defaultWorkHandlers.get(handlerId);
}

export function hasDefaultWorkHandler(handlerId: string): boolean {
  return defaultWorkHandlers.has(handlerId);
}

export function getDefaultWorkHandlerIds(): string[] {
  return [...defaultWorkHandlers.keys()].sort();
}

export function subscribeDefaultWorkHandlers(listener: () => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}
