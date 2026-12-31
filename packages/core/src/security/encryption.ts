/**
 * Profile Encryption Module
 *
 * Provides AES-256-GCM encryption for profile data with:
 * - PBKDF2 key derivation (done once at unlock)
 * - In-memory key caching for fast operations
 * - Hardware-accelerated decryption via AES-NI
 *
 * Security Model:
 * - Master password never stored
 * - Derived key exists only in RAM during session
 * - All profile data encrypted at rest
 * - If drive is stolen, data is unreadable without password
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

// Encryption parameters
const ALGORITHM = 'aes-256-gcm';
const KEY_LENGTH = 32; // 256 bits
const IV_LENGTH = 16; // 128 bits for GCM
const AUTH_TAG_LENGTH = 16; // 128 bits
const SALT_LENGTH = 32; // 256 bits
const PBKDF2_ITERATIONS = 100_000; // Balance security vs. login time (~200-500ms)
const PBKDF2_DIGEST = 'sha512';

// File extension for encrypted files
export const ENCRYPTED_EXTENSION = '.enc';

// File extension for chunked encrypted files (large files >500MB)
export const CHUNKED_EXTENSION = '.enc.chunked';

// Encryption metadata file name
export const ENCRYPTION_META_FILE = '.encryption-meta.json';

/**
 * Encryption metadata stored alongside encrypted profile
 */
export interface EncryptionMeta {
  version: number;
  algorithm: string;
  keyDerivation: 'pbkdf2';
  pbkdf2Iterations: number;
  pbkdf2Digest: string;
  salt: string; // Base64 encoded
  createdAt: string;
  lastUnlockedAt?: string;
  encryptedFiles: number;
  useLoginPassword?: boolean; // True if encrypted with user's login password
}

/**
 * Encrypted data structure
 */
export interface EncryptedData {
  iv: string; // Base64
  authTag: string; // Base64
  ciphertext: string; // Base64
}

/**
 * In-memory key cache for fast operations
 * Maps profile path to derived key
 */
const keyCache = new Map<string, {
  key: Buffer;
  salt: Buffer;
  unlockedAt: Date;
}>();

/**
 * Derive encryption key from password using PBKDF2
 * Honors persisted metadata parameters when provided.
 */
export function deriveKey(
  password: string,
  salt: Buffer,
  iterations: number = PBKDF2_ITERATIONS,
  digest: string = PBKDF2_DIGEST
): Buffer {
  return crypto.pbkdf2Sync(
    password,
    salt,
    iterations,
    KEY_LENGTH,
    digest
  );
}

function writeFileAtomically(filePath: string, data: Buffer | string, encoding?: BufferEncoding): void {
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    if (Buffer.isBuffer(data)) fs.writeFileSync(tempPath, data);
    else fs.writeFileSync(tempPath, data, encoding ?? 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch {}
    throw error;
  }
}

function findFirstEncryptedFile(dirPath: string): string | null {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        const found = findFirstEncryptedFile(fullPath);
        if (found) return found;
      } else if (
        entry.isFile() &&
        fullPath.endsWith(ENCRYPTED_EXTENSION) &&
        entry.name !== '.encryption-verify.enc'
      ) {
        return fullPath;
      }
    }
  } catch {
    // Ignore unreadable directories
  }
  return null;
}

function verifyKeyAgainstProfile(profilePath: string, key: Buffer): { verified: boolean; createdVerifyNeeded: boolean } {
  const verifyPath = path.join(profilePath, '.encryption-verify.enc');
  if (fs.existsSync(verifyPath)) {
    try {
      const encrypted = JSON.parse(fs.readFileSync(verifyPath, 'utf8')) as EncryptedData;
      const decrypted = decryptToString(encrypted, key);
      return { verified: decrypted === 'METAHUMAN_ENCRYPTION_VERIFY', createdVerifyNeeded: false };
    } catch {
      return { verified: false, createdVerifyNeeded: false };
    }
  }

  // Legacy fallback: require decrypting at least one existing encrypted file rather than blindly trusting any password.
  const sampleFile = findFirstEncryptedFile(profilePath);
  if (!sampleFile) {
    return { verified: false, createdVerifyNeeded: false };
  }
  try {
    const encrypted = JSON.parse(fs.readFileSync(sampleFile, 'utf8')) as EncryptedData;
    decrypt(encrypted, key);
    return { verified: true, createdVerifyNeeded: true };
  } catch {
    return { verified: false, createdVerifyNeeded: false };
  }
}

/**
 * Generate a random salt for key derivation
 */
export function generateSalt(): Buffer {
  return crypto.randomBytes(SALT_LENGTH);
}

/**
 * Encrypt data using AES-256-GCM
 * Fast operation when key is already derived
 */
export function encrypt(plaintext: Buffer | string, key: Buffer): EncryptedData {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });

  const plaintextBuffer = typeof plaintext === 'string'
    ? Buffer.from(plaintext, 'utf8')
    : plaintext;

  const encrypted = Buffer.concat([
    cipher.update(plaintextBuffer),
    cipher.final(),
  ]);

  const authTag = cipher.getAuthTag();

  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

/**
 * Decrypt data using AES-256-GCM
 * Fast operation (~0.1ms for typical memory files)
 */
export function decrypt(encrypted: EncryptedData, key: Buffer): Buffer {
  const iv = Buffer.from(encrypted.iv, 'base64');
  const authTag = Buffer.from(encrypted.authTag, 'base64');
  const ciphertext = Buffer.from(encrypted.ciphertext, 'base64');

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(authTag);

  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
}

/**
 * Decrypt data and return as string
 */
export function decryptToString(encrypted: EncryptedData, key: Buffer): string {
  return decrypt(encrypted, key).toString('utf8');
}

/**
 * Check if a profile path is encrypted
 */
export function isProfileEncrypted(profilePath: string): boolean {
  const metaPath = path.join(profilePath, ENCRYPTION_META_FILE);
  return fs.existsSync(metaPath);
}

/**
 * Get encryption metadata for a profile
 */
export function getEncryptionMeta(profilePath: string): EncryptionMeta | null {
  const metaPath = path.join(profilePath, ENCRYPTION_META_FILE);
  if (!fs.existsSync(metaPath)) {
    return null;
  }

  try {
    const content = fs.readFileSync(metaPath, 'utf8');
    return JSON.parse(content) as EncryptionMeta;
  } catch {
    return null;
  }
}

/**
 * Save encryption metadata
 */
export function saveEncryptionMeta(profilePath: string, meta: EncryptionMeta): void {
  const metaPath = path.join(profilePath, ENCRYPTION_META_FILE);
  writeFileAtomically(metaPath, JSON.stringify(meta, null, 2), 'utf8');
}

/**
 * Initialize encryption for a profile
 * Creates metadata, verification file, and caches the derived key
 */
export function initializeEncryption(
  profilePath: string,
  password: string
): { key: Buffer; meta: EncryptionMeta } {
  const salt = generateSalt();
  const key = deriveKey(password, salt);

  const meta: EncryptionMeta = {
    version: 1,
    algorithm: ALGORITHM,
    keyDerivation: 'pbkdf2',
    pbkdf2Iterations: PBKDF2_ITERATIONS,
    pbkdf2Digest: PBKDF2_DIGEST,
    salt: salt.toString('base64'),
    createdAt: new Date().toISOString(),
    encryptedFiles: 0,
  };

  saveEncryptionMeta(profilePath, meta);
  createVerificationFile(profilePath, key);

  // Cache the key (zeroing any previous cached key for this path)
  lockProfile(profilePath);
  keyCache.set(profilePath, {
    key,
    salt,
    unlockedAt: new Date(),
  });

  return { key, meta };
}

/**
 * Unlock an encrypted profile with password
 * Verifies the password before caching the key for subsequent operations.
 */
export function unlockProfile(profilePath: string, password: string): boolean {
  const meta = getEncryptionMeta(profilePath);
  if (!meta) {
    throw new Error('Profile is not encrypted');
  }

  const salt = Buffer.from(meta.salt, 'base64');
  const key = deriveKey(
    password,
    salt,
    meta.pbkdf2Iterations || PBKDF2_ITERATIONS,
    meta.pbkdf2Digest || PBKDF2_DIGEST
  );

  const check = verifyKeyAgainstProfile(profilePath, key);
  if (!check.verified) {
    key.fill(0);
    salt.fill(0);
    return false;
  }

  if (check.createdVerifyNeeded) {
    createVerificationFile(profilePath, key);
  }

  // Cache the verified key (zeroing any previously cached key for this path)
  lockProfile(profilePath);
  keyCache.set(profilePath, {
    key,
    salt,
    unlockedAt: new Date(),
  });

  // Update last unlocked time
  meta.lastUnlockedAt = new Date().toISOString();
  saveEncryptionMeta(profilePath, meta);

  return true;
}

/**
 * Verify password without fully unlocking
 * Uses the stored verification file (or an existing encrypted file on legacy profiles).
 */
export function verifyPassword(profilePath: string, password: string): boolean {
  const meta = getEncryptionMeta(profilePath);
  if (!meta) {
    return false;
  }

  const salt = Buffer.from(meta.salt, 'base64');
  const key = deriveKey(
    password,
    salt,
    meta.pbkdf2Iterations || PBKDF2_ITERATIONS,
    meta.pbkdf2Digest || PBKDF2_DIGEST
  );
  try {
    return verifyKeyAgainstProfile(profilePath, key).verified;
  } finally {
    key.fill(0);
    salt.fill(0);
  }
}

/**
 * Create verification file for password checking
 */
export function createVerificationFile(profilePath: string, key: Buffer): void {
  const encrypted = encrypt('METAHUMAN_ENCRYPTION_VERIFY', key);
  const verifyPath = path.join(profilePath, '.encryption-verify.enc');
  writeFileAtomically(verifyPath, JSON.stringify(encrypted), 'utf8');
}

/**
 * Check if a profile is currently unlocked (key in cache)
 */
export function isProfileUnlocked(profilePath: string): boolean {
  return keyCache.has(profilePath);
}

/**
 * Get the cached key for an unlocked profile
 */
export function getCachedKey(profilePath: string): Buffer | null {
  const cached = keyCache.get(profilePath);
  return cached?.key ?? null;
}

/**
 * Lock a profile (clear and zero key from cache)
 */
export function lockProfile(profilePath: string): void {
  const cached = keyCache.get(profilePath);
  if (cached) {
    cached.key.fill(0);
    cached.salt.fill(0);
    keyCache.delete(profilePath);
  }
}

/**
 * Move a cached profile key when a profile directory is renamed.
 */
export function rekeyCachedProfile(oldProfilePath: string, newProfilePath: string): void {
  const cached = keyCache.get(oldProfilePath);
  if (cached) {
    keyCache.delete(oldProfilePath);
    keyCache.set(newProfilePath, cached);
  }
}

/**
 * Lock all profiles (clear and zero all cached keys)
 */
export function lockAllProfiles(): void {
  for (const cached of keyCache.values()) {
    cached.key.fill(0);
    cached.salt.fill(0);
  }
  keyCache.clear();
}

/**
 * Encrypt a file in place atomically
 */
export function encryptFile(filePath: string, key: Buffer): void {
  const content = fs.readFileSync(filePath);
  const encrypted = encrypt(content, key);
  const encryptedPath = filePath + ENCRYPTED_EXTENSION;

  writeFileAtomically(encryptedPath, JSON.stringify(encrypted), 'utf8');
  fs.unlinkSync(filePath); // Remove original after atomic write succeeds
}

/**
 * Decrypt a file in place atomically
 */
export function decryptFile(filePath: string, key: Buffer): void {
  if (!filePath.endsWith(ENCRYPTED_EXTENSION)) {
    throw new Error('File is not encrypted');
  }

  const content = fs.readFileSync(filePath, 'utf8');
  const encrypted = JSON.parse(content) as EncryptedData;
  const decrypted = decrypt(encrypted, key);

  const decryptedPath = filePath.slice(0, -ENCRYPTED_EXTENSION.length);
  writeFileAtomically(decryptedPath, decrypted);
  fs.unlinkSync(filePath); // Remove encrypted version after atomic write succeeds
}

/**
 * Read an encrypted file (without modifying it)
 */
export function readEncryptedFile(filePath: string, key: Buffer): Buffer {
  const encryptedPath = filePath.endsWith(ENCRYPTED_EXTENSION)
    ? filePath
    : filePath + ENCRYPTED_EXTENSION;

  if (!fs.existsSync(encryptedPath)) {
    // Try reading unencrypted version (migration support)
    if (fs.existsSync(filePath) && !filePath.endsWith(ENCRYPTED_EXTENSION)) {
      return fs.readFileSync(filePath);
    }
    throw new Error(`File not found: ${encryptedPath}`);
  }

  const content = fs.readFileSync(encryptedPath, 'utf8');
  const encrypted = JSON.parse(content) as EncryptedData;
  return decrypt(encrypted, key);
}

/**
 * Read an encrypted JSON file
 */
export function readEncryptedJSON<T>(filePath: string, key: Buffer): T {
  const content = readEncryptedFile(filePath, key);
  return JSON.parse(content.toString('utf8')) as T;
}

/**
 * Write data to an encrypted file
 */
export function writeEncryptedFile(filePath: string, data: Buffer | string, key: Buffer): void {
  const encrypted = encrypt(data, key);
  const encryptedPath = filePath.endsWith(ENCRYPTED_EXTENSION)
    ? filePath
    : filePath + ENCRYPTED_EXTENSION;

  // Ensure directory exists
  const dir = path.dirname(encryptedPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(encryptedPath, JSON.stringify(encrypted), 'utf8');
}

/**
 * Write JSON to an encrypted file
 */
export function writeEncryptedJSON<T>(filePath: string, data: T, key: Buffer): void {
  const json = JSON.stringify(data, null, 2);
  writeEncryptedFile(filePath, json, key);
}

/**
 * Encrypt an entire directory recursively
 * Returns the number of files encrypted
 */
export async function encryptDirectory(
  dirPath: string,
  key: Buffer,
  options: {
    skipPatterns?: RegExp[];
    onProgress?: (file: string, current: number, total: number) => void;
  } = {}
): Promise<number> {
  const { skipPatterns = [], onProgress } = options;

  // Default skip patterns - don't encrypt metadata, already encrypted files (including chunked),
  // or row-encrypted SQLite vector indexes under memory/index/.
  const defaultSkips = [
    /\.encryption-meta\.json$/,
    /\.encryption-verify\.enc$/,
    /\.enc\.chunked$/,
    /\.enc$/,
    /(?:^|[\\/])memory[\\/]index[\\/][^\\/]+\.sqlite(?:-(?:wal|shm|journal))?$/i,
  ];
  const allSkips = [...defaultSkips, ...skipPatterns];

  // Collect all files
  const files: string[] = [];
  const collectFiles = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectFiles(fullPath);
      } else if (entry.isFile()) {
        const shouldSkip = allSkips.some(pattern => pattern.test(fullPath));
        if (!shouldSkip) {
          files.push(fullPath);
        }
      }
    }
  };

  collectFiles(dirPath);

  // Encrypt each file; surface any per-file failures instead of silently dropping them
  let encrypted = 0;
  const failures: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    try {
      encryptFile(file, key);
      encrypted++;
      onProgress?.(file, i + 1, files.length);
    } catch (error) {
      const msg = `${file}: ${(error as Error).message}`;
      console.error(`Failed to encrypt ${msg}`);
      failures.push(msg);
    }
  }

  if (failures.length > 0) {
    throw new Error(`Failed to encrypt ${failures.length} file(s): ${failures.slice(0, 5).join('; ')}`);
  }

  return encrypted;
}

/**
 * Decrypt an entire directory recursively (both .enc and .enc.chunked files)
 * Throws if any file fails to decrypt so callers never strip encryption metadata prematurely.
 */
export async function decryptDirectory(
  dirPath: string,
  key: Buffer,
  options: {
    onProgress?: (file: string, current: number, total: number) => void;
  } = {}
): Promise<number> {
  const { onProgress } = options;

  // Collect all encrypted files (both standard .enc and .enc.chunked), excluding verification marker
  const files: string[] = [];
  const collectFiles = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectFiles(fullPath);
      } else if (
        entry.isFile() &&
        entry.name !== '.encryption-verify.enc' &&
        (fullPath.endsWith(ENCRYPTED_EXTENSION) || fullPath.endsWith(CHUNKED_EXTENSION))
      ) {
        files.push(fullPath);
      }
    }
  };

  collectFiles(dirPath);

  // Decrypt each file; surface any per-file failures instead of silently swallowing them
  let decrypted = 0;
  const failures: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    try {
      if (file.endsWith(CHUNKED_EXTENSION)) {
        await decryptChunkedFileInPlace(file, key);
      } else {
        decryptFile(file, key);
      }
      decrypted++;
      onProgress?.(file, i + 1, files.length);
    } catch (error) {
      const msg = `${file}: ${(error as Error).message}`;
      console.error(`Failed to decrypt ${msg}`);
      failures.push(msg);
    }
  }

  if (failures.length > 0) {
    throw new Error(`Failed to decrypt ${failures.length} file(s): ${failures.slice(0, 5).join('; ')}`);
  }

  return decrypted;
}

async function reencryptChunkedFileToTemp(
  sourcePath: string,
  tempPath: string,
  oldKey: Buffer,
  newKey: Buffer
): Promise<void> {
  const rl = readline.createInterface({
    input: fs.createReadStream(sourcePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  const handle = await fs.promises.open(tempPath, 'w');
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
        await handle.write(JSON.stringify(header) + '\n', null, 'utf8');
      } else {
        const encryptedChunk = JSON.parse(trimmed) as EncryptedData;
        const decryptedChunk = decrypt(encryptedChunk, oldKey);
        const reEncryptedChunk = encrypt(decryptedChunk, newKey);
        await handle.write(JSON.stringify(reEncryptedChunk) + '\n', null, 'utf8');
      }
      lineIndex++;
    }
    if (lineIndex < 2) {
      throw new Error('Invalid chunked file format');
    }
  } finally {
    rl.close();
    await handle.close();
  }
}

/**
 * Change the encryption password for a profile using two-phase staged writes:
 * all .enc and .enc.chunked files are re-encrypted to temp files first so any
 * error aborts cleanly without stranding files under an unpersisted salt.
 */
export async function changePassword(
  profilePath: string,
  currentPassword: string,
  newPassword: string,
  onProgress?: (file: string, current: number, total: number) => void
): Promise<boolean> {
  const meta = getEncryptionMeta(profilePath);
  if (!meta) {
    throw new Error('Profile is not encrypted');
  }

  // Verify current password
  if (!verifyPassword(profilePath, currentPassword)) {
    throw new Error('Current password is incorrect');
  }

  // Derive old (using persisted PBKDF2 params) and new keys
  const oldSalt = Buffer.from(meta.salt, 'base64');
  const oldKey = deriveKey(
    currentPassword,
    oldSalt,
    meta.pbkdf2Iterations || PBKDF2_ITERATIONS,
    meta.pbkdf2Digest || PBKDF2_DIGEST
  );

  const newSalt = generateSalt();
  const newKey = deriveKey(newPassword, newSalt, PBKDF2_ITERATIONS, PBKDF2_DIGEST);

  // Collect all .enc and .enc.chunked files (excluding verification marker)
  const files: string[] = [];
  const collectFiles = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectFiles(fullPath);
      } else if (
        entry.isFile() &&
        entry.name !== '.encryption-verify.enc' &&
        (fullPath.endsWith(ENCRYPTED_EXTENSION) || fullPath.endsWith(CHUNKED_EXTENSION))
      ) {
        files.push(fullPath);
      }
    }
  };

  collectFiles(profilePath);

  const staged: Array<{ target: string; temp: string }> = [];
  try {
    // Phase 1: Stage re-encrypted copies without modifying any original file
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const temp = `${file}.rekey.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      if (file.endsWith(CHUNKED_EXTENSION)) {
        await reencryptChunkedFileToTemp(file, temp, oldKey, newKey);
      } else {
        const content = fs.readFileSync(file, 'utf8');
        const encrypted = JSON.parse(content) as EncryptedData;
        const decrypted = decrypt(encrypted, oldKey);
        const reEncrypted = encrypt(decrypted, newKey);
        fs.writeFileSync(temp, JSON.stringify(reEncrypted), 'utf8');
      }
      staged.push({ target: file, temp });
      onProgress?.(file, i + 1, files.length);
    }

    // Phase 2: Commit staged files, metadata, verification file, and RAM cache
    for (const entry of staged) {
      fs.renameSync(entry.temp, entry.target);
    }

    meta.salt = newSalt.toString('base64');
    meta.pbkdf2Iterations = PBKDF2_ITERATIONS;
    meta.pbkdf2Digest = PBKDF2_DIGEST;
    saveEncryptionMeta(profilePath, meta);
    createVerificationFile(profilePath, newKey);

    lockProfile(profilePath);
    keyCache.set(profilePath, {
      key: newKey,
      salt: newSalt,
      unlockedAt: new Date(),
    });

    return true;
  } catch (error) {
    // Clean up any staged temp files; originals and old salt remain untouched
    for (const entry of staged) {
      try { fs.unlinkSync(entry.temp); } catch {}
    }
    newKey.fill(0);
    newSalt.fill(0);
    console.error('Failed to change encryption password:', error);
    throw error;
  } finally {
    oldKey.fill(0);
    oldSalt.fill(0);
  }
}

/**
 * Get encryption statistics for a profile
 */
export function getEncryptionStats(profilePath: string): {
  isEncrypted: boolean;
  isUnlocked: boolean;
  encryptedFiles: number;
  totalSize: number;
  createdAt?: string;
  lastUnlockedAt?: string;
} {
  const meta = getEncryptionMeta(profilePath);
  const isEncrypted = meta !== null;
  const isUnlocked = isProfileUnlocked(profilePath);

  let encryptedFiles = 0;
  let totalSize = 0;

  if (isEncrypted) {
    const countFiles = (dir: string) => {
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            countFiles(fullPath);
          } else if (
            entry.isFile() &&
            entry.name !== '.encryption-verify.enc' &&
            (fullPath.endsWith(ENCRYPTED_EXTENSION) || fullPath.endsWith(CHUNKED_EXTENSION))
          ) {
            encryptedFiles++;
            totalSize += fs.statSync(fullPath).size;
          }
        }
      } catch {
        // Ignore permission errors
      }
    };
    countFiles(profilePath);
  }

  return {
    isEncrypted,
    isUnlocked,
    encryptedFiles,
    totalSize,
    createdAt: meta?.createdAt,
    lastUnlockedAt: meta?.lastUnlockedAt,
  };
}

/**
 * Chunked encrypted file header (used for large files >500MB)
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
 * Check if a file is a chunked encrypted file
 */
export function isChunkedEncryptedFile(filePath: string): boolean {
  return filePath.endsWith(CHUNKED_EXTENSION);
}

/**
 * Decrypt a chunked encrypted file (streaming line-by-line to avoid V8 string limits)
 */
export async function decryptChunkedFile(filePath: string, key: Buffer): Promise<Buffer> {
  if (!filePath.endsWith(CHUNKED_EXTENSION)) {
    throw new Error('File is not a chunked encrypted file');
  }

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  const chunks: Buffer[] = [];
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
        chunks.push(decrypt(encryptedChunk, key));
      }
      lineIndex++;
    }
  } finally {
    rl.close();
  }

  if (lineIndex < 2) {
    throw new Error('Invalid chunked file format');
  }

  return Buffer.concat(chunks);
}

/**
 * Decrypt a chunked file to a destination file (streaming line-by-line for >500MB files)
 */
export async function decryptChunkedFileToFile(
  sourcePath: string,
  destPath: string,
  key: Buffer,
  onProgress?: (bytesWritten: number, totalBytes: number) => void
): Promise<void> {
  if (!sourcePath.endsWith(CHUNKED_EXTENSION)) {
    throw new Error('Source is not a chunked encrypted file');
  }

  // Ensure destination directory exists
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });

  const rl = readline.createInterface({
    input: fs.createReadStream(sourcePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  const fileHandle = await fs.promises.open(destPath, 'w');
  let bytesWritten = 0;
  let lineIndex = 0;
  let totalBytes = 0;

  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (lineIndex === 0) {
        const header = JSON.parse(trimmed) as ChunkedEncryptionHeader;
        if (header.version !== 2 || header.format !== 'chunked') {
          throw new Error(`Unsupported chunked file version: ${header.version}`);
        }
        totalBytes = header.originalSize;
      } else {
        const encryptedChunk = JSON.parse(trimmed) as EncryptedData;
        const decryptedChunk = decrypt(encryptedChunk, key);
        await fileHandle.write(decryptedChunk);
        bytesWritten += decryptedChunk.length;
        onProgress?.(bytesWritten, totalBytes);
      }
      lineIndex++;
    }
    if (lineIndex < 2) {
      throw new Error('Invalid chunked file format');
    }
  } finally {
    rl.close();
    await fileHandle.close();
  }
}

/**
 * Decrypt a chunked file in place (removes encrypted version)
 */
export async function decryptChunkedFileInPlace(filePath: string, key: Buffer): Promise<void> {
  if (!filePath.endsWith(CHUNKED_EXTENSION)) {
    throw new Error('File is not a chunked encrypted file');
  }

  const destPath = filePath.slice(0, -CHUNKED_EXTENSION.length);
  await decryptChunkedFileToFile(filePath, destPath, key);
  await fs.promises.unlink(filePath);
}
