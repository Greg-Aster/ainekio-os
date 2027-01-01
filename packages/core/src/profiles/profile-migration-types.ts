/**
 * Profile Migration Types
 *
 * Shared interfaces and types for profile migration modules.
 */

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
 * Chunked encrypted file header
 */
export interface ChunkedEncryptionHeader {
  version: 2;
  format: 'chunked';
  algorithm: 'aes-256-gcm';
  originalSize: number;
  chunkSize: number;
  chunkCount: number;
}

/**
 * Planned file entry for migration
 */
export interface PlannedFile {
  sourceFile: string;
  relativePath: string;
  logicalRelativePath: string;
  isSourceEnc: boolean;
  isSourceChunked: boolean;
  destLogicalPath: string;
  skipEncryption: boolean;
}

/**
 * Validated migration source/destination state
 */
export interface ValidatedMigrationState {
  resolvedSource: string;
  resolvedDest: string;
  sourceIsAesEncrypted: boolean;
  sourceEncryptionKey: Buffer | null;
}

/**
 * Result of setting up target encryption/containers
 */
export interface EncryptionSetupState {
  actualDestination: string;
  encryptionKey: Buffer | null;
  encryptionSalt: Buffer | null;
  veracryptContainerPath?: string;
  luksContainerPath?: string;
}
