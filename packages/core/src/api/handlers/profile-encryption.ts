import fs from 'node:fs';
import path from 'node:path';
import type { UnifiedHandler } from '../types.js';
import { streamResponse } from '../types.js';
import { audit } from '../../system/audit.js';
import { getProfilePaths } from '../../storage/path-builder.js';
import { isExternalStoragePath } from '../../security/path-security.js';
import {
  createVerificationFile,
  decryptDirectory,
  deriveKey,
  ENCRYPTION_META_FILE,
  encryptDirectory,
  generateSalt,
  getEncryptionMeta,
  isProfileEncrypted,
  lockProfile as lockAesProfile,
  saveEncryptionMeta,
  unlockProfile as unlockAesProfile,
  verifyPassword,
  type EncryptionMeta,
} from '../../security/encryption.js';
import {
  getProfileStorageConfig,
  updateProfileStorage,
  verifyUserPassword,
} from '../../auth/users.js';

type Progress = {
  step: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  message: string;
  progress?: number;
  error?: string;
};

function event(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function createQueuedStream(run: (push: (payload: Record<string, unknown>) => void) => Promise<void>): AsyncIterable<string> {
  return (async function* queuedStream() {
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    let done = false;

    const push = (payload: Record<string, unknown>): void => {
      queue.push(event(payload));
      if (wake) {
        wake();
        wake = null;
      }
    };

    run(push).finally(() => {
      done = true;
      if (wake) {
        wake();
        wake = null;
      }
    });

    while (!done || queue.length > 0) {
      while (queue.length > 0) {
        yield queue.shift()!;
      }

      if (done) break;

      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  })();
}

export const handleEncryptProfilePath: UnifiedHandler = async (req) => {
  if (!req.user.isAuthenticated) {
    return { status: 401, data: { error: 'Not authenticated' } };
  }
  if (req.user.role === 'guest') {
    return { status: 403, data: { error: 'Guest accounts cannot encrypt profiles' } };
  }

  const { password, type = 'aes256', useLoginPassword = false } = req.body ?? {};

  const minPasswordLength = useLoginPassword ? 6 : 8;
  if (typeof password !== 'string' || password.length < minPasswordLength) {
    return {
      status: 400,
      data: { error: `Password must be at least ${minPasswordLength} characters` },
    };
  }

  if (type !== 'aes256') {
    return { status: 400, data: { error: 'Only AES-256 encryption is supported for in-place encryption' } };
  }

  if (useLoginPassword && !verifyUserPassword(req.user.username, password)) {
    return {
      status: 401,
      error: 'Incorrect login password',
      headers: { 'X-Auth-Failure-Reason': 'invalid-password' },
      data: {
        error: 'Incorrect login password',
        code: 'INVALID_PASSWORD',
        sessionExpired: false,
      },
    };
  }

  const existingEncryptionType = getProfileStorageConfig(req.user.username)?.encryption?.type;
  if (existingEncryptionType === 'luks' || existingEncryptionType === 'veracrypt') {
    return {
      status: 400,
      data: {
        error: `Profile is already encrypted with ${existingEncryptionType.toUpperCase()} volume encryption`,
      },
    };
  }

  const profilePaths = getProfilePaths(req.user.username);

  if (isProfileEncrypted(profilePaths.root)) {
    return { status: 400, data: { error: 'Profile is already encrypted' } };
  }

  return streamResponse(createQueuedStream(async (push) => {
    const sendProgress = (progress: Progress) => push({ progress });
    const sendResult = (result: Record<string, unknown>) => push({ result });

    try {
      audit({
        level: 'info',
        category: 'security',
        event: 'profile_encryption_started',
        details: {
          userId: req.user.userId,
          profilePath: profilePaths.root,
          encryptionType: type,
        },
        actor: req.user.userId,
      });

      sendProgress({ step: 'init', status: 'running', message: 'Initializing encryption...' });
      const salt = generateSalt();
      const key = deriveKey(password, salt);
      let totalEncrypted = 0;

      try {
        sendProgress({ step: 'init', status: 'completed', message: 'Encryption key derived' });
        sendProgress({ step: 'encrypt', status: 'running', message: 'Encrypting profile data...', progress: 0 });

        // Encrypt memory/ and persona/ data; keep etc/ plaintext because config loaders
        // (model-resolver, sleep-config, voice-settings) read etc/*.json directly.
        const dirsToEncrypt = ['memory', 'persona'];

        for (const dir of dirsToEncrypt) {
          const dirPath = path.join(profilePaths.root, dir);
          if (!fs.existsSync(dirPath)) continue;
          const encrypted = await encryptDirectory(dirPath, key, {
            onProgress: (_file, current, total) => {
              const dirProgress = total > 0 ? (current / total) * 100 : 100;
              sendProgress({
                step: 'encrypt',
                status: 'running',
                message: `Encrypting ${dir}... (${current}/${total})`,
                progress: Math.round(dirProgress),
              });
            },
          });
          totalEncrypted += encrypted;
        }

        sendProgress({ step: 'encrypt', status: 'completed', message: `Encrypted ${totalEncrypted} files`, progress: 100 });
        sendProgress({ step: 'finalize', status: 'running', message: 'Saving encryption metadata...' });

        const meta: EncryptionMeta = {
          version: 1,
          algorithm: 'aes-256-gcm',
          keyDerivation: 'pbkdf2',
          pbkdf2Iterations: 100_000,
          pbkdf2Digest: 'sha512',
          salt: salt.toString('base64'),
          createdAt: new Date().toISOString(),
          encryptedFiles: totalEncrypted,
          useLoginPassword,
        };

        saveEncryptionMeta(profilePaths.root, meta);
        createVerificationFile(profilePaths.root, key);
        // Keep the active session unlocked in RAM immediately after enabling AES-256
        unlockAesProfile(profilePaths.root, password);
      } finally {
        key.fill(0);
        salt.fill(0);
      }

      const currentConfig = getProfileStorageConfig(req.user.username);
      updateProfileStorage(req.user.userId, {
        ...currentConfig,
        path: currentConfig?.path || profilePaths.root,
        type: 'encrypted',
        encryption: {
          type: 'aes256',
          unlocked: true,
          encryptedAt: new Date().toISOString(),
          useLoginPassword,
        },
      });

      sendProgress({ step: 'finalize', status: 'completed', message: 'Encryption metadata saved' });
      sendProgress({ step: 'complete', status: 'completed', message: 'Profile encryption complete!' });

      audit({
        level: 'info',
        category: 'security',
        event: 'profile_encryption_completed',
        details: {
          userId: req.user.userId,
          profilePath: profilePaths.root,
          filesEncrypted: totalEncrypted,
        },
        actor: req.user.userId,
      });

      sendResult({ success: true, filesProcessed: totalEncrypted });
    } catch (error) {
      const errorMessage = (error as Error).message || 'Encryption failed';
      audit({
        level: 'error',
        category: 'security',
        event: 'profile_encryption_failed',
        details: {
          userId: req.user.userId,
          profilePath: profilePaths.root,
          error: errorMessage,
        },
        actor: req.user.userId,
      });
      sendProgress({ step: 'error', status: 'failed', message: 'Encryption failed', error: errorMessage });
      sendResult({ success: false, error: errorMessage });
    }
  }));
};

export const handleDecryptProfilePath: UnifiedHandler = async (req) => {
  if (!req.user.isAuthenticated) {
    return { status: 401, data: { error: 'Not authenticated' } };
  }
  if (req.user.role === 'guest') {
    return { status: 403, data: { error: 'Guest accounts cannot decrypt profiles' } };
  }

  const profilePaths = getProfilePaths(req.user.username);
  const { password } = req.body ?? {};

  if (!password) {
    return { status: 400, data: { error: 'Password is required' } };
  }

  if (!isProfileEncrypted(profilePaths.root)) {
    return { status: 400, data: { error: 'Profile is not encrypted' } };
  }

  if (!verifyPassword(profilePaths.root, password)) {
    return {
      status: 401,
      error: 'Incorrect password',
      headers: { 'X-Auth-Failure-Reason': 'invalid-password' },
      data: {
        error: 'Incorrect password',
        code: 'INVALID_PASSWORD',
        sessionExpired: false,
      },
    };
  }

  return streamResponse(createQueuedStream(async (push) => {
    const sendProgress = (progress: Progress) => push({ progress });
    const sendResult = (result: Record<string, unknown>) => push({ result });

    try {
      audit({
        level: 'info',
        category: 'security',
        event: 'profile_decryption_started',
        details: {
          userId: req.user.userId,
          profilePath: profilePaths.root,
        },
        actor: req.user.userId,
      });

      sendProgress({ step: 'init', status: 'running', message: 'Verifying encryption metadata...' });
      const meta = getEncryptionMeta(profilePaths.root);
      if (!meta) {
        throw new Error('Encryption metadata not found');
      }

      const salt = Buffer.from(meta.salt, 'base64');
      const key = deriveKey(password, salt, meta.pbkdf2Iterations, meta.pbkdf2Digest);
      sendProgress({ step: 'init', status: 'completed', message: 'Decryption key derived' });
      sendProgress({ step: 'decrypt', status: 'running', message: 'Decrypting profile data...', progress: 0 });

      let totalDecrypted = 0;
      // Include etc/ during decryption so any legacy profiles with encrypted etc/ still decrypt cleanly.
      // Any per-file decryption error throws so metadata/salt is never deleted while files remain encrypted.
      const dirsToDecrypt = ['memory', 'persona', 'etc'];
      try {
        for (const dir of dirsToDecrypt) {
          const dirPath = path.join(profilePaths.root, dir);
          if (!fs.existsSync(dirPath)) continue;
          const decrypted = await decryptDirectory(dirPath, key, {
            onProgress: (_file, current, total) => {
              const dirProgress = total > 0 ? (current / total) * 100 : 100;
              sendProgress({
                step: 'decrypt',
                status: 'running',
                message: `Decrypting ${dir}... (${current}/${total})`,
                progress: Math.round(dirProgress),
              });
            },
          });
          totalDecrypted += decrypted;
        }
      } finally {
        key.fill(0);
        salt.fill(0);
      }

      sendProgress({ step: 'decrypt', status: 'completed', message: `Decrypted ${totalDecrypted} files`, progress: 100 });
      sendProgress({ step: 'cleanup', status: 'running', message: 'Removing encryption metadata...' });

      const metaPath = path.join(profilePaths.root, ENCRYPTION_META_FILE);
      const verifyPath = path.join(profilePaths.root, '.encryption-verify.enc');

      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
      if (fs.existsSync(verifyPath)) fs.unlinkSync(verifyPath);

      lockAesProfile(profilePaths.root);

      const currentConfig = getProfileStorageConfig(req.user.username);
      const nextStorageType: 'internal' | 'external' = currentConfig?.type === 'external' || isExternalStoragePath(profilePaths.root)
        ? 'external'
        : 'internal';
      updateProfileStorage(req.user.userId, {
        ...currentConfig,
        path: currentConfig?.path || profilePaths.root,
        type: nextStorageType,
        encryption: {
          type: 'none',
        },
      });

      sendProgress({ step: 'cleanup', status: 'completed', message: 'Encryption metadata removed' });
      sendProgress({ step: 'complete', status: 'completed', message: 'Profile decryption complete!' });

      audit({
        level: 'info',
        category: 'security',
        event: 'profile_decryption_completed',
        details: {
          userId: req.user.userId,
          profilePath: profilePaths.root,
          filesDecrypted: totalDecrypted,
        },
        actor: req.user.userId,
      });

      sendResult({ success: true, filesProcessed: totalDecrypted });
    } catch (error) {
      const errorMessage = (error as Error).message || 'Decryption failed';
      audit({
        level: 'error',
        category: 'security',
        event: 'profile_decryption_failed',
        details: {
          userId: req.user.userId,
          profilePath: profilePaths.root,
          error: errorMessage,
        },
        actor: req.user.userId,
      });
      sendProgress({ step: 'error', status: 'failed', message: 'Decryption failed', error: errorMessage });
      sendResult({ success: false, error: errorMessage });
    }
  }));
};
