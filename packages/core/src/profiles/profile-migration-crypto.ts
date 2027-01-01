/**
 * Profile Migration Crypto & Integrity Helpers
 *
 * Handles file-level AES-256-GCM encryption, chunked streaming encryption,
 * re-encryption, and SHA-256 integrity verification.
 */

import fs from 'node:fs';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import {
  encrypt,
  decrypt,
  ENCRYPTED_EXTENSION,
  CHUNKED_EXTENSION,
  type EncryptedData,
} from '../security/encryption.js';
import type { ChunkedEncryptionHeader } from './profile-migration-types.js';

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
export function shouldSkipEncryption(relativePath: string): boolean {
  const normalized = relativePath.split(path.sep).join('/');
  // Check path patterns first
  if (SKIP_ENCRYPTION_PATHS.some(pattern => pattern.test(normalized))) {
    return true;
  }
  // Check extension patterns
  return SKIP_ENCRYPTION_EXTENSIONS.some(pattern => pattern.test(normalized));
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
export async function copyFileWithEncryption(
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
export async function reencryptChunkedFile(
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
export async function hashEncryptedSourceFile(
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
export async function hashFile(filePath: string): Promise<string> {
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
export async function verifyFile(source: string, destination: string): Promise<boolean> {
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
