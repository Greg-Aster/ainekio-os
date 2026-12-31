import fs from 'node:fs';
import path from 'node:path';
import { timestamp } from '../storage/paths.js';
import { storageClient } from '../storage/storage-client.js';
import { auditDataChange } from '../system/audit.js';
import {
  encrypt,
  isProfileEncrypted,
  isProfileUnlocked,
  ENCRYPTED_EXTENSION,
} from '../security/encryption.js';
import { getProfileStorageConfig } from '../auth/users.js';
import { safeWriteJSON } from '../storage/safe-file.js';
import { assertProfileMemoryAvailable } from '../system/locks.js';
import { validateEvent } from './memory-validation.js';
import {
  matchesEpisodicSourceHash,
  toToolParameters,
  type EpisodicDeleteResult,
  type EpisodicEvent,
  type EpisodicEventMetadata,
  type EpisodicMemoryCurationUpdate,
  type EpisodicMemoryMetadataUpdate,
  type EpisodicMemoryUpdateResult,
  type EpisodicValidationPatch,
  type EpisodicValidationRecord,
  type EpisodicValidationUpdateResult,
  type ToolParameters,
} from './memory-types.js';
import {
  assertNoEscapingSymlink,
  encryptionKeyForRecord,
  episodicRootFor,
  isEpisodicRecordFilename,
  isPathWithin,
  parseEpisodicRecord,
  resolveEpisodicRecordPath,
} from './memory-episodic-scan.js';

export function updateEpisodicMemoryMetadata(
  input: EpisodicMemoryMetadataUpdate | EpisodicMemoryCurationUpdate,
): EpisodicMemoryUpdateResult {
  if (!input.username.trim()) throw new Error('Episodic memory update requires a username');
  assertProfileMemoryAvailable(input.username);
  if (!input.expectedId.trim()) throw new Error('Episodic memory update requires an expected memory id');
  if (!input.metadata || typeof input.metadata !== 'object' || Array.isArray(input.metadata)) {
    throw new Error('Episodic memory metadata update must be an object');
  }
  const metadata = input.metadata;
  const metadataKeys = Object.keys(metadata);
  const curation = 'curated' in metadata;
  if ('curated' in metadata) {
    if (input.tags !== undefined || input.entities !== undefined
        || metadataKeys.some(key => !['curated', 'curatedAt', 'curatorRecordId', 'curatorRecordFile',
          'curatorSourceHash', 'curatorPolicyVersion', 'curationStatus'].includes(key))) {
      throw new Error('Episodic memory update contains fields outside the Curator contract');
    }
    if (metadata.curated !== true || !Number.isFinite(Date.parse(metadata.curatedAt))
        || typeof metadata.curatorRecordId !== 'string' || !metadata.curatorRecordId.trim()
        || typeof metadata.curatorRecordFile !== 'string' || !/^[A-Za-z0-9._-]+\.json$/.test(metadata.curatorRecordFile)
        || typeof metadata.curatorSourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(metadata.curatorSourceHash)
        || !Number.isSafeInteger(metadata.curatorPolicyVersion) || metadata.curatorPolicyVersion < 1
        || !['accepted', 'rejected'].includes(metadata.curationStatus)) {
      throw new Error('Episodic memory Curator metadata is invalid');
    }
  } else {
    if (!Array.isArray(input.tags) || !input.tags.every(value => typeof value === 'string')) {
      throw new Error('Episodic memory tags must be an array of strings');
    }
    if (!Array.isArray(input.entities) || !input.entities.every(value => typeof value === 'string')) {
      throw new Error('Episodic memory entities must be an array of strings');
    }
    if (metadataKeys.some(key => !['processed', 'processedAt', 'model', 'organizerStatus'].includes(key))) {
      throw new Error('Episodic memory update contains metadata outside the Organizer contract');
    }
    if (metadata.processed !== true
        || !metadata.processedAt
        || Number.isNaN(Date.parse(metadata.processedAt))) {
      throw new Error('Episodic memory Organizer metadata requires a valid processed timestamp');
    }
    if (typeof metadata.model !== 'undefined' && typeof metadata.model !== 'string') {
      throw new Error('Episodic memory Organizer model must be a string');
    }
    if (!['updated', 'skipped', 'no-content'].includes(metadata.organizerStatus)) {
      throw new Error('Episodic memory Organizer status is invalid');
    }
  }

  const root = episodicRootFor(input.username, { forWrite: true });
  const fullPath = resolveEpisodicRecordPath(root, input.relativePath);
  assertNoEscapingSymlink(root, fullPath, 'Episodic memory path');
  const realRoot = fs.realpathSync(root);
  const realPath = fs.realpathSync(fullPath);
  if (!realPath.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Episodic memory path escapes its profile root: ${input.relativePath}`);
  }

  const current = parseEpisodicRecord(input.username, fullPath, input.relativePath);
  if (current.id !== input.expectedId) {
    throw new Error(`Episodic memory identity changed before update: ${input.relativePath}`);
  }
  if ('curated' in metadata && !matchesEpisodicSourceHash(current, metadata.curatorSourceHash)) {
    throw new Error(`Episodic memory source changed after Curator review: ${input.relativePath}`);
  }

  let updatedMetadata: EpisodicEventMetadata = { ...current.metadata, ...input.metadata };
  if ('curated' in metadata) {
    const previous = current.metadata ?? {};
    const savedReviews = previous.curatorReviews;
    const reviews: ToolParameters = savedReviews && typeof savedReviews === 'object' && !Array.isArray(savedReviews)
      ? { ...savedReviews } : {};
    if (typeof previous.curatorRecordId === 'string' && !reviews[previous.curatorRecordId]) {
      reviews[previous.curatorRecordId] = toToolParameters({
        recordFile: previous.curatorRecordFile, sourceHash: previous.curatorSourceHash,
        policyVersion: previous.curatorPolicyVersion, status: previous.curationStatus,
        reviewedAt: previous.curatedAt,
      });
    }
    reviews[metadata.curatorRecordId] = {
      recordFile: metadata.curatorRecordFile, sourceHash: metadata.curatorSourceHash,
      policyVersion: metadata.curatorPolicyVersion, status: metadata.curationStatus,
      reviewedAt: metadata.curatedAt,
    };
    updatedMetadata = { ...current.metadata, curated: true, curatedAt: metadata.curatedAt, curatorReviews: reviews };
    for (const key of ['curatorRecordId', 'curatorRecordFile', 'curatorSourceHash', 'curatorPolicyVersion', 'curationStatus']) {
      delete updatedMetadata[key];
    }
  }
  const candidate: EpisodicEvent = {
    ...current,
    ...(curation ? {} : { tags: input.tags, entities: input.entities }),
    metadata: updatedMetadata,
  };
  const validation = validateEvent(candidate);
  if (!validation.valid || !validation.sanitized) {
    throw new Error(`Invalid enriched memory: ${validation.errors.join('; ')}`);
  }
  if (validation.warnings.length > 0) {
    throw new Error(`Enriched memory requires normalization: ${validation.warnings.join('; ')}`);
  }
  const durable: EpisodicEvent = {
    ...current,
    tags: validation.sanitized.tags,
    entities: validation.sanitized.entities,
    metadata: updatedMetadata,
  };

  const encrypted = input.relativePath.endsWith(ENCRYPTED_EXTENSION);
  if (encrypted) {
    const key = encryptionKeyForRecord(input.username, input.relativePath);
    safeWriteJSON(fullPath, encrypt(Buffer.from(JSON.stringify(durable, null, 2), 'utf8'), key));
  } else {
    const encryptionConfig = getProfileStorageConfig(input.username)?.encryption;
    if (encryptionConfig?.type === 'aes256') {
      encryptionKeyForRecord(input.username, input.relativePath);
    }
    safeWriteJSON(fullPath, durable);
  }

  auditDataChange({
    type: 'update',
    resource: 'episodic-memory-metadata',
    path: input.relativePath,
    actor: curation ? 'curator' : 'organizer',
    details: {
      eventId: durable.id,
      tagCount: durable.tags?.length ?? 0,
      entityCount: durable.entities?.length ?? 0,
      encrypted,
    },
  });

  return { relativePath: input.relativePath, encrypted, event: durable };
}


function createNotFoundError(message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  return error;
}

function resolveEpisodicMutationTarget(username: string, relPath: string): {
  username: string;
  root: string;
  profileRoot: string;
  logicalRelativePath: string;
  targetRelativePath: string;
  targetFullPath: string;
  plainFullPath: string;
  encryptedFullPath: string;
} {
  const normalizedUsername = typeof username === 'string' ? username.trim() : '';
  if (!normalizedUsername || normalizedUsername === 'anonymous') {
    throw new Error('Episodic memory operation requires an authenticated username');
  }
  assertProfileMemoryAvailable(normalizedUsername);

  const resolved = storageClient.resolvePath({
    username: normalizedUsername,
    category: 'memory',
    subcategory: 'episodic',
  });
  if (!resolved.success || !resolved.path || !resolved.profileRoot) {
    throw new Error(resolved.error || `Cannot resolve episodic memory path for ${normalizedUsername}`);
  }
  if (resolved.usingFallback) {
    throw new Error(
      `Write blocked: profile is in read-only fallback mode (${resolved.error || 'primary storage unavailable'})`
    );
  }
  const status = storageClient.status(normalizedUsername);
  if (!status.available) {
    throw new Error(status.error || 'Profile is locked. Please unlock with your encryption password.');
  }
  if (isProfileEncrypted(resolved.profileRoot) && !isProfileUnlocked(resolved.profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.');
  }

  const root = path.resolve(resolved.path);
  const profileRoot = path.resolve(resolved.profileRoot);
  assertNoEscapingSymlink(profileRoot, root, 'Episodic memory root');

  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('Episodic memory path must be a non-empty relative path');
  }
  const normalizedRelPath = relPath.replace(/\\/g, '/');
  resolveEpisodicRecordPath(root, normalizedRelPath);

  const explicitEncrypted = normalizedRelPath.endsWith(ENCRYPTED_EXTENSION);
  const logicalRelativePath = explicitEncrypted
    ? normalizedRelPath.slice(0, -ENCRYPTED_EXTENSION.length)
    : normalizedRelPath;
  const encryptedRelativePath = `${logicalRelativePath}${ENCRYPTED_EXTENSION}`;

  const plainFullPath = resolveEpisodicRecordPath(root, logicalRelativePath);
  const encryptedFullPath = resolveEpisodicRecordPath(root, encryptedRelativePath);
  assertNoEscapingSymlink(root, plainFullPath, 'Episodic memory path');
  assertNoEscapingSymlink(root, encryptedFullPath, 'Episodic memory path');

  const encryptedExists = fs.existsSync(encryptedFullPath);
  const plainExists = fs.existsSync(plainFullPath);

  let targetRelativePath: string;
  let targetFullPath: string;
  if (explicitEncrypted) {
    if (!encryptedExists) {
      throw createNotFoundError(`Episodic memory file not found: ${normalizedRelPath}`);
    }
    targetRelativePath = encryptedRelativePath;
    targetFullPath = encryptedFullPath;
  } else if (encryptedExists) {
    targetRelativePath = encryptedRelativePath;
    targetFullPath = encryptedFullPath;
  } else if (plainExists) {
    targetRelativePath = logicalRelativePath;
    targetFullPath = plainFullPath;
  } else {
    throw createNotFoundError(`Episodic memory file not found: ${normalizedRelPath}`);
  }

  const realRoot = fs.realpathSync(root);
  const realTarget = fs.realpathSync(targetFullPath);
  if (!isPathWithin(realTarget, realRoot) || realTarget === realRoot) {
    throw new Error(`Episodic memory path escapes its profile root: ${normalizedRelPath}`);
  }
  const stats = fs.statSync(realTarget);
  if (!stats.isFile()) {
    throw new Error(`Episodic memory target is not a file: ${normalizedRelPath}`);
  }

  return {
    username: normalizedUsername,
    root,
    profileRoot,
    logicalRelativePath,
    targetRelativePath,
    targetFullPath: realTarget,
    plainFullPath,
    encryptedFullPath,
  };
}

/**
 * Delete one episodic memory file through the canonical profile, confinement,
 * lock, fallback, and encryption owners. Supports both `.json` and `.json.enc`.
 */
export function deleteEpisodicMemoryFile(username: string, relPath: string): EpisodicDeleteResult {
  const target = resolveEpisodicMutationTarget(username, relPath);
  fs.unlinkSync(target.targetFullPath);

  // If caller targeted the logical .json path and both encrypted + plaintext copies
  // somehow coexisted, also remove the plaintext copy so no unencrypted duplicate remains.
  if (
    !relPath.endsWith(ENCRYPTED_EXTENSION) &&
    target.targetFullPath === target.encryptedFullPath &&
    fs.existsSync(target.plainFullPath)
  ) {
    assertNoEscapingSymlink(target.root, target.plainFullPath, 'Episodic memory path');
    fs.unlinkSync(target.plainFullPath);
  }

  const encrypted = target.targetRelativePath.endsWith(ENCRYPTED_EXTENSION);
  auditDataChange({
    type: 'delete',
    resource: 'episodic-memory',
    path: target.targetRelativePath,
    actor: target.username,
    details: { encrypted },
  });

  return {
    deleted: true,
    relativePath: target.targetRelativePath,
    encrypted,
  };
}

/**
 * Update the validation block on an episodic memory file through the canonical
 * profile, confinement, lock, fallback, and encryption owners.
 */
export function updateEpisodicValidation(
  username: string,
  relPath: string,
  validationPatch: EpisodicValidationPatch,
): EpisodicValidationUpdateResult {
  if (
    !validationPatch ||
    typeof validationPatch !== 'object' ||
    (validationPatch.status !== 'correct' && validationPatch.status !== 'incorrect')
  ) {
    throw new Error('Episodic validation status must be "correct" or "incorrect"');
  }
  if (
    validationPatch.timestamp !== undefined &&
    (!validationPatch.timestamp.trim() || Number.isNaN(Date.parse(validationPatch.timestamp)))
  ) {
    throw new Error('Episodic validation timestamp must be a valid date string');
  }

  const target = resolveEpisodicMutationTarget(username, relPath);
  const current = parseEpisodicRecord(target.username, target.targetFullPath, target.targetRelativePath);

  const validationRecord: EpisodicValidationRecord = {
    status: validationPatch.status,
    by: typeof validationPatch.by === 'string' && validationPatch.by.trim()
      ? validationPatch.by.trim()
      : 'user',
    timestamp: validationPatch.timestamp || timestamp(),
    ...(typeof validationPatch.notes === 'string' ? { notes: validationPatch.notes } : {}),
  };

  const updated: EpisodicEvent = {
    ...current,
    validation: validationRecord,
  };

  const serialized = JSON.stringify(updated, null, 2);
  const configuredAes = getProfileStorageConfig(target.username)?.encryption?.type === 'aes256';
  const profileHasEncMeta = isProfileEncrypted(target.profileRoot);

  let writtenRelativePath: string;
  if (!configuredAes && (profileHasEncMeta || target.targetRelativePath.endsWith(ENCRYPTED_EXTENSION))) {
    // Preserve encryption when encryption metadata exists outside users.json
    const key = encryptionKeyForRecord(target.username, target.targetRelativePath);
    safeWriteJSON(target.encryptedFullPath, encrypt(Buffer.from(serialized, 'utf8'), key));
    if (fs.existsSync(target.plainFullPath)) {
      fs.unlinkSync(target.plainFullPath);
    }
    writtenRelativePath = `${target.logicalRelativePath}${ENCRYPTED_EXTENSION}`;
  } else {
    const writeResult = storageClient.writeSync({
      username: target.username,
      category: 'memory',
      subcategory: 'episodic',
      relativePath: target.logicalRelativePath,
      data: serialized,
      encoding: 'utf8',
    });
    if (!writeResult.success || !writeResult.path) {
      throw new Error(writeResult.error || 'Failed to persist episodic memory validation');
    }
    writtenRelativePath = path.relative(target.root, writeResult.path);
  }

  const encrypted = writtenRelativePath.endsWith(ENCRYPTED_EXTENSION);
  auditDataChange({
    type: 'update',
    resource: 'episodic-memory-validation',
    path: writtenRelativePath,
    actor: target.username,
    details: {
      eventId: current.id,
      status: validationRecord.status,
      encrypted,
    },
  });

  return {
    relativePath: writtenRelativePath,
    encrypted,
    validation: validationRecord,
    event: updated,
  };
}

// ============================================================================
// Task & Project Storage Helpers (Confinement + Encryption + Lock Enforcement)
// ============================================================================

