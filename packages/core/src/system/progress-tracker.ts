/**
 * Progress Tracker - Real-time progress monitoring for long-running operations
 *
 * Features:
 * - JSON status file updated in real-time
 * - Stage tracking (dataset, upload, training, download, etc.)
 * - Progress percentages and ETAs
 * - Error state tracking
 * - Heartbeat timestamps to detect hung processes
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { systemPaths } from '../storage/path-builder.js';

const SAFE_OPERATION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function validateOperationName(operation: string): string {
  if (typeof operation !== 'string' || !SAFE_OPERATION_PATTERN.test(operation) || operation.includes('..')) {
    throw new Error(`Invalid progress operation name: ${String(operation)}`);
  }
  return operation;
}

export interface ProgressStage {
  name: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';
  progress?: number; // 0-100
  message?: string;
  startTime?: string;
  endTime?: string;
  error?: string;
}

export interface ProgressState {
  operation: string; // e.g., "lora-training-2025-10-28"
  overallStatus: 'starting' | 'running' | 'completed' | 'failed';
  overallProgress: number; // 0-100
  currentStage: string;
  stages: ProgressStage[];
  startTime: string;
  lastHeartbeat: string;
  endTime?: string;
  metadata?: Record<string, any>;
  error?: string;
}

export class ProgressTracker {
  private state: ProgressState;
  private statusFilePath: string;
  private heartbeatInterval?: NodeJS.Timeout;

  constructor(operation: string, stages: string[], statusDir?: string) {
    validateOperationName(operation);
    const dir = path.resolve(statusDir || path.join(systemPaths.logs, 'status'));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Progress status directory is not a regular directory: ${dir}`);
    }
    fs.chmodSync(dir, 0o700);

    const statusFilePath = path.resolve(dir, `${operation}.json`);
    if (!statusFilePath.startsWith(dir + path.sep)) {
      throw new Error(`Invalid progress status path for operation: ${operation}`);
    }
    this.statusFilePath = statusFilePath;

    const now = new Date().toISOString();
    this.state = {
      operation,
      overallStatus: 'starting',
      overallProgress: 0,
      currentStage: stages[0] || 'unknown',
      stages: stages.map(name => ({
        name,
        status: 'pending',
        progress: 0,
      })),
      startTime: now,
      lastHeartbeat: now,
    };

    try {
      this.save();
      this.startHeartbeat();
    } catch (error) {
      this.stopHeartbeat();
      throw error;
    }
  }

  private startHeartbeat() {
    // Update heartbeat every 10 seconds without keeping the process alive
    this.heartbeatInterval = setInterval(() => {
      this.state.lastHeartbeat = new Date().toISOString();
      this.save();
    }, 10000);
    this.heartbeatInterval.unref?.();
  }

  private save() {
    const tmpPath = `${this.statusFilePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      fs.chmodSync(tmpPath, 0o600);
      fs.renameSync(tmpPath, this.statusFilePath);
    } catch (err) {
      console.error(`[ProgressTracker] Failed to write status file: ${err}`);
    } finally {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
    }
  }

  setMetadata(metadata: Record<string, any>) {
    this.state.metadata = { ...this.state.metadata, ...metadata };
    this.save();
  }

  startStage(stageName: string, message?: string) {
    const stage = this.state.stages.find(s => s.name === stageName);
    if (!stage) {
      console.warn(`[ProgressTracker] Stage not found: ${stageName}`);
      return;
    }

    stage.status = 'in_progress';
    stage.progress = 0;
    stage.message = message;
    stage.startTime = new Date().toISOString();

    this.state.currentStage = stageName;
    this.state.overallStatus = 'running';
    this.updateOverallProgress();

    console.log(`[ProgressTracker] 🚀 Stage started: ${stageName}${message ? ` - ${message}` : ''}`);
    this.save();
  }

  updateStage(stageName: string, progress: number, message?: string) {
    const stage = this.state.stages.find(s => s.name === stageName);
    if (!stage) return;

    stage.progress = Math.min(100, Math.max(0, progress));
    if (message) stage.message = message;

    this.updateOverallProgress();

    console.log(`[ProgressTracker] 📊 ${stageName}: ${progress}%${message ? ` - ${message}` : ''}`);
    this.save();
  }

  completeStage(stageName: string, message?: string) {
    const stage = this.state.stages.find(s => s.name === stageName);
    if (!stage) return;

    stage.status = 'completed';
    stage.progress = 100;
    if (message) stage.message = message;
    stage.endTime = new Date().toISOString();

    this.updateOverallProgress();

    console.log(`[ProgressTracker] ✅ Stage completed: ${stageName}${message ? ` - ${message}` : ''}`);
    this.save();
  }

  failStage(stageName: string, error: string) {
    try {
      const stage = this.state.stages.find(s => s.name === stageName);
      if (!stage) return;

      stage.status = 'failed';
      stage.error = error;
      stage.endTime = new Date().toISOString();

      this.state.overallStatus = 'failed';
      this.state.error = error;
      this.state.endTime = stage.endTime;

      console.error(`[ProgressTracker] ❌ Stage failed: ${stageName} - ${error}`);
      this.save();
    } finally {
      this.stopHeartbeat();
    }
  }

  skipStage(stageName: string, reason?: string) {
    const stage = this.state.stages.find(s => s.name === stageName);
    if (!stage) return;

    stage.status = 'skipped';
    stage.message = reason;

    console.log(`[ProgressTracker] ⏭️  Stage skipped: ${stageName}${reason ? ` - ${reason}` : ''}`);
    this.save();
  }

  private updateOverallProgress() {
    const completedWeight = this.state.stages.filter(s => s.status === 'completed').length;
    const inProgressStages = this.state.stages.filter(s => s.status === 'in_progress');

    let inProgressWeight = 0;
    for (const stage of inProgressStages) {
      inProgressWeight += (stage.progress || 0) / 100;
    }

    const totalStages = this.state.stages.filter(s => s.status !== 'skipped').length;
    this.state.overallProgress = totalStages > 0
      ? Math.round(((completedWeight + inProgressWeight) / totalStages) * 100)
      : 0;
  }

  complete(message?: string) {
    try {
      this.state.overallStatus = 'completed';
      this.state.overallProgress = 100;
      this.state.endTime = new Date().toISOString();
      if (message) this.state.metadata = { ...this.state.metadata, completionMessage: message };

      console.log(`[ProgressTracker] 🎉 Operation completed: ${this.state.operation}`);
      this.save();
    } finally {
      this.stopHeartbeat();
    }
  }

  fail(error: string) {
    try {
      this.state.overallStatus = 'failed';
      this.state.error = error;
      this.state.endTime = new Date().toISOString();

      console.error(`[ProgressTracker] 💥 Operation failed: ${this.state.operation} - ${error}`);
      this.save();
    } finally {
      this.stopHeartbeat();
    }
  }

  private stopHeartbeat() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = undefined;
    }
  }

  getState(): ProgressState {
    return { ...this.state };
  }

  getStatusFilePath(): string {
    return this.statusFilePath;
  }
}
