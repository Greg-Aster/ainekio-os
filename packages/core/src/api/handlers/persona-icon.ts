/**
 * Persona Icon API Handler
 *
 * GET the persona's avatar icon image.
 * Returns binary image data (not JSON).
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { loadPersonaCore } from '../../auth/identity.js';
import { ENCRYPTED_EXTENSION } from '../../security/encryption.js';
import { storageClient } from '../../storage/storage-client.js';

const ALLOWED_ICON_CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};

function isPathWithin(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + path.sep);
}

/**
 * GET /api/persona-icon - Get persona avatar icon image
 */
export async function handleGetPersonaIcon(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return {
      status: 401,
      error: 'Authentication required',
    };
  }

  try {
    const persona = loadPersonaCore(req.user.username);
    const rawIconConfig = persona.identity?.icon;

    if (typeof rawIconConfig !== 'string' || !rawIconConfig.trim()) {
      return {
        status: 404,
        error: 'No icon configured',
      };
    }

    const iconConfig = rawIconConfig.trim();

    // Never allow absolute paths, null bytes, or parent directory traversal
    if (
      iconConfig.includes('\0')
      || path.isAbsolute(iconConfig)
      || iconConfig.startsWith('/')
      || iconConfig.startsWith('\\')
      || iconConfig.split(/[\\/]/).some((segment) => segment === '..')
    ) {
      return {
        status: 403,
        error: 'Invalid icon path',
      };
    }

    // Allowlist image extensions only
    const ext = path.extname(iconConfig).toLowerCase();
    const contentType = ALLOWED_ICON_CONTENT_TYPES[ext];
    if (!contentType) {
      return {
        status: 403,
        error: 'Unsupported icon file type',
      };
    }

    // Resolve strictly relative to the authenticated user's persona/ directory
    const personaPathResult = storageClient.resolvePath({
      username: req.user.username,
      category: 'config',
      subcategory: 'persona',
    });
    if (!personaPathResult.success || !personaPathResult.path) {
      return {
        status: 404,
        error: 'Persona directory not available',
      };
    }

    const personaRoot = path.resolve(personaPathResult.path);
    const resolvedIconPath = path.resolve(personaRoot, iconConfig);
    if (!isPathWithin(resolvedIconPath, personaRoot) || resolvedIconPath === personaRoot) {
      return {
        status: 403,
        error: 'Icon path escapes persona directory',
      };
    }

    if (!existsSync(personaRoot)) {
      return {
        status: 404,
        error: 'Persona directory not available',
      };
    }

    // Verify symlinks (for both plaintext and AES-256 .enc files) stay within realpath(persona/)
    const realPersonaRoot = realpathSync(personaRoot);
    const encryptedIconPath = `${resolvedIconPath}${ENCRYPTED_EXTENSION}`;
    const existingCandidates = [resolvedIconPath, encryptedIconPath].filter((candidate) => existsSync(candidate));

    if (existingCandidates.length === 0) {
      return {
        status: 404,
        error: 'Icon file not found',
      };
    }

    for (const candidate of existingCandidates) {
      const realCandidate = realpathSync(candidate);
      if (
        !isPathWithin(realCandidate, realPersonaRoot)
        || realCandidate === realPersonaRoot
        || !statSync(realCandidate).isFile()
      ) {
        return {
          status: 403,
          error: 'Icon path escapes persona directory',
        };
      }
    }

    const relativeIconPath = path.relative(personaRoot, resolvedIconPath);
    const readResult = storageClient.readSync({
      username: req.user.username,
      category: 'config',
      subcategory: 'persona',
      relativePath: relativeIconPath,
    });

    if (!readResult.success || !readResult.data) {
      const message = readResult.error || 'Icon file not found';
      if (message.includes('File not found')) {
        return {
          status: 404,
          error: 'Icon file not found',
        };
      }
      if (message.includes('locked')) {
        return {
          status: 423,
          error: message,
        };
      }
      return {
        status: 500,
        error: 'Error loading icon',
      };
    }

    const fileBuffer = Buffer.isBuffer(readResult.data)
      ? readResult.data
      : Buffer.from(readResult.data);

    return {
      status: 200,
      binary: fileBuffer,
      contentType,
      headers: {
        'Cache-Control': 'private, max-age=300',
      },
    };
  } catch (error) {
    console.error('[persona-icon] GET failed:', error);
    return {
      status: 500,
      error: 'Error loading icon',
    };
  }
}
