/**
 * GPU Status API Handlers
 *
 * Unified handlers for GPU status monitoring.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

interface GPUInfo {
  index: number;
  name: string;
  memory: {
    total: number;
    used: number;
    free: number;
    usedPercent: number;
    freePercent: number;
  };
  utilization: {
    gpu: number;
    memory: number;
  };
}

interface GPUProcess {
  pid: number;
  name: string;
  memory: number;
}

function parseFiniteNonNegativeInt(raw: string | undefined): number {
  const value = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * GET /api/gpu-status - Get measured GPU status (owner only)
 */
export async function handleGetGpuStatus(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req?.user?.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }
  if (req.user.role !== 'owner') {
    return { status: 403, error: 'Owner role required' };
  }

  try {
    // Get GPU information asynchronously, honoring request cancellation
    const { stdout: gpuQuery } = await execFileAsync('nvidia-smi', [
      '--query-gpu=index,name,memory.total,memory.used,memory.free,utilization.gpu,utilization.memory',
      '--format=csv,noheader,nounits',
    ], { encoding: 'utf8', timeout: 5000, signal: req.signal });

    const lines = gpuQuery.trim().split('\n').filter(line => line.trim());
    const gpus: GPUInfo[] = lines.map(line => {
      const [index, name, total, used, free, gpuUtil, memUtil] = line
        .split(',')
        .map(s => s.trim());

      const totalNum = parseFiniteNonNegativeInt(total);
      const usedNum = parseFiniteNonNegativeInt(used);
      const freeNum = parseFiniteNonNegativeInt(free);
      const hasValidTotal = totalNum > 0 && Number.isFinite(totalNum);

      return {
        index: parseFiniteNonNegativeInt(index),
        name: name || 'Unknown GPU',
        memory: {
          total: totalNum,
          used: usedNum,
          free: freeNum,
          usedPercent: hasValidTotal ? Math.round((usedNum * 100) / totalNum) : 0,
          freePercent: hasValidTotal ? Math.round((freeNum * 100) / totalNum) : 0,
        },
        utilization: {
          gpu: parseFiniteNonNegativeInt(gpuUtil),
          memory: parseFiniteNonNegativeInt(memUtil),
        },
      };
    });

    const { stdout: processOutput } = await execFileAsync('nvidia-smi', [
      '--query-compute-apps=pid,process_name,used_memory',
      '--format=csv,noheader',
    ], { encoding: 'utf8', timeout: 5000, signal: req.signal });

    const processes: GPUProcess[] = processOutput
      .trim()
      .split('\n')
      .filter(line => line.trim())
      .map(line => {
        const [pid, name, mem] = line.split(',').map(s => s.trim());
        return {
          pid: parseFiniteNonNegativeInt(pid),
          name: name || 'unknown',
          memory: parseFiniteNonNegativeInt(mem),
        };
      });

    return successResponse({
      available: true,
      gpus,
      processes,
    });
  } catch (error) {
    console.error('[gpu-status] GET error:', error);
    return {
      status: 500,
      error: 'Failed to query GPU status',
    };
  }
}
