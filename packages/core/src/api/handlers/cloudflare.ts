/**
 * Cloudflare Tunnel API Handlers
 *
 * GET status, POST start/stop/toggle for Cloudflare tunnel.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { parseTunnelEndpoint } from '../../tunnels/cloudflare-exposure.js';

// Dynamic imports for optional cloudflare module
let tunnelFunctions: {
  getTunnelStatus?: () => any;
  startTunnel?: () => Promise<boolean> | boolean;
  stopTunnel?: () => Promise<boolean>;
  isCloudflaredInstalled?: () => boolean;
  isValidTunnelName?: (name: unknown) => boolean;
  loadCloudflareConfig?: () => { enabled: boolean; tunnelName: string; hostname: string; autoStart: boolean };
  saveCloudflareConfig?: (config: { enabled: boolean; autoStart: boolean }) => void;
  syncTunnelExposure?: (enabled?: boolean) => any;
} = {};

function requireOwnerAccess(req: UnifiedRequest): UnifiedResponse | null {
  if (!req.user?.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }
  if (req.user.role !== 'owner') {
    return { status: 403, error: 'Owner permission required to manage Cloudflare tunnel' };
  }
  return null;
}

async function ensureCloudflareModule(): Promise<boolean> {
  if (Object.keys(tunnelFunctions).length > 0) return true;
  try {
    const cloudflareModule = await import('../../tunnels/cloudflare-tunnel.js');
    tunnelFunctions = {
      getTunnelStatus: cloudflareModule.getTunnelStatus,
      startTunnel: cloudflareModule.startTunnel,
      stopTunnel: cloudflareModule.stopTunnel,
      isCloudflaredInstalled: cloudflareModule.isCloudflaredInstalled,
      isValidTunnelName: cloudflareModule.isValidTunnelName,
      loadCloudflareConfig: cloudflareModule.loadCloudflareConfig,
      saveCloudflareConfig: cloudflareModule.saveCloudflareConfig,
      syncTunnelExposure: cloudflareModule.syncTunnelExposure,
    };
    return true;
  } catch {
    return false;
  }
}

/**
 * GET /api/cloudflare/status - Get Cloudflare tunnel status
 */
export async function handleGetCloudflareStatus(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAccess(req);
  if (denied) return denied;

  try {
    const available = await ensureCloudflareModule();
    if (!available || !tunnelFunctions.getTunnelStatus) {
      return { status: 501, error: 'Cloudflare tunnel module not available' };
    }

    const status = tunnelFunctions.getTunnelStatus();

    return successResponse(status);
  } catch (error) {
    console.error('[cloudflare] GET status failed:', error);
    return { status: 500, error: 'Failed to get tunnel status' };
  }
}

/**
 * POST /api/cloudflare/start - Start Cloudflare tunnel
 */
export async function handleCloudflareStart(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAccess(req);
  if (denied) return denied;

  try {
    const available = await ensureCloudflareModule();
    if (!available) {
      return { status: 501, error: 'Cloudflare tunnel module not available' };
    }

    if (tunnelFunctions.isCloudflaredInstalled && !tunnelFunctions.isCloudflaredInstalled()) {
      return { status: 400, error: 'cloudflared is not installed' };
    }

    if (tunnelFunctions.loadCloudflareConfig) {
      const config = tunnelFunctions.loadCloudflareConfig();
      try {
        parseTunnelEndpoint(config.hostname);
      } catch (error) {
        return {
          status: 400,
          error: error instanceof Error ? error.message : 'Invalid Cloudflare tunnel hostname',
        };
      }
      if (tunnelFunctions.isValidTunnelName && !tunnelFunctions.isValidTunnelName(config.tunnelName)) {
        return { status: 400, error: 'Invalid Cloudflare tunnel name' };
      }
    }

    if (!tunnelFunctions.startTunnel) {
      return { status: 501, error: 'startTunnel function not available' };
    }

    const success = await tunnelFunctions.startTunnel();

    if (success) {
      return successResponse({ success: true, message: 'Tunnel started successfully' });
    } else {
      return { status: 500, error: 'Failed to start tunnel' };
    }
  } catch (error) {
    console.error('[cloudflare] POST start failed:', error);
    return { status: 500, error: 'Failed to start tunnel' };
  }
}

/**
 * POST /api/cloudflare/stop - Stop Cloudflare tunnel
 */
export async function handleCloudflareStop(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAccess(req);
  if (denied) return denied;

  try {
    const available = await ensureCloudflareModule();
    if (!available || !tunnelFunctions.stopTunnel) {
      return { status: 501, error: 'Cloudflare tunnel module not available' };
    }

    const success = await tunnelFunctions.stopTunnel();

    if (success) {
      return successResponse({ success: true, message: 'Tunnel stopped successfully' });
    } else {
      return { status: 500, error: 'Failed to stop tunnel' };
    }
  } catch (error) {
    console.error('[cloudflare] POST stop failed:', error);
    return { status: 500, error: 'Failed to stop tunnel' };
  }
}

/**
 * POST /api/cloudflare/toggle - Toggle tunnel auto-start config
 */
export async function handleCloudflareToggle(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAccess(req);
  if (denied) return denied;

  try {
    const { body } = req;
    const enabled = body?.enabled;

    if (typeof enabled !== 'boolean') {
      return { status: 400, error: 'Invalid request: enabled must be a boolean' };
    }

    const available = await ensureCloudflareModule();
    if (!available || !tunnelFunctions.saveCloudflareConfig) {
      return { status: 501, error: 'Cloudflare tunnel module not available' };
    }

    if (enabled && tunnelFunctions.loadCloudflareConfig) {
      const config = tunnelFunctions.loadCloudflareConfig();
      try {
        parseTunnelEndpoint(config.hostname);
      } catch (error) {
        return {
          status: 400,
          error: error instanceof Error ? error.message : 'Invalid Cloudflare tunnel hostname',
        };
      }
      if (tunnelFunctions.isValidTunnelName && !tunnelFunctions.isValidTunnelName(config.tunnelName)) {
        return { status: 400, error: 'Invalid Cloudflare tunnel name' };
      }
    }

    tunnelFunctions.saveCloudflareConfig({ enabled, autoStart: enabled });
    const exposure = tunnelFunctions.syncTunnelExposure?.(enabled);

    return successResponse({ success: true, enabled, exposure });
  } catch (error) {
    console.error('[cloudflare] POST toggle failed:', error);
    return { status: 500, error: 'Failed to toggle tunnel configuration' };
  }
}
