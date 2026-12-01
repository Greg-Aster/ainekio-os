/**
 * Sync Settings
 *
 * Manages profile data sync preferences for local-first architecture.
 * Sync is expensive, so we provide controls:
 * - WiFi-only sync (default for mobile)
 * - Manual sync only
 * - Sync on login
 */

import { getSetting, setSetting } from './local-memory';

export interface SyncSettings {
  // When to sync
  syncOnLogin: boolean;          // Sync when logging in (default: true)
  syncOnWifiOnly: boolean;       // Only sync on WiFi, not cellular (default: true for mobile)
  manualSyncOnly: boolean;       // Disable auto-sync, only sync when user requests (default: false)

}

const DEFAULT_SYNC_SETTINGS: SyncSettings = {
  syncOnLogin: true,
  syncOnWifiOnly: true,  // Conservative default - don't use cellular data
  manualSyncOnly: false,
};

const SETTINGS_KEY = 'syncSettings';

/**
 * Get current sync settings
 */
export async function getSyncSettings(): Promise<SyncSettings> {
  const stored = await getSetting<Partial<SyncSettings>>(SETTINGS_KEY, {});
  return {
    syncOnLogin: stored.syncOnLogin ?? DEFAULT_SYNC_SETTINGS.syncOnLogin,
    syncOnWifiOnly: stored.syncOnWifiOnly ?? DEFAULT_SYNC_SETTINGS.syncOnWifiOnly,
    manualSyncOnly: stored.manualSyncOnly ?? DEFAULT_SYNC_SETTINGS.manualSyncOnly,
  };
}

/**
 * Update sync settings
 */
export async function updateSyncSettings(updates: Partial<SyncSettings>): Promise<SyncSettings> {
  const current = await getSyncSettings();
  const updated: SyncSettings = {
    syncOnLogin: updates.syncOnLogin ?? current.syncOnLogin,
    syncOnWifiOnly: updates.syncOnWifiOnly ?? current.syncOnWifiOnly,
    manualSyncOnly: updates.manualSyncOnly ?? current.manualSyncOnly,
  };
  await setSetting(SETTINGS_KEY, updated);
  return updated;
}

type NetworkType = 'wifi' | 'cellular' | 'none' | 'unknown';

/**
 * Get current network connection type
 * Uses navigator.connection.type where available; never uses effectiveType
 * because desktop Chromium Ethernet/WiFi report effectiveType === '4g'.
 */
async function getNetworkType(): Promise<NetworkType> {
  if (typeof navigator === 'undefined') {
    return 'unknown';
  }

  if (navigator.onLine === false) {
    return 'none';
  }

  const connection = (navigator as any).connection ||
                     (navigator as any).mozConnection ||
                     (navigator as any).webkitConnection;

  const type = typeof connection?.type === 'string' ? connection.type.toLowerCase() : undefined;
  if (type === 'none') {
    return 'none';
  }
  if (type === 'wifi' || type === 'ethernet') {
    return 'wifi';
  }
  if (type === 'cellular') {
    return 'cellular';
  }

  return 'unknown';
}

/**
 * Check if sync is currently allowed based on settings and network
 */
async function isSyncAllowed(settings: SyncSettings): Promise<{
  allowed: boolean;
  reason?: string;
}> {
  // Manual sync only - never auto-sync
  if (settings.manualSyncOnly) {
    return { allowed: false, reason: 'Manual sync only enabled' };
  }

  // Check WiFi requirement
  if (settings.syncOnWifiOnly) {
    const networkType = await getNetworkType();

    if (networkType === 'none') {
      return { allowed: false, reason: 'No network connection' };
    }

    if (networkType === 'cellular') {
      return { allowed: false, reason: 'WiFi-only sync enabled, currently on cellular' };
    }

    // wifi or unknown - allow (be permissive on unknown)
  }

  return { allowed: true };
}

/**
 * Check if sync on login is allowed
 */
export async function canSyncOnLogin(
  loadSettings: () => Promise<SyncSettings> = getSyncSettings,
): Promise<boolean> {
  const settings = await loadSettings();

  if (!settings.syncOnLogin) {
    return false;
  }

  const { allowed } = await isSyncAllowed(settings);
  return allowed;
}
