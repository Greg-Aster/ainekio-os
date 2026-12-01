/**
 * S3 Upload Helper for RunPod S3-compatible storage
 * Uploads training models to S3 to avoid keeping expensive GPU pods running during download
 */

import { S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import fs, { createReadStream } from 'node:fs';
import path from 'node:path';

export interface S3Config {
  accessKeyId: string;
  secretAccessKey: string;
  endpoint: string;
  bucket: string;
  region?: string;
}

export interface S3UploadResult {
  success: boolean;
  s3Key?: string;
  s3Url?: string;
  error?: string;
  uploadedBytes?: number;
}

function validateS3Endpoint(rawEndpoint: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    throw new Error('Invalid S3 endpoint URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('S3 endpoint must use https:');
  }
  if (parsed.username || parsed.password) {
    throw new Error('S3 endpoint must not contain embedded credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('S3 endpoint must not contain query parameters or fragments');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeS3Path(rawPath: string, label: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error(`${label} must be non-empty`);
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw new Error(`${label} must not start with a leading slash`);
  }
  const posixRaw = trimmed.replace(/\\/g, '/');
  if (posixRaw.split('/').some(segment => segment === '..')) {
    throw new Error(`${label} must not contain '..' segments`);
  }
  const normalized = path.posix.normalize(posixRaw).replace(/\/+$/, '');
  if (
    !normalized
    || normalized === '.'
    || normalized === '..'
    || normalized.startsWith('/')
    || normalized.split('/').includes('..')
  ) {
    throw new Error(`Invalid ${label}`);
  }
  return normalized;
}

function compileExcludePattern(pattern: string): RegExp {
  const collapsed = pattern.replace(/\*+/g, '*');
  const escaped = collapsed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 's');
}

/**
 * Create S3 client from validated config
 */
function createS3Client(config: S3Config): S3Client {
  return new S3Client({
    region: config.region || 'us-east-1',
    endpoint: config.endpoint,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    forcePathStyle: true, // Required for RunPod S3
  });
}

/**
 * Load S3 config from environment variables
 */
export function loadS3ConfigFromEnv(): S3Config | null {
  const accessKeyId = process.env.RUNPOD_S3_ACCESS_KEY?.trim();
  const secretAccessKey = process.env.RUNPOD_S3_SECRET_KEY?.trim();
  const rawEndpoint = process.env.RUNPOD_S3_ENDPOINT?.trim() || 'https://storage.runpod.io';
  const bucket = process.env.RUNPOD_S3_BUCKET?.trim() || 'metahuman-training';
  const region = process.env.RUNPOD_S3_REGION?.trim() || 'us-east-1';

  if (!accessKeyId || !secretAccessKey || !bucket) {
    return null;
  }

  let endpoint: string;
  try {
    endpoint = validateS3Endpoint(rawEndpoint);
  } catch (error) {
    console.warn(
      '[s3-upload] Ignoring invalid RUNPOD_S3_ENDPOINT:',
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }

  return {
    accessKeyId,
    secretAccessKey,
    endpoint,
    bucket,
    region,
  };
}

/**
 * Upload a directory to S3 recursively
 */
export async function uploadDirectoryToS3(
  localDir: string,
  s3Prefix: string,
  config: S3Config,
  excludePatterns: string[] = [],
  onProgress?: (currentFile: string, filesComplete: number, totalFiles: number) => void,
  signal?: AbortSignal,
): Promise<S3UploadResult> {
  let client: S3Client | null = null;
  try {
    signal?.throwIfAborted();
    const normalizedEndpoint = validateS3Endpoint(config.endpoint);
    const normalizedPrefix = normalizeS3Path(s3Prefix, 's3Prefix');
    const bucket = config.bucket.trim();
    if (!bucket || bucket.includes('/') || bucket.includes('..')) {
      throw new Error('Invalid S3 bucket name');
    }

    const rootStats = fs.lstatSync(localDir);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      throw new Error('Local upload path must be a regular directory');
    }

    const validatedConfig: S3Config = {
      ...config,
      endpoint: normalizedEndpoint,
      bucket,
      region: config.region || 'us-east-1',
    };

    client = createS3Client(validatedConfig);
    const files = getAllFiles(localDir, excludePatterns);
    let filesComplete = 0;
    let uploadedBytes = 0;

    console.log(`📤 Uploading ${files.length} files to S3...`);

    for (const file of files) {
      signal?.throwIfAborted();

      const fileStats = fs.lstatSync(file);
      if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
        continue;
      }

      const relativePath = path.relative(localDir, file).split(path.sep).join('/');
      const safeRelative = normalizeS3Path(relativePath, 'S3 object relative path');
      const s3Key = normalizeS3Path(path.posix.join(normalizedPrefix, safeRelative), 'S3 object key');

      if (onProgress) {
        onProgress(relativePath, filesComplete, files.length);
      }

      const fileStream = createReadStream(file);
      const upload = new Upload({
        client,
        params: {
          Bucket: validatedConfig.bucket,
          Key: s3Key,
          Body: fileStream,
        },
        partSize: 10 * 1024 * 1024,
        queueSize: 4,
      });

      const onAbort = () => {
        fileStream.destroy();
        void upload.abort().catch(() => {});
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        if (signal?.aborted) {
          onAbort();
          signal.throwIfAborted();
        }
        await upload.done();
      } catch (uploadError) {
        fileStream.destroy();
        void upload.abort().catch(() => {});
        throw uploadError;
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }

      uploadedBytes += fileStats.size;
      filesComplete++;

      const sizeMB = (fileStats.size / (1024 * 1024)).toFixed(2);
      console.log(`  ✓ ${relativePath} (${sizeMB}MB)`);
    }

    const s3Url = `${normalizedEndpoint}/${validatedConfig.bucket}/${normalizedPrefix}`;

    return {
      success: true,
      s3Key: normalizedPrefix,
      s3Url,
      uploadedBytes,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    client?.destroy();
  }
}

/**
 * Get all regular files in a directory recursively, excluding patterns
 */
function getAllFiles(dirPath: string, excludePatterns: string[] = []): string[] {
  const files: string[] = [];
  const compiledExcludes = excludePatterns.map(compileExcludePattern);

  function walk(currentPath: string) {
    const entries = fs.readdirSync(currentPath, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(currentPath, entry.name);
      const relativePath = path.relative(dirPath, fullPath).split(path.sep).join('/');

      const shouldExclude = compiledExcludes.some(
        regex => regex.test(relativePath) || regex.test(entry.name),
      );
      if (shouldExclude) {
        continue;
      }

      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }

  walk(dirPath);
  return files;
}
