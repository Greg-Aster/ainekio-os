/**
 * Safe File Operations
 *
 * Provides atomic file writes with automatic backups to prevent data loss.
 * - Creates timestamped backups before writing
 * - Validates JSON before writing
 * - Can recover from corrupted files
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const LOG_PREFIX = '[safe-file]';
const MAX_BACKUPS = 5;
const SENSITIVE_FILENAMES = new Set([
  'runpod.json',
  'users.json',
  'sync-server.json',
  'recovery-codes.json',
  'llm-credentials.json',
]);

/**
 * Resolve permissions to apply on write/restore:
 * - Always enforce 0o600 on sensitive credential/account files
 * - Otherwise preserve existing file permissions if the file already exists
 */
function resolveFileMode(filePath: string): number | undefined {
  if (SENSITIVE_FILENAMES.has(path.basename(filePath).toLowerCase())) {
    return 0o600;
  }
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch {
    return undefined;
  }
}

/**
 * Atomically write validated JSON text using a unique temporary file + rename.
 */
function writeJsonAtomically(filePath: string, jsonString: string, mode?: number): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tempPath, jsonString, mode !== undefined ? { encoding: 'utf-8', mode } : 'utf-8');
    if (mode !== undefined) {
      fs.chmodSync(tempPath, mode);
    }

    // Verify the temp file is valid JSON before swapping into place
    const written = fs.readFileSync(tempPath, 'utf-8');
    JSON.parse(written);

    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch {}
    throw error;
  }
}

/**
 * Get the backup directory for a file
 */
function getBackupDir(filePath: string): string {
  const dir = path.dirname(filePath);
  return path.join(dir, '.backups');
}

/**
 * Get backup filename with timestamp
 */
function getBackupName(filePath: string): string {
  const basename = path.basename(filePath);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `${basename}.${timestamp}.bak`;
}

function isBackupForFile(entryName: string, basename: string): boolean {
  return entryName.startsWith(`${basename}.`) && entryName.endsWith('.bak');
}

/**
 * Create a backup of a file before modifying it.
 * Only backs up non-empty, syntactically valid JSON files.
 */
export function backupFile(filePath: string): string | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }

  let stats: fs.Stats;
  try {
    stats = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (stats.size === 0) {
    // Don't backup empty/corrupted files
    return null;
  }

  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
    JSON.parse(content);
  } catch {
    // Don't copy corrupt JSON into .backups/
    return null;
  }

  try {
    const backupDir = getBackupDir(filePath);
    fs.mkdirSync(backupDir, { recursive: true });

    let backupPath = path.join(backupDir, getBackupName(filePath));
    if (fs.existsSync(backupPath)) {
      const basename = path.basename(filePath);
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      backupPath = path.join(backupDir, `${basename}.${timestamp}.${crypto.randomBytes(2).toString('hex')}.bak`);
    }

    const mode = resolveFileMode(filePath);
    writeJsonAtomically(backupPath, content, mode);

    // Clean up old backups (keep only MAX_BACKUPS)
    cleanupOldBackups(filePath);

    console.log(`${LOG_PREFIX} Backed up ${path.basename(filePath)} to ${backupPath}`);
    return backupPath;
  } catch (error) {
    console.error(`${LOG_PREFIX} Failed to backup ${filePath}:`, error);
    return null;
  }
}

/**
 * Clean up old backups, keeping only the most recent MAX_BACKUPS
 */
function cleanupOldBackups(filePath: string): void {
  const backupDir = getBackupDir(filePath);
  const basename = path.basename(filePath);

  if (!fs.existsSync(backupDir)) return;

  const backups = fs.readdirSync(backupDir)
    .filter(f => isBackupForFile(f, basename))
    .map(f => ({
      name: f,
      path: path.join(backupDir, f),
      mtime: fs.statSync(path.join(backupDir, f)).mtime.getTime(),
    }))
    .sort((a, b) => b.mtime - a.mtime);

  // Remove old backups
  for (let i = MAX_BACKUPS; i < backups.length; i++) {
    try {
      fs.unlinkSync(backups[i].path);
    } catch {}
  }
}

/**
 * Get list of available backups for a file
 */
export function listFileBackups(filePath: string): Array<{ path: string; timestamp: Date; size: number }> {
  const backupDir = getBackupDir(filePath);
  const basename = path.basename(filePath);

  if (!fs.existsSync(backupDir)) return [];

  return fs.readdirSync(backupDir)
    .filter(f => isBackupForFile(f, basename))
    .map(f => {
      const fullPath = path.join(backupDir, f);
      const stats = fs.statSync(fullPath);
      return {
        path: fullPath,
        timestamp: stats.mtime,
        size: stats.size,
      };
    })
    .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
}

/**
 * Restore a file from its most recent syntactically valid backup atomically
 */
export function restoreFromBackup(filePath: string): boolean {
  const backups = listFileBackups(filePath);

  if (backups.length === 0) {
    console.error(`${LOG_PREFIX} No backups found for ${filePath}`);
    return false;
  }

  const mode = resolveFileMode(filePath);

  // Find the newest non-empty, syntactically valid JSON backup
  for (const backup of backups) {
    if (backup.size <= 0) continue;
    try {
      const content = fs.readFileSync(backup.path, 'utf-8');
      JSON.parse(content);
      writeJsonAtomically(filePath, content, mode);
      console.log(`${LOG_PREFIX} Restored ${filePath} from ${backup.path}`);
      return true;
    } catch (error) {
      console.error(`${LOG_PREFIX} Skipping invalid/unreadable backup ${backup.path}:`, error);
    }
  }

  console.error(`${LOG_PREFIX} All backups are empty/corrupted`);
  return false;
}

/**
 * Safely write JSON to a file with backup
 */
export function safeWriteJSON(filePath: string, data: unknown): void {
  // Validate the data is serializable before creating backups or temp files
  let jsonString: string | undefined;
  try {
    jsonString = JSON.stringify(data, null, 2);
  } catch (error) {
    throw new Error(`Failed to serialize data: ${(error as Error).message}`);
  }
  if (jsonString === undefined) {
    throw new Error('Failed to serialize data: value is not JSON-serializable');
  }

  const mode = resolveFileMode(filePath);

  // Backup existing valid file before replacing it
  backupFile(filePath);

  // Atomic temp-file write + rename
  writeJsonAtomically(filePath, jsonString, mode);
}

/**
 * Safely read JSON from a file, recovering from backup at most once if corrupted
 */
export function safeReadJSON<T>(filePath: string, defaultValue?: T): T {
  // Check if file exists
  if (!fs.existsSync(filePath)) {
    if (defaultValue !== undefined) {
      return defaultValue;
    }
    throw new Error(`File not found: ${filePath}`);
  }

  let initialError: unknown;
  try {
    const stats = fs.statSync(filePath);
    if (stats.size === 0) {
      throw new Error(`File is empty/corrupted: ${filePath}`);
    }
    const content = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(content) as T;
  } catch (error) {
    initialError = error;
    console.warn(`${LOG_PREFIX} Failed to read/parse ${filePath}:`, error);
  }

  // Single bounded restore attempt (never recurse)
  if (restoreFromBackup(filePath)) {
    try {
      const restoredContent = fs.readFileSync(filePath, 'utf-8');
      return JSON.parse(restoredContent) as T;
    } catch (error) {
      initialError = error;
      console.warn(`${LOG_PREFIX} Restored file could not be parsed for ${filePath}:`, error);
    }
  }

  if (defaultValue !== undefined) {
    return defaultValue;
  }
  throw initialError instanceof Error
    ? initialError
    : new Error(`File is corrupted and no backup available: ${filePath}`);
}

/**
 * Check if a JSON file is valid (exists and parseable)
 */
export function isValidJSON(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;

  try {
    const stats = fs.statSync(filePath);
    if (stats.size === 0) return false;

    const content = fs.readFileSync(filePath, 'utf-8');
    JSON.parse(content);
    return true;
  } catch {
    return false;
  }
}

/**
 * Scan a directory for corrupted JSON files and attempt recovery
 */
export function recoverCorruptedFiles(directory: string): { recovered: string[]; failed: string[] } {
  const recovered: string[] = [];
  const failed: string[] = [];

  if (!fs.existsSync(directory)) {
    return { recovered, failed };
  }

  const scanDir = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        if (entry.name !== '.backups' && entry.name !== 'node_modules') {
          scanDir(fullPath);
        }
      } else if (entry.name.endsWith('.json')) {
        if (!isValidJSON(fullPath)) {
          console.log(`${LOG_PREFIX} Found corrupted file: ${fullPath}`);
          if (restoreFromBackup(fullPath)) {
            recovered.push(fullPath);
          } else {
            failed.push(fullPath);
          }
        }
      }
    }
  };

  scanDir(directory);
  return { recovered, failed };
}
