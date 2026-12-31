import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { systemPaths } from '../storage/path-builder.js';

const activityDir = path.join(systemPaths.logs, 'run');
const activityFile = path.join(activityDir, 'last-activity.json');

export const ACTIVITY_STATE_FILE = activityFile;

export interface SystemActivityState {
  timestamp: number;
  username?: string;
}

export function recordSystemActivity(timestamp: number = Date.now(), username?: string): number {
  const tmpFile = `${activityFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(activityDir, { recursive: true, mode: 0o700 });
    const dirStat = fs.lstatSync(activityDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Activity directory is not a regular directory: ${activityDir}`);
    }
    fs.chmodSync(activityDir, 0o700);
    const state: SystemActivityState = { timestamp };
    if (username) {
      state.username = username;
    }
    fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.chmodSync(tmpFile, 0o600);
    fs.renameSync(tmpFile, activityFile);
  } catch (error) {
    console.warn('[system-activity] Failed to record activity:', error);
  } finally {
    try { fs.rmSync(tmpFile, { force: true }); } catch {}
  }
  return timestamp;
}

export function readSystemActivityState(): SystemActivityState | null {
  try {
    if (!fs.existsSync(activityFile)) {
      return null;
    }
    const raw = fs.readFileSync(activityFile, 'utf-8');
    const parsed = JSON.parse(raw);
    const timestamp = typeof parsed?.timestamp === 'number' && Number.isFinite(parsed.timestamp)
      ? parsed.timestamp
      : NaN;
    const username = typeof parsed?.username === 'string' && parsed.username ? parsed.username : undefined;
    if (!Number.isFinite(timestamp) && !username) return null;
    return { timestamp, ...(username ? { username } : {}) };
  } catch (error) {
    console.warn('[system-activity] Failed to read activity state:', error);
    return null;
  }
}

export function readSystemActivityTimestamp(): number | null {
  const state = readSystemActivityState();
  return state && Number.isFinite(state.timestamp) ? state.timestamp : null;
}

/**
 * Read the last active username from system activity state
 */
export function readLastActiveUsername(): string | null {
  return readSystemActivityState()?.username || null;
}
