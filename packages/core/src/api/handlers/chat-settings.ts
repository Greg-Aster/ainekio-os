/**
 * Chat Settings API Handlers
 *
 * Unified handlers for chat settings endpoints.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  successResponse,
  unauthorizedResponse,
} from '../types.js';
import {
  ChatSettingsValidationError,
  loadChatSettings,
  saveChatSettings,
  applyPreset,
  getChatSettingsConfig,
  getChatSettingsScope,
  type ChatSettings,
} from '../../settings/chat-settings.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';

function isLockedError(error: unknown): boolean {
  return isProfileLockedError(error)
    || (error instanceof Error && /encryption key is unavailable|while the profile is locked/i.test(error.message));
}

function requireAuthenticatedUsername(req: UnifiedRequest): string | UnifiedResponse {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
    || req.user.username.trim() === 'anonymous'
  ) {
    return unauthorizedResponse('Authentication required');
  }
  return req.user.username.trim();
}

function sanitizeScope(
  rawScope: { scope: 'global' | 'user'; hasUserOverride: boolean },
  username: string,
) {
  return {
    scope: rawScope.scope,
    hasUserOverride: rawScope.hasUserOverride,
    isUserSpecific: rawScope.scope === 'user',
    username,
  };
}

function mapChatSettingsError(error: unknown, fallbackMessage: string): UnifiedResponse {
  if (error instanceof ChatSettingsValidationError) {
    return badRequestResponse(error.message);
  }
  if (isLockedError(error)) {
    return errorResponse((error as Error).message, 423);
  }
  if (error instanceof Error && /read-only fallback mode|write blocked|fallback/i.test(error.message)) {
    return forbiddenResponse(error.message);
  }
  return errorResponse(fallbackMessage, 500);
}

/**
 * GET /api/chat-settings - Get current settings and configuration
 */
export async function handleGetChatSettings(req: UnifiedRequest): Promise<UnifiedResponse> {
  const usernameOrDenied = requireAuthenticatedUsername(req);
  if (typeof usernameOrDenied !== 'string') {
    return usernameOrDenied;
  }
  const username = usernameOrDenied;

  try {
    const settings = loadChatSettings(username);
    const config = getChatSettingsConfig(username);
    const rawScope = getChatSettingsScope(username);

    return successResponse({
      settings,
      config,
      scope: sanitizeScope(rawScope, username),
    });
  } catch (error) {
    console.error('[chat-settings] GET error:', error);
    return mapChatSettingsError(error, 'Failed to load chat settings');
  }
}

/**
 * PUT /api/chat-settings - Update specific settings
 */
export async function handleUpdateChatSettings(req: UnifiedRequest): Promise<UnifiedResponse> {
  const usernameOrDenied = requireAuthenticatedUsername(req);
  if (typeof usernameOrDenied !== 'string') {
    return usernameOrDenied;
  }
  const username = usernameOrDenied;

  if (req.user.role === 'guest') {
    return forbiddenResponse('Guest sessions cannot modify chat settings');
  }

  const { body } = req;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return badRequestResponse('Invalid updates object');
  }

  const updates = ('updates' in body ? (body as Record<string, unknown>).updates : body) as Partial<ChatSettings>;
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    return badRequestResponse('Invalid updates object');
  }

  try {
    saveChatSettings(updates, username, username);

    const newSettings = loadChatSettings(username);
    const rawScope = getChatSettingsScope(username);

    return successResponse({
      success: true,
      settings: newSettings,
      scope: sanitizeScope(rawScope, username),
    });
  } catch (error) {
    console.error('[chat-settings] PUT error:', error);
    return mapChatSettingsError(error, 'Failed to update chat settings');
  }
}

/**
 * POST /api/chat-settings - Apply a preset configuration
 */
export async function handleApplyChatPreset(req: UnifiedRequest): Promise<UnifiedResponse> {
  const usernameOrDenied = requireAuthenticatedUsername(req);
  if (typeof usernameOrDenied !== 'string') {
    return usernameOrDenied;
  }
  const username = usernameOrDenied;

  if (req.user.role === 'guest') {
    return forbiddenResponse('Guest sessions cannot modify chat settings');
  }

  const { body } = req;
  const { preset } = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as { preset?: unknown };

  if (typeof preset !== 'string' || !preset.trim()) {
    return badRequestResponse('Invalid preset name');
  }

  try {
    const newSettings = applyPreset(preset, username, username);
    const rawScope = getChatSettingsScope(username);

    return successResponse({
      success: true,
      settings: newSettings,
      preset,
      scope: sanitizeScope(rawScope, username),
    });
  } catch (error) {
    console.error('[chat-settings] POST error:', error);
    return mapChatSettingsError(error, 'Failed to apply preset');
  }
}
