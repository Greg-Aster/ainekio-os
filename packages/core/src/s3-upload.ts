/**
 * S3 Upload Helper for RunPod S3-compatible storage
 * Uploads training models to S3 to avoid keeping expensive GPU pods running during download
 */

import { DeleteObjectsCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { createHmac, createHash } from 'node:crypto';
import fs, { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { storageClient } from './storage-client.js';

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

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3ObjectKey(key: string): string {
  return key.split('/').map(encodeRfc3986).join('/');
}

/**
 * Generate an AWS SigV4 presigned GET or PUT URL for Cloudflare R2 / S3 / RunPod S3
 * using path-style addressing and UNSIGNED-PAYLOAD so zero credentials enter remote workers.
 */
export function createPresignedS3Url(
  config: S3Config,
  rawKey: string,
  method: 'GET' | 'PUT',
  expiresSeconds = 3600,
  now = new Date(),
): string {
  const endpoint = validateS3Endpoint(config.endpoint);
  const key = normalizeS3Path(rawKey, 's3Key');
  const bucket = config.bucket.trim();
  if (!bucket || bucket.includes('/') || bucket.includes('..')) {
    throw new Error('Invalid S3 bucket name');
  }
  const expires = Math.max(60, Math.min(86400, Math.floor(expiresSeconds)));
  const region = (config.region || 'auto').trim() || 'auto';
  const parsed = new URL(endpoint);
  const host = parsed.host;

  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const canonicalUri = `/${encodeRfc3986(bucket)}/${encodeS3ObjectKey(key)}`;

  const queryParams: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${config.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expires)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  queryParams.sort((a, b) => a[0].localeCompare(b[0]));
  const canonicalQuery = queryParams.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&');
  const canonicalHeaders = `host:${host}\n`;
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${config.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  return `${endpoint}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export async function uploadFileToS3(
  localFile: string,
  s3Key: string,
  config: S3Config,
  signal?: AbortSignal,
): Promise<{ s3Key: string; uploadedBytes: number }> {
  signal?.throwIfAborted();
  const normalizedEndpoint = validateS3Endpoint(config.endpoint);
  const normalizedKey = normalizeS3Path(s3Key, 's3Key');
  const stat = fs.lstatSync(localFile);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Local upload path must be a regular file');
  }
  const client = createS3Client({ ...config, endpoint: normalizedEndpoint, region: config.region || 'auto' });
  const fileStream = createReadStream(localFile);
  try {
    const upload = new Upload({
      client,
      params: { Bucket: config.bucket.trim(), Key: normalizedKey, Body: fileStream },
      queueSize: 4,
      partSize: 10 * 1024 * 1024,
    });
    const onAbort = () => {
      fileStream.destroy(signal?.reason instanceof Error ? signal.reason : new Error('S3 upload aborted'));
      void upload.abort().catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await upload.done();
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return { s3Key: normalizedKey, uploadedBytes: stat.size };
  } finally {
    client.destroy();
  }
}

export async function downloadFileFromS3(
  s3Key: string,
  localDest: string,
  config: S3Config,
  signal?: AbortSignal,
): Promise<{ downloadedBytes: number }> {
  signal?.throwIfAborted();
  const normalizedEndpoint = validateS3Endpoint(config.endpoint);
  const normalizedKey = normalizeS3Path(s3Key, 's3Key');
  const client = createS3Client({ ...config, endpoint: normalizedEndpoint, region: config.region || 'auto' });
  try {
    const response = await client.send(
      new GetObjectCommand({ Bucket: config.bucket.trim(), Key: normalizedKey }),
      { abortSignal: signal },
    );
    if (!response.Body) {
      throw new Error(`S3 object ${normalizedKey} returned empty body`);
    }
    fs.mkdirSync(path.dirname(localDest), { recursive: true, mode: 0o700 });
    const tmpDest = `${localDest}.tmp-${process.pid}-${Date.now()}`;
    try {
      await pipeline(response.Body as NodeJS.ReadableStream, createWriteStream(tmpDest, { mode: 0o600 }));
      fs.renameSync(tmpDest, localDest);
      return { downloadedBytes: fs.statSync(localDest).size };
    } catch (error) {
      try { fs.unlinkSync(tmpDest); } catch {}
      throw error;
    }
  } finally {
    client.destroy();
  }
}

export async function deleteS3Objects(
  s3Keys: readonly string[],
  config: S3Config,
): Promise<number> {
  const keys = s3Keys.map(k => normalizeS3Path(k, 's3Key')).filter(Boolean);
  if (keys.length === 0) return 0;
  const normalizedEndpoint = validateS3Endpoint(config.endpoint);
  const client = createS3Client({ ...config, endpoint: normalizedEndpoint, region: config.region || 'auto' });
  try {
    await client.send(new DeleteObjectsCommand({
      Bucket: config.bucket.trim(),
      Delete: { Objects: keys.map(Key => ({ Key })), Quiet: true },
    }));
    return keys.length;
  } finally {
    client.destroy();
  }
}

/**
 * Load profile-scoped Cloudflare R2 / S3 storage credentials (`etc/r2-storage.json`,
 * encrypted at rest via `storageClient`) with fallback to R2_* / RUNPOD_S3_* env vars.
 */
export function loadProfileS3Config(username: string): S3Config | null {
  const trimmed = typeof username === 'string' ? username.trim() : '';
  if (trimmed && trimmed !== 'guest' && trimmed !== 'anonymous') {
    const read = storageClient.readSync({
      username: trimmed,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'r2-storage.json',
      encoding: 'utf8',
    });
    if (read.success && typeof read.data === 'string') {
      try {
        const parsed = JSON.parse(read.data) as Partial<S3Config>;
        if (parsed.accessKeyId && parsed.secretAccessKey && parsed.endpoint && parsed.bucket) {
          return {
            accessKeyId: String(parsed.accessKeyId).trim(),
            secretAccessKey: String(parsed.secretAccessKey).trim(),
            endpoint: validateS3Endpoint(String(parsed.endpoint).trim()),
            bucket: String(parsed.bucket).trim(),
            region: String(parsed.region || 'auto').trim() || 'auto',
          };
        }
      } catch {
        // Ignore malformed config and fall through to env check.
      }
    }
  }

  const r2Access = process.env.R2_ACCESS_KEY_ID?.trim();
  const r2Secret = process.env.R2_SECRET_ACCESS_KEY?.trim();
  const r2Endpoint = process.env.R2_ENDPOINT?.trim();
  const r2Bucket = process.env.R2_BUCKET?.trim();
  if (r2Access && r2Secret && r2Endpoint && r2Bucket) {
    try {
      return {
        accessKeyId: r2Access,
        secretAccessKey: r2Secret,
        endpoint: validateS3Endpoint(r2Endpoint),
        bucket: r2Bucket,
        region: process.env.R2_REGION?.trim() || 'auto',
      };
    } catch {
      return null;
    }
  }

  return loadS3ConfigFromEnv();
}

export function saveProfileS3Config(username: string, config: S3Config): S3Config {
  const trimmed = typeof username === 'string' ? username.trim() : '';
  if (!trimmed || trimmed === 'guest' || trimmed === 'anonymous') {
    throw new Error('Cannot save R2/S3 storage configuration for guest or anonymous profile');
  }
  const normalized: S3Config = {
    accessKeyId: config.accessKeyId.trim(),
    secretAccessKey: config.secretAccessKey.trim(),
    endpoint: validateS3Endpoint(config.endpoint),
    bucket: config.bucket.trim(),
    region: (config.region || 'auto').trim() || 'auto',
  };
  if (!normalized.accessKeyId || !normalized.secretAccessKey || !normalized.bucket) {
    throw new Error('R2/S3 accessKeyId, secretAccessKey, endpoint, and bucket are required');
  }
  const write = storageClient.writeSync({
    username: trimmed,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'r2-storage.json',
    data: `${JSON.stringify(normalized, null, 2)}\n`,
    encoding: 'utf8',
    mode: 0o600,
  });
  if (!write.success) {
    throw new Error(write.error || 'Failed to persist R2/S3 storage configuration');
  }
  return normalized;
}
