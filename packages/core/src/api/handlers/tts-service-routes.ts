import type { UnifiedHandler } from '../types.js';
import {
  ensureVoiceServiceRunning,
  getVoiceServiceConfig,
  getVoiceServiceStatus,
  stopVoiceService,
  updateVoiceServiceTarget,
  type VoiceServiceId,
  type VoiceServiceStatus,
} from '../../tts/voice-service-manager.js';

function sanitizeStatusForNonOwner(id: VoiceServiceId, status: VoiceServiceStatus) {
  const reportedDevice = typeof (status as unknown as Record<string, unknown>).device === 'string'
    ? String((status as unknown as Record<string, unknown>).device)
    : typeof status.health?.device === 'string'
      ? status.health.device
      : getVoiceServiceConfig(id).device;

  return {
    id: status.id,
    installed: status.installed,
    running: status.running,
    healthy: status.healthy,
    readiness: status.readiness,
    target: status.target ?? 'local',
    device: reportedDevice,
  };
}

function managedVoiceServer(id: VoiceServiceId): UnifiedHandler {
  return async (req) => {
    if (!req?.user?.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }
    try {
      if (req.method === 'GET') {
        const status = await getVoiceServiceStatus(id);
        return {
          status: 200,
          data: req.user.role === 'owner' ? status : sanitizeStatusForNonOwner(id, status),
        };
      }

      if (req.method !== 'POST') {
        return { status: 405, error: 'Method not allowed' };
      }

      if (req.user.role !== 'owner') {
        return { status: 403, error: 'Only the installation owner can manage voice services' };
      }

      const { action, target, remoteUrl } = req.body ?? {};
      if (action === 'start') {
        const result = await ensureVoiceServiceRunning(id);
        return { status: 200, data: { success: true, message: `${id} server start accepted`, ...result } };
      }

      if (action === 'stop') {
        const result = await stopVoiceService(id);
        if (!result.success) {
          console.error(`[voice-service] Failed to stop ${id}:`, result.message);
          return { status: 500, data: { success: false, error: `Failed to stop ${id} server` } };
        }
        return { status: 200, data: result };
      }

      if (action === 'set-target') {
        if (target !== 'local' && target !== 'remote') {
          return { status: 400, data: { error: 'target must be "local" or "remote"', success: false } };
        }
        if (remoteUrl !== undefined && typeof remoteUrl !== 'string') {
          return { status: 400, data: { error: 'remoteUrl must be a string', success: false } };
        }
        const updated = await updateVoiceServiceTarget(id, target, remoteUrl);
        return {
          status: 200,
          data: {
            success: true,
            message: `${id} target set to ${target}`,
            ...updated.status,
            config: updated.config,
          },
        };
      }

      return { status: 400, data: { error: 'Invalid action. Use "start", "stop", or "set-target".' } };
    } catch (error) {
      console.error(`[voice-service] ${id} ${req.method} error:`, error);
      return { status: 500, data: { error: `${id} voice service request failed`, success: false, running: false } };
    }
  };
}

export const handleKokoroServer = managedVoiceServer('kokoro');
export const handleWhisperServer = managedVoiceServer('whisper');
