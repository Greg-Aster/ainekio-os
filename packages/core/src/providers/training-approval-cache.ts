import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { TrainingCandidateSummary } from '../training/training-schema.js';
import { ENCRYPTED_EXTENSION } from '../security/encryption.js';

const LIVE_SERVING_APPROVAL_TTL_MS = 60_000;
const MAX_APPROVED_TRAINING_CACHE_ENTRIES = 64;
const TINY_REVIEW_DIGEST_MAX_BYTES = 256 * 1024;

interface ApprovalStatTarget {
  filePath: string;
  optional?: boolean;
  isDirectory?: boolean;
  hashSmallContent?: boolean;
}

interface CachedTrainingApproval {
  username: string;
  provider: string;
  endpoint: string;
  model: string;
  candidate: TrainingCandidateSummary;
  runDir: string;
  candidateDir: string;
  stampTargets: ApprovalStatTarget[];
  stamp: string;
  liveServingVerified: boolean;
  verifiedAt: number;
}

const approvedTrainingCache = new Map<string, CachedTrainingApproval>();
let llamaCppInvalidationHookRegistered = false;

function isStrictPathWithin(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function normalizeApprovalEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '');
}

async function ensureLlamaCppInvalidationHook(): Promise<void> {
  if (llamaCppInvalidationHookRegistered) return;
  llamaCppInvalidationHookRegistered = true;
  try {
    const { registerLlamaCppCacheInvalidationListener } = await import('./llama-cpp.js');
    registerLlamaCppCacheInvalidationListener(({ endpoint, model }) => {
      invalidateTrainingApprovalCache({
        provider: 'llama-cpp',
        ...(endpoint ? { endpoint } : {}),
        ...(model ? { model } : {}),
      });
    });
  } catch {
    llamaCppInvalidationHookRegistered = false;
  }
}

/**
 * Invalidate cached `assertTrainingModelApproved` entries.
 * Called automatically on review mutations and on llama.cpp adapter/transport errors.
 */
export function invalidateTrainingApprovalCache(scope?: {
  username?: string;
  provider?: string;
  endpoint?: string;
  model?: string;
}): void {
  if (!scope || (!scope.username && !scope.provider && !scope.endpoint && !scope.model)) {
    approvedTrainingCache.clear();
    return;
  }
  const normalizedEndpoint = scope.endpoint ? normalizeApprovalEndpoint(scope.endpoint) : undefined;
  for (const [key, entry] of approvedTrainingCache.entries()) {
    if (scope.username && entry.username !== scope.username) continue;
    if (scope.provider && entry.provider !== scope.provider) continue;
    if (normalizedEndpoint && entry.endpoint !== normalizedEndpoint) continue;
    if (scope.model && entry.model !== scope.model) continue;
    approvedTrainingCache.delete(key);
  }
}

function buildApprovalStampTargets(
  runDir: string,
  candidateDir: string,
  artifactNames: string[],
): ApprovalStatTarget[] {
  const targets: ApprovalStatTarget[] = [
    { filePath: runDir, isDirectory: true },
    { filePath: candidateDir, isDirectory: true },
    { filePath: path.join(runDir, 'run.json') },
    { filePath: path.join(runDir, 'review.json'), optional: true, hashSmallContent: true },
    { filePath: path.join(runDir, `review.json${ENCRYPTED_EXTENSION}`), optional: true, hashSmallContent: true },
    { filePath: path.join(runDir, 'config.json') },
    { filePath: path.join(runDir, 'dataset-manifest.json') },
    { filePath: path.join(candidateDir, 'training-result.json') },
    { filePath: path.join(candidateDir, 'artifact-evaluation.json') },
  ];
  const seen = new Set(targets.map(item => item.filePath));
  for (const name of [...artifactNames].sort()) {
    const filePath = path.join(candidateDir, name);
    if (!seen.has(filePath)) {
      seen.add(filePath);
      targets.push({ filePath });
    }
  }
  return targets;
}

function computeApprovalStamp(
  runDir: string,
  candidateDir: string,
  targets: ApprovalStatTarget[],
): string | null {
  try {
    if (fs.realpathSync(runDir) !== runDir) return null;
    const realCandidateDir = fs.realpathSync(candidateDir);
    if (realCandidateDir !== candidateDir || !isStrictPathWithin(realCandidateDir, runDir)) {
      return null;
    }
    const parts: Array<string[]> = [];
    for (const target of targets) {
      let lstat: fs.BigIntStats;
      try {
        lstat = fs.lstatSync(target.filePath, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && target.optional) {
          parts.push([target.filePath, 'ENOENT']);
          continue;
        }
        return null;
      }
      if (lstat.isSymbolicLink()) return null;
      if (target.isDirectory) {
        if (!lstat.isDirectory()) return null;
        parts.push([
          target.filePath,
          String(lstat.dev),
          String(lstat.ino),
          String(lstat.size),
          String(lstat.mtimeNs),
          String(lstat.ctimeNs),
        ]);
        continue;
      }
      if (!lstat.isFile()) return null;
      const realFile = fs.realpathSync(target.filePath);
      if (!isStrictPathWithin(realFile, runDir) || realFile === runDir) return null;
      const stat = fs.statSync(realFile, { bigint: true });
      const row = [
        target.filePath,
        realFile,
        String(stat.dev),
        String(stat.ino),
        String(stat.size),
        String(stat.mtimeNs),
        String(stat.ctimeNs),
      ];
      if (target.hashSmallContent && stat.size <= BigInt(TINY_REVIEW_DIGEST_MAX_BYTES)) {
        row.push(createHash('sha256').update(fs.readFileSync(realFile)).digest('hex'));
      }
      parts.push(row);
    }
    return JSON.stringify(parts);
  } catch {
    return null;
  }
}

export function readCachedTrainingApproval(cacheKey: string): TrainingCandidateSummary | null {
  const cached = approvedTrainingCache.get(cacheKey);
  if (!cached) return null;
  const liveExpired = cached.liveServingVerified && (Date.now() - cached.verifiedAt >= LIVE_SERVING_APPROVAL_TTL_MS);
  const currentStamp = liveExpired
    ? null
    : computeApprovalStamp(cached.runDir, cached.candidateDir, cached.stampTargets);
  if (currentStamp !== null && currentStamp === cached.stamp) {
    return { ...cached.candidate };
  }
  approvedTrainingCache.delete(cacheKey);
  return null;
}

export async function storeCachedTrainingApproval(params: {
  cacheKey: string;
  username: string;
  provider: string;
  endpoint: string;
  model: string;
  candidate: TrainingCandidateSummary;
  runDir: string;
  candidateDir: string;
  artifactNames: string[];
  liveServingVerified: boolean;
}): Promise<void> {
  if (params.provider === 'llama-cpp') {
    await ensureLlamaCppInvalidationHook();
  }
  const stampTargets = buildApprovalStampTargets(params.runDir, params.candidateDir, params.artifactNames);
  const stamp = computeApprovalStamp(params.runDir, params.candidateDir, stampTargets);
  if (stamp === null) return;
  approvedTrainingCache.set(params.cacheKey, {
    username: params.username,
    provider: params.provider,
    endpoint: normalizeApprovalEndpoint(params.endpoint),
    model: params.model,
    candidate: { ...params.candidate },
    runDir: params.runDir,
    candidateDir: params.candidateDir,
    stampTargets,
    stamp,
    liveServingVerified: params.liveServingVerified,
    verifiedAt: Date.now(),
  });
  if (approvedTrainingCache.size > MAX_APPROVED_TRAINING_CACHE_ENTRIES) {
    approvedTrainingCache.delete(approvedTrainingCache.keys().next().value!);
  }
}
