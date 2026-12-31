import fs from 'node:fs';
import path from 'node:path';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  successResponse,
  unauthorizedResponse,
} from '../types.js';
import { audit } from '../../system/audit.js';
import { systemPaths } from '../../storage/paths.js';
import { safeWriteJSON } from '../../storage/safe-file.js';

type IndexContentMode = 'user' | 'all' | 'agent';

interface EmbeddingsConfig {
  enabled?: boolean;
  model?: string;
  provider?: string;
  description?: string;
  indexContentMode?: IndexContentMode;
  indexContentModeOptions?: Record<string, string>;
  [key: string]: unknown;
}

const VALID_INDEX_CONTENT_MODES = new Set<IndexContentMode>(['user', 'all', 'agent']);

function isValidIndexContentMode(value: unknown): value is IndexContentMode {
  return typeof value === 'string' && VALID_INDEX_CONTENT_MODES.has(value as IndexContentMode);
}

function getEmbeddingsConfigPath(): string {
  return path.join(systemPaths.root, 'etc', 'embeddings.json');
}

function readExistingConfigStrict(): EmbeddingsConfig {
  const configPath = getEmbeddingsConfigPath();
  if (!fs.existsSync(configPath)) {
    return { indexContentMode: 'user' };
  }

  const raw = fs.readFileSync(configPath, 'utf-8');
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Embeddings configuration must be a JSON object');
  }
  return parsed as EmbeddingsConfig;
}

export async function handleGetEmbeddingsConfig(req?: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req?.user?.isAuthenticated) {
    return unauthorizedResponse('Authentication required');
  }
  if (req.user.role === 'guest') {
    return forbiddenResponse('Guest sessions cannot access embeddings configuration');
  }

  try {
    return successResponse(readExistingConfigStrict());
  } catch (error) {
    console.error('[embeddings] GET error:', error);
    return errorResponse('Failed to load embeddings configuration', 500);
  }
}

export async function handleUpdateEmbeddingsConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req?.user?.isAuthenticated) {
    return unauthorizedResponse('Authentication required');
  }
  if (req.user.role !== 'owner') {
    return forbiddenResponse('Owner role required to update embeddings configuration');
  }

  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return badRequestResponse('Request body must be a JSON object');
  }

  const requestedMode = (body as Record<string, unknown>).indexContentMode;
  if (!isValidIndexContentMode(requestedMode)) {
    return badRequestResponse('indexContentMode must be one of: user, all, agent');
  }

  try {
    // Fail closed on read/parse error instead of overwriting etc/embeddings.json with stripped defaults.
    const existingConfig = readExistingConfigStrict();
    const updatedConfig: EmbeddingsConfig = {
      ...existingConfig,
      indexContentMode: requestedMode,
    };

    safeWriteJSON(getEmbeddingsConfigPath(), updatedConfig);

    audit({
      level: 'info',
      category: 'system',
      event: 'embeddings_config_updated',
      details: {
        indexContentMode: updatedConfig.indexContentMode,
      },
      actor: req.user.username,
    });

    return successResponse({
      success: true,
      config: updatedConfig,
    });
  } catch (error) {
    console.error('[embeddings] POST error:', error);
    return errorResponse('Failed to update embeddings configuration', 500);
  }
}
