/**
 * Profile Migration Module
 *
 * Safely migrates user profiles between storage locations.
 * Provides progress streaming for real-time UI updates.
 * Supports optional encryption during migration.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'util';
import { pipeline as pipelineCallback } from 'stream';

// Node.js 12 compatible pipeline
const pipeline = promisify(pipelineCallback);
import { createReadStream, createWriteStream } from 'node:fs';
import crypto from 'node:crypto';
import { getProfilePaths, getDefaultProfilePath } from '../storage/path-builder.js';
import { validateProfilePath } from '../security/path-security.js';
import {
  getProfileStorageConfig,
  listUsers,
  updateProfileStorage,
  type ProfileStorageConfig,
} from '../auth/users.js';
import { audit } from '../system/audit.js';
import { getStorageInfo } from '../storage/external-storage.js';
import {
  deriveKey,
  generateSalt,
  encrypt,
  decrypt,
  decryptChunkedFileToFile,
  createVerificationFile,
  saveEncryptionMeta,
  getEncryptionMeta,
  isProfileEncrypted,
  isProfileUnlocked,
  getCachedKey,
  unlockProfile,
  lockProfile,
  ENCRYPTION_META_FILE,
  ENCRYPTED_EXTENSION,
  CHUNKED_EXTENSION,
  type EncryptedData,
  type EncryptionMeta,
} from '../security/encryption.js';
import {
  checkVeraCrypt,
  createMetaHumanContainer,
  isContainerMounted,
  unmountContainer,
} from '../security/veracrypt.js';
import {
  checkLuks,
  createMetaHumanLuksContainer,
  unmountAndCloseLuks,
} from '../security/luks.js';

/**
 * Characters that are invalid in filenames on FAT32/exFAT/NTFS filesystems
 * Colon is commonly found in Ollama model names like "qwen3:8b"
 */
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*]/g;

/**
 * Filesystems that don't support special characters like colons
 */
const RESTRICTED_FILESYSTEMS = ['vfat', 'fat32', 'fat16', 'exfat', 'ntfs', 'msdos', 'fuseblk'];

/**
 * Check if a filesystem requires filename sanitization
 */
function needsSanitization(fsType: string | undefined): boolean {
  if (!fsType) return true; // Be safe if unknown
  return RESTRICTED_FILESYSTEMS.includes(fsType.toLowerCase());
}

/**
 * Sanitize a filename or path segment to be cross-platform compatible
 * Replaces invalid characters with underscores
 */
function sanitizeFilename(filename: string): string {
  return filename.replace(INVALID_FILENAME_CHARS, '_');
}

/**
 * Sanitize a relative path by sanitizing each path segment
 * Preserves directory structure but makes filenames cross-platform safe
 * Only sanitizes if the target filesystem requires it
 */
function sanitizeRelativePath(relativePath: string, requiresSanitization: boolean): string {
  if (!requiresSanitization) {
    return relativePath; // Keep original names on Linux filesystems
  }
  const parts = relativePath.split(path.sep);
  const sanitized = parts.map(part => sanitizeFilename(part));
  return sanitized.join(path.sep);
}

/**
 * Migration progress event
 */
export interface MigrationProgress {
  /** Current step name */
  step: string;
  /** Step status */
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
  /** Progress percentage (0-100) */
  progress?: number;
  /** Human-readable message */
  message: string;
  /** Error details if failed */
  error?: string;
  /** Current file being processed */
  currentFile?: string;
  /** Total files to process */
  totalFiles?: number;
  /** Files processed so far */
  processedFiles?: number;
  /** Bytes processed */
  bytesProcessed?: number;
  /** Total bytes to process */
  totalBytes?: number;
}

/**
 * Encryption type for migration
 */
export type EncryptionType = 'none' | 'aes256' | 'luks' | 'veracrypt';

/**
 * Encryption options for migration
 */
export interface EncryptionOptions {
  /** Type of encryption to apply */
  type: EncryptionType;
  /** Master password for encryption (required if type !== 'none') */
  password?: string;
  /** VeraCrypt container size in bytes (required if type === 'veracrypt') */
  containerSize?: number;
  /** True if password is user's login password (for metadata) */
  useLoginPassword?: boolean;
}

/**
 * Migration options
 */
export interface MigrationOptions {
  /** Keep source files after migration (default: true for safety) */
  keepSource?: boolean;
  /** Verify file integrity with checksums (default: true) */
  validateIntegrity?: boolean;
  /** Overwrite existing files at destination (default: false) */
  overwrite?: boolean;
  /** Encryption options for the migrated profile */
  encryption?: EncryptionOptions;
}

/**
 * Migration result
 */
export interface MigrationResult {
  success: boolean;
  sourcePath: string;
  destinationPath: string;
  filesProcessed: number;
  bytesProcessed: number;
  duration: number;
  error?: string;
  /** Encryption applied during migration */
  encryption?: {
    type: EncryptionType;
    filesEncrypted?: number;
    containerPath?: string;
  };
}

/**
 * Get all files in a directory recursively
 */
async function getAllFiles(dir: string): Promise<string[]> {
  const files: string[] = [];

  async function walk(currentDir: string) {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }

  try {
    await walk(dir);
  } catch {
    // Directory doesn't exist or not accessible
  }

  return files;
}

/**
 * Calculate total size of files
 */
async function calculateTotalSize(files: string[]): Promise<number> {
  let total = 0;

  for (const file of files) {
    try {
      const stats = await fs.promises.stat(file);
      total += stats.size;
    } catch {
      // Skip inaccessible files
    }
  }

  return total;
}

/**
 * Copy a file with progress tracking
 */
async function copyFileWithProgress(
  source: string,
  destination: string,
  onProgress?: (bytes: number) => void
): Promise<void> {
  // Ensure destination directory exists
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });

  const readStream = createReadStream(source);
  const writeStream = createWriteStream(destination);

  let bytesCopied = 0;

  readStream.on('data', (chunk) => {
    bytesCopied += chunk.length;
    onProgress?.(bytesCopied);
  });

  await pipeline(readStream, writeStream);

  // Preserve timestamps
  const stats = await fs.promises.stat(source);
  await fs.promises.utimes(destination, stats.atime, stats.mtime);
}

// Threshold for switching to streaming encryption (500MB)
const LARGE_FILE_THRESHOLD = 500 * 1024 * 1024;

// Chunk size for streaming encryption (64MB)
const ENCRYPTION_CHUNK_SIZE = 64 * 1024 * 1024;

// File extensions to skip encryption for (not human-readable, expensive to decrypt)
const SKIP_ENCRYPTION_EXTENSIONS = [
  // Model files
  /\.gguf$/i,           // GGUF models (llama.cpp)
  /\.safetensors$/i,    // SafeTensors model weights
  /\.pt$/i,             // PyTorch models
  /\.pth$/i,            // PyTorch checkpoints
  /\.onnx$/i,           // ONNX models
  /\.tflite$/i,         // TensorFlow Lite models
  /\.h5$/i,             // Keras/HDF5 models
  /\.pb$/i,             // TensorFlow protobuf models
  /\.ckpt$/i,           // Checkpoint files

  // Vector embeddings (numerical, not readable)
  /\.faiss$/i,          // FAISS index files
  /\.annoy$/i,          // Annoy index files
  /\.hnsw$/i,           // HNSW index files
  /\.usearch$/i,        // USearch index files

  // NOTE: Audio files ARE encrypted (contain voice = biometric data)
  // NOTE: Video files ARE encrypted (contain face/voice = biometric data)

  // Images (could encrypt if privacy is paramount - face recognition risk)
  /\.png$/i,
  /\.jpg$/i,
  /\.jpeg$/i,
  /\.webp$/i,
  /\.gif$/i,
];

// Path patterns (profile-relative, forward-slash normalized) to skip encryption for
const SKIP_ENCRYPTION_PATHS = [
  /^etc\//i,                          // Config files read directly by raw-fs loaders
  /^recovery-codes\.json$/i,          // Password recovery codes
  /(?:^|\/)memory\/index\//i,         // Vector embedding index directory
  /(?:^|\/)logs\/run\//i,             // Runtime logs (PIDs, locks)
  /(?:^|\/)node_modules\//i,          // Dependencies (shouldn't be in profile, but just in case)
  /(?:^|\/)\.git\//i,                 // Git directory
];

/**
 * Check if a file should skip encryption.
 * Skips: etc/ configs, recovery-codes.json, model files, embeddings, images, and runtime dirs.
 * Encrypts: audio/video (biometric data), memories, persona data, etc.
 */
function shouldSkipEncryption(relativePath: string): boolean {
  const normalized = relativePath.split(path.sep).join('/');
  // Check path patterns first
  if (SKIP_ENCRYPTION_PATHS.some(pattern => pattern.test(normalized))) {
    return true;
  }
  // Check extension patterns
  return SKIP_ENCRYPTION_EXTENSIONS.some(pattern => pattern.test(normalized));
}

/**
 * Chunked encrypted file header
 */
interface ChunkedEncryptionHeader {
  version: 2;
  format: 'chunked';
  algorithm: 'aes-256-gcm';
  originalSize: number;
  chunkSize: number;
  chunkCount: number;
}

/**
 * Write a line to a WriteStream, respecting backpressure and stream errors.
 */
async function writeLineWithBackpressure(
  writeStream: fs.WriteStream,
  line: string,
  getStreamError: () => Error | null
): Promise<void> {
  const existingError = getStreamError();
  if (existingError) {
    throw existingError;
  }
  if (!writeStream.write(line)) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(getStreamError() || new Error('Write stream closed prematurely'));
      };
      const cleanup = () => {
        writeStream.off('drain', onDrain);
        writeStream.off('error', onError);
        writeStream.off('close', onClose);
      };
      writeStream.on('drain', onDrain);
      writeStream.on('error', onError);
      writeStream.on('close', onClose);
    });
  }
}

/**
 * Copy a file with encryption (handles large files via streaming)
 */
async function copyFileWithEncryption(
  source: string,
  destination: string,
  encryptionKey: Buffer,
  onProgress?: (bytes: number) => void
): Promise<void> {
  // Ensure destination directory exists
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });

  // Check file size
  const stats = await fs.promises.stat(source);
  const fileSize = stats.size;

  if (fileSize > LARGE_FILE_THRESHOLD) {
    // Use streaming chunk-based encryption for large files
    await copyLargeFileWithEncryption(source, destination, encryptionKey, fileSize, onProgress);
  } else {
    // Use in-memory encryption for smaller files
    const content = await fs.promises.readFile(source);
    onProgress?.(content.length);

    // Encrypt content
    const encrypted = encrypt(content, encryptionKey);

    // Write encrypted file (add .enc extension)
    const encryptedDest = destination + ENCRYPTED_EXTENSION;
    await fs.promises.writeFile(encryptedDest, JSON.stringify(encrypted), 'utf8');
  }
}

/**
 * Copy a large file with streaming chunk-based encryption.
 * Loops until EOF (handling short reads), attaches stream error handlers,
 * respects backpressure via 'drain', and cleans up on error.
 */
async function copyLargeFileWithEncryption(
  source: string,
  destination: string,
  encryptionKey: Buffer,
  fileSize: number,
  onProgress?: (bytes: number) => void
): Promise<void> {
  const chunkCount = Math.max(1, Math.ceil(fileSize / ENCRYPTION_CHUNK_SIZE));

  // Create header
  const header: ChunkedEncryptionHeader = {
    version: 2,
    format: 'chunked',
    algorithm: 'aes-256-gcm',
    originalSize: fileSize,
    chunkSize: ENCRYPTION_CHUNK_SIZE,
    chunkCount,
  };

  const encryptedDest = destination + CHUNKED_EXTENSION;
  const writeStream = createWriteStream(encryptedDest);
  let streamError: Error | null = null;
  writeStream.on('error', (err) => {
    streamError = err;
  });

  // Open file for reading
  const fileHandle = await fs.promises.open(source, 'r');
  let totalRead = 0;
  let completed = false;

  try {
    // Write header as first line
    await writeLineWithBackpressure(writeStream, JSON.stringify(header) + '\n', () => streamError);

    const buffer = Buffer.allocUnsafe(ENCRYPTION_CHUNK_SIZE);

    while (true) {
      // Fill up to ENCRYPTION_CHUNK_SIZE bytes (handles short reads cleanly)
      let chunkBytes = 0;
      while (chunkBytes < ENCRYPTION_CHUNK_SIZE) {
        const result = await fileHandle.read(
          buffer,
          chunkBytes,
          ENCRYPTION_CHUNK_SIZE - chunkBytes,
          totalRead
        );
        if (result.bytesRead === 0) {
          break;
        }
        chunkBytes += result.bytesRead;
        totalRead += result.bytesRead;
      }

      if (chunkBytes === 0) {
        break;
      }

      const chunk = buffer.subarray(0, chunkBytes);
      const encrypted = encrypt(chunk, encryptionKey);
      await writeLineWithBackpressure(writeStream, JSON.stringify(encrypted) + '\n', () => streamError);
      onProgress?.(totalRead);
    }

    if (streamError) {
      throw streamError;
    }

    // Close write stream cleanly
    await new Promise<void>((resolve, reject) => {
      const onFinish = () => {
        writeStream.off('error', onErr);
        resolve();
      };
      const onErr = (err: Error) => {
        writeStream.off('finish', onFinish);
        reject(err);
      };
      writeStream.once('finish', onFinish);
      writeStream.once('error', onErr);
      writeStream.end();
    });

    completed = true;
  } catch (err) {
    writeStream.destroy();
    try {
      await fs.promises.unlink(encryptedDest);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  } finally {
    await fileHandle.close();
    if (!completed && !writeStream.destroyed) {
      writeStream.destroy();
    }
  }
}

/**
 * Re-encrypt a chunked AES-256 file stream-by-stream from sourceKey to targetKey.
 */
async function reencryptChunkedFile(
  source: string,
  destinationEncrypted: string,
  sourceKey: Buffer,
  targetKey: Buffer
): Promise<void> {
  await fs.promises.mkdir(path.dirname(destinationEncrypted), { recursive: true });

  const rl = readline.createInterface({
    input: createReadStream(source, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  const handle = await fs.promises.open(destinationEncrypted, 'w');
  let lineIndex = 0;
  let completed = false;

  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (lineIndex === 0) {
        const header = JSON.parse(trimmed) as ChunkedEncryptionHeader;
        if (header.version !== 2 || header.format !== 'chunked') {
          throw new Error(`Unsupported chunked file version: ${header.version}`);
        }
        await handle.write(JSON.stringify(header) + '\n', null, 'utf8');
      } else {
        const encryptedChunk = JSON.parse(trimmed) as EncryptedData;
        const decryptedChunk = decrypt(encryptedChunk, sourceKey);
        const reEncryptedChunk = encrypt(decryptedChunk, targetKey);
        await handle.write(JSON.stringify(reEncryptedChunk) + '\n', null, 'utf8');
      }
      lineIndex++;
    }
    if (lineIndex < 2) {
      throw new Error('Invalid chunked file format');
    }
    completed = true;
  } finally {
    rl.close();
    await handle.close();
    if (!completed) {
      try {
        await fs.promises.unlink(destinationEncrypted);
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

/**
 * Hash the plaintext content of an AES-256 encrypted source file (.enc or .enc.chunked).
 */
async function hashEncryptedSourceFile(
  sourceFile: string,
  sourceKey: Buffer,
  isChunked: boolean
): Promise<string> {
  if (!isChunked) {
    const content = await fs.promises.readFile(sourceFile, 'utf8');
    const encrypted = JSON.parse(content) as EncryptedData;
    const plaintext = decrypt(encrypted, sourceKey);
    return crypto.createHash('sha256').update(plaintext).digest('hex');
  }

  const hash = crypto.createHash('sha256');
  const rl = readline.createInterface({
    input: createReadStream(sourceFile, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  let lineIndex = 0;
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (lineIndex === 0) {
        const header = JSON.parse(trimmed) as ChunkedEncryptionHeader;
        if (header.version !== 2 || header.format !== 'chunked') {
          throw new Error(`Unsupported chunked file version: ${header.version}`);
        }
      } else {
        const encryptedChunk = JSON.parse(trimmed) as EncryptedData;
        const decryptedChunk = decrypt(encryptedChunk, sourceKey);
        hash.update(decryptedChunk);
      }
      lineIndex++;
    }
    if (lineIndex < 2) {
      throw new Error('Invalid chunked file format');
    }
  } finally {
    rl.close();
  }
  return hash.digest('hex');
}

/**
 * Calculate SHA-256 hash of a file
 */
async function hashFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);

    stream.on('data', (data) => hash.update(data));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/**
 * Verify file integrity by comparing hashes
 */
async function verifyFile(source: string, destination: string): Promise<boolean> {
  try {
    const [sourceHash, destHash] = await Promise.all([
      hashFile(source),
      hashFile(destination),
    ]);
    return sourceHash === destHash;
  } catch {
    return false;
  }
}

/**
 * Check whether two absolute paths are identical or nested (one contains the other).
 */
function pathsOverlap(pathA: string, pathB: string): boolean {
  const a = path.resolve(pathA);
  const b = path.resolve(pathB);
  if (a === b) return true;
  const aPrefix = a.endsWith(path.sep) ? a : a + path.sep;
  const bPrefix = b.endsWith(path.sep) ? b : b + path.sep;
  return a.startsWith(bPrefix) || b.startsWith(aPrefix);
}

/**
 * Resolve symlinks along a profile path or its deepest existing ancestor.
 */
function resolveCanonicalProfilePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  if (fs.existsSync(resolved)) {
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
  let ancestor = resolved;
  const remainder: string[] = [];
  while (ancestor && ancestor !== path.dirname(ancestor)) {
    if (fs.existsSync(ancestor)) {
      try {
        const realAncestor = fs.realpathSync(ancestor);
        return remainder.length > 0 ? path.join(realAncestor, ...remainder) : realAncestor;
      } catch {
        return resolved;
      }
    }
    remainder.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
  return resolved;
}

/**
 * Check whether a target path equals, nests inside, or wraps another user's profile storage path.
 * Returns the conflicting username if an overlap exists, or null otherwise.
 */
export function findOverlappingProfileOwner(
  targetResolvedPath: string,
  currentUsername: string
): string | null {
  const target = resolveCanonicalProfilePath(targetResolvedPath);
  for (const other of listUsers()) {
    if (other.username === currentUsername) continue;
    const storageConfig = getProfileStorageConfig(other.username);
    const candidateRoots = new Set<string>();
    const configured = storageConfig?.path || getDefaultProfilePath(other.username);
    candidateRoots.add(configured);
    if (storageConfig?.encryption?.mountPoint) {
      candidateRoots.add(storageConfig.encryption.mountPoint);
    }
    for (const candidate of candidateRoots) {
      const otherRoot = resolveCanonicalProfilePath(candidate);
      if (pathsOverlap(target, otherRoot)) {
        return other.username;
      }
    }
  }
  return null;
}

/**
 * Migrate a user's profile to a new location
 *
 * This is an async generator that yields progress events.
 * Use in a for-await-of loop or with streaming.
 *
 * @param userId - User ID (for updating config)
 * @param username - Username
 * @param destination - New profile location (absolute path)
 * @param options - Migration options
 * @yields Progress events
 */
export async function* migrateProfile(
  userId: string,
  username: string,
  destination: string,
  options: MigrationOptions = {}
): AsyncGenerator<MigrationProgress, MigrationResult, unknown> {
  const {
    keepSource = true,
    validateIntegrity = true,
    overwrite = false,
    encryption,
  } = options;

  const startTime = Date.now();
  let filesProcessed = 0;
  let bytesProcessed = 0;
  let filesEncrypted = 0;
  let encryptionKey: Buffer | null = null;
  let encryptionSalt: Buffer | null = null;
  let actualDestination = destination;
  let veracryptContainerPath: string | undefined;
  let luksContainerPath: string | undefined;
  let configUpdated = false;

  // Get current profile paths
  const currentPaths = getProfilePaths(username);
  const sourcePath = currentPaths.root;

  // Step 1: Validate destination path, overlap, source unlock state, and emptiness BEFORE creating any containers
  yield {
    step: 'validate',
    status: 'running',
    message: 'Validating destination path...',
  };

  const validation = validateProfilePath(destination, { checkExists: false });
  if (!validation.valid) {
    yield {
      step: 'validate',
      status: 'failed',
      message: 'Destination validation failed',
      error: validation.errors.join(', '),
    };

    audit({
      level: 'error',
      category: 'security',
      event: 'profile_migration_failed',
      details: {
        userId,
        username,
        source: sourcePath,
        destination,
        reason: 'validation_failed',
        errors: validation.errors,
      },
      actor: userId,
    });

    return {
      success: false,
      sourcePath,
      destinationPath: destination,
      filesProcessed: 0,
      bytesProcessed: 0,
      duration: Date.now() - startTime,
      error: validation.errors.join(', '),
    };
  }

  const resolvedSource = resolveCanonicalProfilePath(sourcePath);
  const resolvedDest = resolveCanonicalProfilePath(validation.resolvedPath);
  actualDestination = resolvedDest;

  // Reject identical or nested (overlapping) source/destination paths
  if (pathsOverlap(resolvedSource, resolvedDest)) {
    yield {
      step: 'validate',
      status: 'failed',
      message: 'Source and destination paths overlap',
      error: 'Destination path cannot be the same as, inside, or an ancestor of the current profile path',
    };

    audit({
      level: 'error',
      category: 'security',
      event: 'profile_migration_failed',
      details: {
        userId,
        username,
        source: resolvedSource,
        destination: resolvedDest,
        reason: 'overlapping_paths',
      },
      actor: userId,
    });

    return {
      success: false,
      sourcePath,
      destinationPath: resolvedDest,
      filesProcessed: 0,
      bytesProcessed: 0,
      duration: Date.now() - startTime,
      error: 'Source and destination paths overlap',
    };
  }

  // Reject destinations that overwrite, nest inside, or wrap another user's profile storage
  const conflictingUser = findOverlappingProfileOwner(resolvedDest, username);
  if (conflictingUser) {
    const errorMsg = 'Destination path overlaps with storage owned by another account';
    yield {
      step: 'validate',
      status: 'failed',
      message: 'Destination overlaps with another account',
      error: errorMsg,
    };

    audit({
      level: 'error',
      category: 'security',
      event: 'profile_migration_failed',
      details: {
        userId,
        username,
        source: resolvedSource,
        destination: resolvedDest,
        reason: 'cross_user_overlap',
        conflictingUser,
      },
      actor: userId,
    });

    return {
      success: false,
      sourcePath,
      destinationPath: resolvedDest,
      filesProcessed: 0,
      bytesProcessed: 0,
      duration: Date.now() - startTime,
      error: errorMsg,
    };
  }

  // If the source profile is AES-256 encrypted, require it to be unlocked before proceeding
  const sourceIsAesEncrypted = isProfileEncrypted(sourcePath);
  let sourceEncryptionKey: Buffer | null = null;
  if (sourceIsAesEncrypted) {
    if (!isProfileUnlocked(sourcePath)) {
      yield {
        step: 'validate',
        status: 'failed',
        message: 'Source profile is locked',
        error: 'Unlock the AES-256 encrypted source profile before migrating',
      };
      return {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: 'Source profile is locked',
      };
    }
    sourceEncryptionKey = getCachedKey(sourcePath);
    if (!sourceEncryptionKey) {
      yield {
        step: 'validate',
        status: 'failed',
        message: 'Source encryption key unavailable',
        error: 'Unlock the AES-256 encrypted source profile before migrating',
      };
      return {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: 'Source encryption key unavailable',
      };
    }
  }

  // Check if destination already has files BEFORE creating LUKS/VeraCrypt containers inside it
  if (!overwrite) {
    try {
      const destFiles = await fs.promises.readdir(resolvedDest);
      if (destFiles.length > 0) {
        yield {
          step: 'validate',
          status: 'failed',
          message: 'Destination is not empty',
          error: 'Destination directory is not empty. Use overwrite option to proceed.',
        };
        return {
          success: false,
          sourcePath,
          destinationPath: resolvedDest,
          filesProcessed: 0,
          bytesProcessed: 0,
          duration: Date.now() - startTime,
          error: 'Destination not empty',
        };
      }
    } catch {
      // Directory doesn't exist, that's fine
    }
  }

  yield {
    step: 'validate',
    status: 'completed',
    message: 'Destination validated',
  };

  // Step 0: Handle VeraCrypt container setup (if selected)
  if (encryption?.type === 'veracrypt') {
    if (!encryption.password) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Encryption password required',
        error: 'Password is required for VeraCrypt encryption',
      };
      return {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: 'Password required for encryption',
      };
    }

    if (
      encryption.containerSize !== undefined &&
      (!Number.isInteger(encryption.containerSize) || encryption.containerSize <= 0)
    ) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Invalid container size',
        error: 'Container size must be a positive integer',
      };
      return {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: 'Invalid container size',
      };
    }

    yield {
      step: 'encryption_setup',
      status: 'running',
      message: 'Checking VeraCrypt installation...',
    };

    const veracryptStatus = checkVeraCrypt();
    if (!veracryptStatus.installed) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'VeraCrypt not installed',
        error: 'VeraCrypt must be installed for container encryption',
      };
      return {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: 'VeraCrypt not installed',
      };
    }

    yield {
      step: 'encryption_setup',
      status: 'running',
      message: 'Creating VeraCrypt container...',
    };

    try {
      const containerSize = encryption.containerSize ?? 2 * 1024 * 1024 * 1024; // 2GB default
      const result = await createMetaHumanContainer(
        resolvedDest,
        username,
        encryption.password,
        containerSize,
        () => {
          // Progress callback
        }
      );

      veracryptContainerPath = result.containerPath;
      actualDestination = result.mountPoint;

      yield {
        step: 'encryption_setup',
        status: 'completed',
        message: `VeraCrypt container created at ${result.containerPath}`,
      };
    } catch (error) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Failed to create VeraCrypt container',
        error: (error as Error).message,
      };
      return {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: (error as Error).message,
      };
    }
  }

  // Step 0a: Handle LUKS container setup (if selected)
  if (encryption?.type === 'luks') {
    if (!encryption.password) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Encryption password required',
        error: 'Password is required for LUKS encryption',
      };
      return {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: 'Password required for encryption',
      };
    }

    yield {
      step: 'encryption_setup',
      status: 'running',
      message: 'Checking LUKS (cryptsetup) installation...',
    };

    const luksStatus = checkLuks();
    if (!luksStatus.installed) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'LUKS not available',
        error: 'cryptsetup must be installed for LUKS encryption. Run: sudo apt install cryptsetup',
      };
      return {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: 'cryptsetup not installed',
      };
    }

    const sizeMB = encryption.containerSize !== undefined
      ? Math.floor(encryption.containerSize / (1024 * 1024))
      : 102400; // 100GB default

    if (
      (encryption.containerSize !== undefined &&
        (!Number.isInteger(encryption.containerSize) || encryption.containerSize <= 0)) ||
      !Number.isInteger(sizeMB) ||
      sizeMB <= 0
    ) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Invalid LUKS container size',
        error: 'Container size must be a positive integer of at least 1 MB',
      };
      return {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: 'Invalid LUKS container size',
      };
    }

    yield {
      step: 'encryption_setup',
      status: 'running',
      message: 'Creating LUKS encrypted container...',
    };

    try {
      // Create LUKS container:
      // - Container file stored in the parent of the configured destination.
      // - Mount point is the configured profile destination itself.
      const containerDir = path.dirname(resolvedDest);
      const result = await createMetaHumanLuksContainer(
        containerDir,
        username,
        encryption.password,
        sizeMB,
        {
          mountPoint: resolvedDest,
          onProgress: () => {
            // Progress callback
          },
        }
      );

      luksContainerPath = result.containerPath;
      actualDestination = result.mountPoint;

      yield {
        step: 'encryption_setup',
        status: 'completed',
        message: `LUKS container created at ${result.containerPath}`,
      };
    } catch (error) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Failed to create LUKS container',
        error: (error as Error).message,
      };
      return {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: (error as Error).message,
      };
    }
  }

  // Step 0b: Setup AES-256 encryption key (if selected) - derive ONCE and reuse salt/key
  if (encryption?.type === 'aes256') {
    if (!encryption.password) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Encryption password required',
        error: 'Password is required for AES-256 encryption',
      };
      return {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: 'Password required for encryption',
      };
    }

    yield {
      step: 'encryption_setup',
      status: 'running',
      message: 'Deriving encryption key...',
    };

    try {
      encryptionSalt = generateSalt();
      encryptionKey = deriveKey(encryption.password, encryptionSalt);

      yield {
        step: 'encryption_setup',
        status: 'completed',
        message: 'Encryption key derived (AES-256-GCM)',
      };
    } catch (error) {
      encryptionKey?.fill(0);
      encryptionSalt?.fill(0);
      encryptionKey = null;
      encryptionSalt = null;
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Failed to derive encryption key',
        error: (error as Error).message,
      };
      return {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: (error as Error).message,
      };
    }
  }

  const cleanupCreatedContainer = async () => {
    if (configUpdated) return;

    if (luksContainerPath) {
      const mapperName = `metahuman-${username}`;
      try {
        await unmountAndCloseLuks(mapperName);
      } catch {
        // Best-effort cleanup
      }
      try {
        if (fs.existsSync(luksContainerPath)) {
          await fs.promises.unlink(luksContainerPath);
        }
      } catch {
        // Best-effort cleanup
      }
      luksContainerPath = undefined;
    }

    if (veracryptContainerPath) {
      try {
        await unmountContainer(actualDestination);
      } catch {
        try {
          await unmountContainer(veracryptContainerPath);
        } catch {
          // Best-effort cleanup
        }
      }
      try {
        if (fs.existsSync(veracryptContainerPath)) {
          await fs.promises.unlink(veracryptContainerPath);
        }
      } catch {
        // Best-effort cleanup
      }
      veracryptContainerPath = undefined;
    }
  };

  try {
    // Log migration start
    audit({
      level: 'info',
      category: 'data',
      event: 'profile_migration_started',
      details: {
        userId,
        username,
        source: sourcePath,
        destination: actualDestination,
        keepSource,
        encryption: encryption?.type || 'none',
      },
      actor: userId,
    });

    // Detect target filesystem to determine if filename sanitization is needed
    const destStorageInfo = getStorageInfo(actualDestination);
    const requiresSanitization = needsSanitization(destStorageInfo?.fsType);
    const isCaseInsensitiveTarget = Boolean(
      destStorageInfo?.fsType &&
      RESTRICTED_FILESYSTEMS.includes(destStorageInfo.fsType.toLowerCase())
    );

    if (requiresSanitization && destStorageInfo?.fsType) {
      console.log(`[migration] Target filesystem is ${destStorageInfo.fsType} - filenames with special characters will be sanitized`);
    }

    // Step 2: Scan source files
    yield {
      step: 'scan',
      status: 'running',
      message: 'Scanning source files...',
    };

    const allSourceFiles = await getAllFiles(sourcePath);
    const sourceFiles = sourceIsAesEncrypted
      ? allSourceFiles.filter((file) => {
          const rel = path.relative(sourcePath, file);
          return rel !== ENCRYPTION_META_FILE && rel !== '.encryption-verify.enc';
        })
      : allSourceFiles;

    const totalBytes = await calculateTotalSize(sourceFiles);

    // Build migration plan & detect sanitized filename collisions before writing any files
    interface PlannedFile {
      sourceFile: string;
      relativePath: string;
      logicalRelativePath: string;
      isSourceEnc: boolean;
      isSourceChunked: boolean;
      destLogicalPath: string;
      skipEncryption: boolean;
    }

    const plannedFiles: PlannedFile[] = [];
    const seenExactDest = new Map<string, string>();
    const seenCaseInsensitiveDest = new Map<string, string>();
    const collisions: string[] = [];

    for (const sourceFile of sourceFiles) {
      const relativePath = path.relative(sourcePath, sourceFile);
      const isSourceChunked = sourceIsAesEncrypted && sourceFile.endsWith(CHUNKED_EXTENSION);
      const isSourceEnc = sourceIsAesEncrypted && !isSourceChunked && sourceFile.endsWith(ENCRYPTED_EXTENSION);

      const logicalRelativePath = isSourceChunked
        ? relativePath.slice(0, -CHUNKED_EXTENSION.length)
        : isSourceEnc
          ? relativePath.slice(0, -ENCRYPTED_EXTENSION.length)
          : relativePath;

      const sanitizedLogicalPath = sanitizeRelativePath(logicalRelativePath, requiresSanitization);
      const destLogicalPath = path.join(actualDestination, sanitizedLogicalPath);

      const existingExact = seenExactDest.get(destLogicalPath);
      if (existingExact !== undefined) {
        collisions.push(`"${existingExact}" and "${relativePath}" -> "${sanitizedLogicalPath}"`);
      } else {
        seenExactDest.set(destLogicalPath, relativePath);
      }

      if (isCaseInsensitiveTarget) {
        const lowerKey = destLogicalPath.toLowerCase();
        const existingCI = seenCaseInsensitiveDest.get(lowerKey);
        if (existingCI !== undefined && existingExact === undefined) {
          collisions.push(`"${existingCI}" and "${relativePath}" (case-insensitive collision on ${destStorageInfo?.fsType})`);
        } else {
          seenCaseInsensitiveDest.set(lowerKey, relativePath);
        }
      }

      plannedFiles.push({
        sourceFile,
        relativePath,
        logicalRelativePath,
        isSourceEnc,
        isSourceChunked,
        destLogicalPath,
        skipEncryption: shouldSkipEncryption(logicalRelativePath),
      });
    }

    if (collisions.length > 0) {
      await cleanupCreatedContainer();
      const collisionSummary = collisions.slice(0, 5).join('; ') + (collisions.length > 5 ? '...' : '');
      const errorMsg = `Filename collision after destination sanitization: ${collisionSummary}`;
      yield {
        step: 'scan',
        status: 'failed',
        message: 'Destination filename collision detected',
        error: errorMsg,
      };
      return {
        success: false,
        sourcePath,
        destinationPath: actualDestination,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: errorMsg,
      };
    }

    yield {
      step: 'scan',
      status: 'completed',
      message: `Found ${plannedFiles.length} files (${formatBytes(totalBytes)})`,
      totalFiles: plannedFiles.length,
      totalBytes,
    };

    // Step 3: Create directory structure
    yield {
      step: 'create_structure',
      status: 'running',
      message: 'Creating directory structure...',
    };

    await fs.promises.mkdir(actualDestination, { recursive: true });

    const directories = new Set<string>();
    for (const plan of plannedFiles) {
      directories.add(path.dirname(plan.destLogicalPath));
    }

    for (const dir of directories) {
      await fs.promises.mkdir(dir, { recursive: true });
    }

    // Initialize AES-256 encryption metadata if enabled (reusing the salt/key derived in Step 0b)
    let aesMeta: EncryptionMeta | null = null;
    if (encryption?.type === 'aes256' && encryptionKey && encryptionSalt) {
      aesMeta = {
        version: 1,
        algorithm: 'aes-256-gcm',
        keyDerivation: 'pbkdf2',
        pbkdf2Iterations: 100_000,
        pbkdf2Digest: 'sha512',
        salt: encryptionSalt.toString('base64'),
        createdAt: new Date().toISOString(),
        encryptedFiles: 0,
        useLoginPassword: encryption.useLoginPassword ?? false,
      };

      saveEncryptionMeta(actualDestination, aesMeta);
      createVerificationFile(actualDestination, encryptionKey);
    }

    yield {
      step: 'create_structure',
      status: 'completed',
      message: `Created ${directories.size} directories`,
    };

    // Step 4: Copy files (with optional encryption/decryption)
    const copyMessage = encryption?.type === 'aes256'
      ? 'Encrypting and copying files...'
      : 'Copying files...';

    yield {
      step: 'copy',
      status: 'running',
      message: copyMessage,
      progress: 0,
      totalFiles: plannedFiles.length,
      processedFiles: 0,
      totalBytes,
      bytesProcessed: 0,
    };

    const failedFiles: string[] = [];
    const targetIsAes = encryption?.type === 'aes256' && encryptionKey !== null;

    for (let i = 0; i < plannedFiles.length; i++) {
      const plan = plannedFiles[i];
      const { sourceFile, relativePath, isSourceEnc, isSourceChunked, destLogicalPath, skipEncryption } = plan;
      const encryptTarget = targetIsAes && !skipEncryption;

      try {
        let actualDestFile = destLogicalPath;

        if (isSourceChunked) {
          if (encryptTarget) {
            actualDestFile = destLogicalPath + CHUNKED_EXTENSION;
            await reencryptChunkedFile(sourceFile, actualDestFile, sourceEncryptionKey!, encryptionKey!);
            filesEncrypted++;
          } else {
            await decryptChunkedFileToFile(sourceFile, destLogicalPath, sourceEncryptionKey!);
          }
        } else if (isSourceEnc) {
          const raw = await fs.promises.readFile(sourceFile, 'utf8');
          const encryptedData = JSON.parse(raw) as EncryptedData;
          const plaintext = decrypt(encryptedData, sourceEncryptionKey!);
          await fs.promises.mkdir(path.dirname(destLogicalPath), { recursive: true });

          if (encryptTarget) {
            actualDestFile = destLogicalPath + ENCRYPTED_EXTENSION;
            const reEncrypted = encrypt(plaintext, encryptionKey!);
            await fs.promises.writeFile(actualDestFile, JSON.stringify(reEncrypted), 'utf8');
            filesEncrypted++;
          } else {
            await fs.promises.writeFile(destLogicalPath, plaintext);
          }
        } else if (encryptTarget) {
          // Plaintext source -> AES-256 encrypted target
          await copyFileWithEncryption(sourceFile, destLogicalPath, encryptionKey!, () => {
            // Progress callback
          });
          filesEncrypted++;
          if (fs.existsSync(destLogicalPath + CHUNKED_EXTENSION)) {
            actualDestFile = destLogicalPath + CHUNKED_EXTENSION;
          } else {
            actualDestFile = destLogicalPath + ENCRYPTED_EXTENSION;
          }
        } else {
          // Plaintext source -> Plaintext target (or LUKS/VeraCrypt/skipped file)
          await copyFileWithProgress(sourceFile, destLogicalPath, () => {
            // Progress callback
          });
        }

        const stats = await fs.promises.stat(actualDestFile);
        bytesProcessed += stats.size;
        filesProcessed++;

        // Show appropriate action verb
        let actionVerb = 'Copying';
        if (encryption?.type === 'aes256') {
          actionVerb = skipEncryption ? 'Copying (unencrypted)' : 'Encrypting';
        } else if (isSourceEnc || isSourceChunked) {
          actionVerb = 'Decrypting';
        }

        yield {
          step: 'copy',
          status: 'running',
          message: `${actionVerb}: ${relativePath}`,
          progress: Math.round((filesProcessed / plannedFiles.length) * 100),
          currentFile: relativePath,
          totalFiles: plannedFiles.length,
          processedFiles: filesProcessed,
          totalBytes,
          bytesProcessed,
        };
      } catch (error) {
        failedFiles.push(relativePath);
        console.error(`[migration] Failed to copy ${relativePath}:`, error);
      }
    }

    if (failedFiles.length > 0) {
      await cleanupCreatedContainer();
      const failureSummary = `Failed to copy ${failedFiles.length} file(s): ${failedFiles.slice(0, 5).join(', ')}${failedFiles.length > 5 ? '...' : ''}`;
      yield {
        step: 'copy',
        status: 'failed',
        message: `Copy failed (${failedFiles.length} file(s) failed)`,
        error: failureSummary,
        totalFiles: plannedFiles.length,
        processedFiles: filesProcessed,
      };

      audit({
        level: 'error',
        category: 'data',
        event: 'profile_migration_failed',
        details: {
          userId,
          username,
          source: sourcePath,
          destination: actualDestination,
          reason: 'copy_failed',
          failedCount: failedFiles.length,
          failedFiles: failedFiles.slice(0, 20),
        },
        actor: userId,
      });

      return {
        success: false,
        sourcePath,
        destinationPath: actualDestination,
        filesProcessed,
        bytesProcessed,
        duration: Date.now() - startTime,
        error: failureSummary,
      };
    }

    yield {
      step: 'copy',
      status: 'completed',
      message: `Copied ${filesProcessed} files (${formatBytes(bytesProcessed)})`,
      progress: 100,
      totalFiles: plannedFiles.length,
      processedFiles: filesProcessed,
    };

    // Persist final encryptedFiles count before activating the new profile
    if (encryption?.type === 'aes256' && aesMeta) {
      aesMeta.encryptedFiles = filesEncrypted;
      saveEncryptionMeta(actualDestination, aesMeta);
    }

    // Step 5: Verify integrity (optional, skip when target is AES-256 encrypted)
    if (validateIntegrity && encryption?.type !== 'aes256') {
      yield {
        step: 'verify',
        status: 'running',
        message: 'Verifying file integrity...',
        progress: 0,
      };

      let verifiedCount = 0;
      const failedVerify: string[] = [];

      for (let i = 0; i < plannedFiles.length; i++) {
        const plan = plannedFiles[i];
        let isValid = false;

        try {
          if (plan.isSourceEnc || plan.isSourceChunked) {
            const [sourcePlainHash, destHash] = await Promise.all([
              hashEncryptedSourceFile(plan.sourceFile, sourceEncryptionKey!, plan.isSourceChunked),
              hashFile(plan.destLogicalPath),
            ]);
            isValid = sourcePlainHash === destHash;
          } else {
            isValid = await verifyFile(plan.sourceFile, plan.destLogicalPath);
          }
        } catch {
          isValid = false;
        }

        if (isValid) {
          verifiedCount++;
        } else {
          failedVerify.push(plan.logicalRelativePath);
        }

        if ((i + 1) % 10 === 0 || i === plannedFiles.length - 1) {
          yield {
            step: 'verify',
            status: 'running',
            message: `Verifying: ${verifiedCount}/${plannedFiles.length}`,
            progress: Math.round(((i + 1) / plannedFiles.length) * 100),
          };
        }
      }

      if (failedVerify.length > 0) {
        await cleanupCreatedContainer();
        yield {
          step: 'verify',
          status: 'failed',
          message: `${failedVerify.length} files failed integrity check`,
          error: `Failed files: ${failedVerify.slice(0, 5).join(', ')}${failedVerify.length > 5 ? '...' : ''}`,
        };

        return {
          success: false,
          sourcePath,
          destinationPath: actualDestination,
          filesProcessed,
          bytesProcessed,
          duration: Date.now() - startTime,
          error: 'Integrity verification failed',
        };
      }

      yield {
        step: 'verify',
        status: 'completed',
        message: `Verified ${verifiedCount} files`,
        progress: 100,
      };
    }

    // Step 6: Update configuration
    yield {
      step: 'config',
      status: 'running',
      message: 'Updating profile configuration...',
    };

    const hasEncryption = Boolean(encryption?.type && encryption.type !== 'none');

    // Determine storage type - mark as 'encrypted' if using encryption
    const storageInfo = getStorageInfo(actualDestination);
    const deviceType = storageInfo?.type;
    let storageType: 'internal' | 'external' | 'encrypted' =
      deviceType === 'usb' || deviceType === 'network' ? 'external' :
      deviceType === 'internal' ? 'internal' : 'internal';

    if (hasEncryption) {
      storageType = 'encrypted';
    }

    const newConfig: ProfileStorageConfig = {
      path: actualDestination,
      type: storageType,
      deviceId: storageInfo?.id,
      fallbackBehavior: 'error',
      encryption: hasEncryption && encryption
        ? {
            type: encryption.type,
            unlocked: true,
            encryptedAt: new Date().toISOString(),
            volumePath: veracryptContainerPath || luksContainerPath,
            mapperName: encryption.type === 'luks' ? `metahuman-${username}` : undefined,
            mountPoint: encryption.type === 'luks' || encryption.type === 'veracrypt'
              ? actualDestination
              : undefined,
            useLoginPassword: encryption.useLoginPassword,
          }
        : undefined,
    };

    try {
      updateProfileStorage(userId, newConfig);
      configUpdated = true;

      // Populate RAM keyCache for new AES-256 profile and evict old sourcePath key
      if (encryption?.type === 'aes256' && encryption.password) {
        const unlocked = unlockProfile(actualDestination, encryption.password);
        if (!unlocked) {
          throw new Error('Failed to unlock newly migrated AES-256 profile');
        }
      }
      lockProfile(sourcePath);

      yield {
        step: 'config',
        status: 'completed',
        message: 'Configuration updated',
      };
    } catch (error) {
      await cleanupCreatedContainer();
      yield {
        step: 'config',
        status: 'failed',
        message: 'Failed to update configuration',
        error: (error as Error).message,
      };

      return {
        success: false,
        sourcePath,
        destinationPath: actualDestination,
        filesProcessed,
        bytesProcessed,
        duration: Date.now() - startTime,
        error: (error as Error).message || 'Failed to update configuration',
      };
    }

    // Step 7: Cleanup source (optional)
    if (!keepSource) {
      yield {
        step: 'cleanup',
        status: 'running',
        message: 'Removing source files...',
      };

      try {
        await fs.promises.rm(sourcePath, { recursive: true });
        yield {
          step: 'cleanup',
          status: 'completed',
          message: 'Source files removed',
        };
      } catch (error) {
        yield {
          step: 'cleanup',
          status: 'failed',
          message: 'Failed to remove source files',
          error: (error as Error).message,
        };
        // Non-fatal, continue
      }
    } else {
      yield {
        step: 'cleanup',
        status: 'skipped',
        message: 'Source files kept (can be removed manually)',
      };
    }

    // Log completion
    audit({
      level: 'info',
      category: 'data',
      event: 'profile_migration_completed',
      details: {
        userId,
        username,
        source: sourcePath,
        destination: actualDestination,
        filesProcessed,
        bytesProcessed,
        filesEncrypted,
        encryption: encryption?.type || 'none',
        veracryptContainer: veracryptContainerPath,
        luksContainer: luksContainerPath,
        duration: Date.now() - startTime,
      },
      actor: userId,
    });

    // Final step - include encryption info in message
    const encryptionInfo = encryption?.type === 'aes256'
      ? ` (${filesEncrypted} files encrypted with AES-256)`
      : encryption?.type === 'veracrypt'
        ? ' (VeraCrypt container created)'
        : encryption?.type === 'luks'
          ? ' (LUKS encrypted container created)'
          : '';

    yield {
      step: 'complete',
      status: 'completed',
      message: `Migration complete!${encryptionInfo}`,
      progress: 100,
    };

    return {
      success: true,
      sourcePath,
      destinationPath: actualDestination,
      filesProcessed,
      bytesProcessed,
      duration: Date.now() - startTime,
      encryption: hasEncryption && encryption ? {
        type: encryption.type,
        filesEncrypted: encryption.type === 'aes256' ? filesEncrypted : undefined,
        containerPath: veracryptContainerPath || luksContainerPath,
      } : undefined,
    };
  } catch (error) {
    await cleanupCreatedContainer();
    const errorMsg = (error as Error).message || 'Migration failed';
    audit({
      level: 'error',
      category: 'data',
      event: 'profile_migration_failed',
      details: {
        userId,
        username,
        source: sourcePath,
        destination: actualDestination,
        error: errorMsg,
      },
      actor: userId,
    });
    yield {
      step: 'error',
      status: 'failed',
      message: 'Migration failed',
      error: errorMsg,
    };
    return {
      success: false,
      sourcePath,
      destinationPath: actualDestination,
      filesProcessed,
      bytesProcessed,
      duration: Date.now() - startTime,
      error: errorMsg,
    };
  } finally {
    encryptionKey?.fill(0);
    encryptionSalt?.fill(0);
  }
}

/**
 * Reset profile to default location
 *
 * @param userId - User ID
 * @param username - Username
 */
export async function resetProfileToDefault(
  userId: string,
  username: string
): Promise<void> {
  const defaultPath = getDefaultProfilePath(username);

  // Verify default profile directory still exists so users who migrated with keepSource=false are not stranded
  if (!fs.existsSync(defaultPath) || !fs.statSync(defaultPath).isDirectory()) {
    throw new Error(
      `Default profile directory does not exist at ${defaultPath}. ` +
      'Migrate your profile back to the default location instead of resetting.'
    );
  }

  const currentConfig = getProfileStorageConfig(username);
  const previousPath = currentConfig?.path;
  const switchingAwayFromCustomPath = Boolean(
    previousPath && path.resolve(previousPath) !== path.resolve(defaultPath)
  );

  // Unmount/close any active encrypted volume before resetting profile path
  if (currentConfig?.encryption?.type === 'luks') {
    const mapperName = currentConfig.encryption.mapperName || `metahuman-${username}`;
    const luksResult = await unmountAndCloseLuks(mapperName);
    if (!luksResult.success) {
      throw new Error(luksResult.error || `Failed to unmount/close LUKS volume ${mapperName}`);
    }
  } else if (currentConfig?.encryption?.type === 'veracrypt' && currentConfig.encryption.volumePath) {
    const vcStatus = await isContainerMounted(currentConfig.encryption.volumePath);
    if (vcStatus.mounted) {
      await unmountContainer(vcStatus.mountPoint || currentConfig.encryption.volumePath);
    }
  }

  // Evict old custom path's cached AES-256 key from memory
  if (switchingAwayFromCustomPath && previousPath) {
    lockProfile(previousPath);
  }

  // Preserve AES-256 encryption config if the default profile itself is AES-256 encrypted
  const defaultIsAesEncrypted = isProfileEncrypted(defaultPath);
  if (defaultIsAesEncrypted) {
    const meta = getEncryptionMeta(defaultPath);
    updateProfileStorage(userId, {
      path: defaultPath,
      type: 'encrypted',
      fallbackBehavior: 'error',
      encryption: {
        type: 'aes256',
        unlocked: isProfileUnlocked(defaultPath),
        encryptedAt: meta?.createdAt,
        useLoginPassword: meta?.useLoginPassword ?? false,
      },
    });
  } else {
    // Clear the custom storage config
    updateProfileStorage(userId, null);
  }

  audit({
    level: 'info',
    category: 'data',
    event: 'profile_path_reset',
    details: {
      userId,
      username,
      previousPath,
      defaultPath,
      defaultEncrypted: defaultIsAesEncrypted,
    },
    actor: userId,
  });
}

/**
 * Estimate migration duration based on file count and size
 *
 * @param sourcePath - Source profile path
 * @returns Estimated duration in seconds
 */
export async function estimateMigrationDuration(
  sourcePath: string
): Promise<{ files: number; bytes: number; estimatedSeconds: number }> {
  const files = await getAllFiles(sourcePath);
  const bytes = await calculateTotalSize(files);

  // Rough estimate: 50MB/s for local, less for external
  const bytesPerSecond = 50 * 1024 * 1024;
  const estimatedSeconds = Math.max(1, Math.ceil(bytes / bytesPerSecond) + files.length * 0.01);

  return {
    files: files.length,
    bytes,
    estimatedSeconds,
  };
}

/**
 * Format bytes to human-readable string
 */
function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }

  return `${value.toFixed(1)} ${units[unitIndex]}`;
}
